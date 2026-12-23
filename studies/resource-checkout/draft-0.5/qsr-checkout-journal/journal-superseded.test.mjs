import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fixtureCancelFuseProfile, fixtureProfile } from './fixture-profiles.mjs';
import { createJournal, readReconciliation, reopenJournal } from './journal.mjs';
import { createSyntheticAgreementReader } from './synthetic-zenon-observations.mjs';

const scratch = process.env.SPV_TASK_SCRATCH;
assert.ok(scratch, 'The superseded operation cases require registered scratch files');
const { chainId, owner, plasmaContract, qsrToken } = fixtureCancelFuseProfile;
const { network, receiver } = fixtureProfile;
const observerIds = ['fixture-observer-a', 'fixture-observer-b'];
const lot = 12;
const depth = 30;
const eligibleHeight = 3_620;
const plainPolicy = {
  inventoryUnits: lot, allocationUnits: lot, priceMsat: 5_000, quoteLifetimeMs: 60_000, maxUnpaidQuotes: 1,
  maxReservedUnits: lot, serializeProviderAccount: true,
};
const guardedPolicy = { ...plainPolicy, requireFuseFrontier: true, requireCancelFrontier: true, requireReturnReceive: true };
const providerPolicy = { ...guardedPolicy, requireProviderPlasma: true };

function fixture(t, name, terms) {
  const path = join(scratch, `superseded-${name}.sqlite`);
  const chain = { height: 10, frontierId: 'fixture-frontier', frontierHeight: 5 };
  const f = { path, chain, now: 10_000 };
  f.view = () => ({
    ...chain, chainId, owner, anchorId: `fixture-anchor-${chain.height}`, momentumVersion: 2,
    nextFusionPrice: 1_000, availablePlasma: 5_000_000,
  });
  const readFixtureAnchor = () => {
    const anchor = f.view();
    if (f.drifting) chain.height += 1;
    return anchor;
  };
  const options = {
    clock: () => f.now, readFixtureAnchor, readFixtureAccountFrontier: f.view, readFixtureProviderPlasma: f.view,
  };
  f.journal = createJournal(path, { ...options, policy: terms });
  t.after(() => f.journal.close());
  // Reopen the file, optionally as a journal written by an earlier version.
  f.reopen = (previousVersion, orderId, superseded) => {
    f.journal.close();
    if (previousVersion) {
      const legacy = new DatabaseSync(path);
      if (previousVersion < 16) legacy.exec('DROP TABLE superseded_operations;');
      legacy.exec(`DROP TABLE settlement_approvals; PRAGMA user_version = ${previousVersion};`);
      legacy.close();
      const { schemaVersion, order } = readReconciliation(path, { orderId });
      assert.deepEqual([schemaVersion, order.supersededOperations], [previousVersion, superseded]);
    }
    f.journal = reopenJournal(path, options);
  };
  // Confirm one more block of the provider account.
  f.extend = (id) => {
    chain.height += 1;
    chain.frontierHeight += 1;
    chain.frontierId = id;
    return { id, accountHeight: chain.frontierHeight, momentumHeight: chain.height };
  };
  f.see = (block, fields) => ({ ...f.view(), block, ...fields });
  f.supersede = (order, operation, observation) =>
    f.journal.recordSupersededOperation({ orderId: order.orderId, operation }, observation);
  f.guarded = () => ({ requiresPreparedPayload: true, accountFrontier: f.view() });
  f.sign = (operation, order, fields, payload = Buffer.from(JSON.stringify({ operation, ...fields }))) => {
    const { accountFrontier, providerPlasma } = f.journal[`read${operation}Preparation`](order.orderId);
    return { ...fields, accountFrontier, providerPlasma, payload, payloadSha256: createHash('sha256').update(payload).digest('hex') };
  };
  f.publish = (operation, order, fields) => {
    assert.equal(f.journal[`check${operation}SigningFrontier`](order.orderId, f.view()), true);
    const signed = f.sign(operation, order, fields);
    assert.equal(f.journal[`authorize${operation}Publication`](order.orderId, signed, f.view()).publicationAuthorized, true);
    return signed;
  };
  f.start = (name) => {
    const quote = f.journal.quote({
      orderId: `fixture-order-${name}`, beneficiary: `fixture-beneficiary-${name}`, paymentId: `fixture-payment-${name}`,
    });
    const order = f.journal.acceptSettlement({
      paymentId: quote.paymentId, network, receiver, amountMsat: quote.amountMsat, settledAt: quote.createdAt,
    });
    const fuseId = `fixture-fuse-${name}`;
    assert.equal(f.journal.beginFulfillment(order.orderId, fuseId, f.guarded()).executionAuthorized, true);
    return { ...order, fuseId, terms: { orderId: order.orderId, fuseId, chainId, owner, allocationUnits: lot } };
  };
  f.deliver = (name) => {
    const order = f.start(name);
    const { beneficiary, fuseId, terms: fields } = order;
    const signed = f.publish('Fuse', order, { ...fields, beneficiary });
    f.extend(fuseId);
    assert.equal(f.journal.observeDelivery({ ...fields, ...signed, receiver, beneficiary, eligibleHeight }).job, 'delivered');
    chain.height = Math.max(chain.height, eligibleHeight);
    return order;
  };
  f.beginCancel = (order, cancelId) => f.journal.beginCancellation({ ...order.terms, receiver, cancelId, height: chain.height },
    { ...f.guarded(), sourceObservation: f.view() });
  f.cancelFields = (order, cancelId) => ({ ...order.terms, cancelId, eligibleHeight, plasmaContract, qsrToken });
  f.cancel = (order, cancelId) => {
    assert.equal(f.beginCancel(order, cancelId).executionAuthorized, true);
    const signed = f.publish('Cancel', order, f.cancelFields(order, cancelId));
    const { momentumHeight: cancelHeight } = f.extend(cancelId);
    return { ...order, cancelHeight, signed, fields: { ...f.cancelFields(order, cancelId), returnId: `${cancelId}-return`, cancelHeight } };
  };
  f.beginReceive = ({ fields, signed: { payloadSha256, accountFrontier } }, receiveId, frontier = f.view()) =>
    f.journal.beginReturnReceive({ ...fields, receiver, receiveId }, { ...f.view(), payloadSha256, accountFrontier }, frontier);
  f.reclaim = ({ fields, signed: { payloadSha256, accountFrontier } }, receive, own) => f.journal.observeReclaim({
    ...fields, receiver, kind: 'spendable-return', payloadSha256, accountFrontier, receiveId: receive.id,
    receiveHeight: receive.momentumHeight, receivePayloadSha256: own?.payloadSha256, receiveAccountFrontier: own?.accountFrontier,
  }).inventory;
  f.receive = (order, receiveId) => {
    assert.equal(f.beginReceive(order, receiveId).executionAuthorized, true);
    const signed = f.publish('Receive', order, { ...order.fields, receiveId });
    return f.reclaim(order, f.extend(receiveId), signed);
  };
  return f;
}

test('a Fuse whose account height holds another deep block frees its lot and the account', (t) => {
  const f = fixture(t, 'fuse', providerPolicy);
  const order = f.start('replaced');
  const { orderId, beneficiary, fuseId, paymentId, amountMsat, terms } = order;
  assert.equal(f.journal.checkFuseSigningFrontier(orderId, f.view()), true);
  const signed = f.sign('Fuse', order, { ...terms, beneficiary });
  const original = f.view();
  const block = f.extend('fixture-foreign-block');
  assert.equal(f.journal.authorizeFusePublication(orderId, signed, f.view()).publicationAuthorized, false);
  f.reopen(15, orderId);
  assert.equal(readReconciliation(f.path).schemaVersion, 19);

  f.chain.height = block.momentumHeight + depth;
  assert.throws(() => f.supersede(order, 'Fuse', f.see(block)), /missed delivery deadline/);
  f.now = order.deliveryDeadlineAt;
  assert.equal(f.journal.recordDeliveryTimeout(orderId).inventory, 'committed');
  f.chain.height -= 1;
  assert.equal(f.supersede(order, 'Fuse', f.see(block)), null);
  f.chain.height += 1;
  for (const observation of [
    undefined, f.see({ ...block, id: fuseId }), f.see({ ...block, accountHeight: block.accountHeight + 1 }),
    f.see({ ...block, momentumHeight: 0 }), f.see(block, { owner: 'fixture-other-provider' }),
    f.see(block, { anchorId: 'fixture-other-anchor' }),
  ]) assert.equal(f.supersede(order, 'Fuse', observation), null);
  f.drifting = true;
  assert.equal(f.supersede(order, 'Fuse', f.see(block)), null);
  f.drifting = false;
  assert.deepEqual(readReconciliation(f.path).providerAccount, { status: 'held' });

  const record = f.supersede(order, 'Fuse', f.see(block));
  assert.deepEqual(record, {
    operation: 'Fuse', operationId: fuseId, accountHeight: block.accountHeight, blockId: block.id,
    payloadSha256: signed.payloadSha256, momentumHeight: block.momentumHeight, observedHeight: f.chain.height,
    observedAnchorId: `fixture-anchor-${f.chain.height}`,
  });
  f.reopen(17, orderId, [record]);
  f.chain.height += 5;
  assert.deepEqual(f.supersede(order, 'Fuse', f.see(block)), record);
  assert.throws(() => f.supersede(order, 'Fuse', f.see({ ...block, id: 'fixture-other-block' })), /conflicts/);
  const report = readReconciliation(f.path, { orderId });
  assert.deepEqual([report.order.job, report.order.inventory, report.order.liability], ['unresolved', 'released', 'delivery-timeout']);
  assert.deepEqual(report.order.supersededOperations, [record]);
  assert.deepEqual(report.providerAccount, { status: 'idle' });

  // Neither a stale view nor a late report can bring the dead Fuse back. Its claim stays payable.
  assert.equal(f.journal.authorizeFusePublication(orderId, signed, original).publicationAuthorized, false);
  assert.throws(() => f.journal.observeDelivery({ ...terms, ...signed, receiver, beneficiary, eligibleHeight }), /superseded/);
  assert.equal(f.journal.beginCompensation({
    orderId, paymentId, amountMsat, network, provider: receiver, reason: 'delivery-timeout', fuseId,
    approvalId: 'fixture-replaced-approval', payoutId: 'fixture-replaced-payout', destination: 'fixture-replaced-destination',
  }).executionAuthorized, true);
  assert.equal(f.start('replaced-next').job, 'ready');
});

test('a superseded cancellation starts again under a new identity and recovers the lot', (t) => {
  const f = fixture(t, 'cancel', guardedPolicy);
  const order = f.deliver('cancel');
  const { orderId } = order;
  const unrelated = f.extend('fixture-unrelated-block');
  f.chain.height += depth;
  assert.throws(() => f.supersede(order, 'Fuse', f.see(unrelated)), /no open operation/);
  const first = 'fixture-first-cancel';
  assert.equal(f.beginCancel(order, first).executionAuthorized, true);
  const signed = f.sign('Cancel', order, f.cancelFields(order, first));
  const block = f.extend('fixture-foreign-block');
  assert.equal(f.journal.authorizeCancelPublication(orderId, signed, f.view()).publicationAuthorized, false);
  f.reopen(14, orderId);
  assert.equal(readReconciliation(f.path).schemaVersion, 18);
  f.chain.height += depth;
  assert.equal(f.supersede(order, 'CancelFuse', f.see(block)).operationId, first);
  assert.equal(f.journal.readCancellation(orderId), null);
  assert.deepEqual(readReconciliation(f.path).providerAccount, { status: 'idle' });

  const second = 'fixture-second-cancel';
  assert.throws(() => f.beginCancel(order, first), /already superseded/);
  assert.equal(f.beginCancel(order, second).executionAuthorized, true);
  assert.equal(f.journal.checkCancelSigningFrontier(orderId, f.view()), true);
  const reused = f.sign('Cancel', order, f.cancelFields(order, second), signed.payload);
  assert.equal(f.journal.authorizeCancelPublication(orderId, reused, f.view()), null);
  const fresh = f.sign('Cancel', order, f.cancelFields(order, second));
  assert.equal(f.journal.authorizeCancelPublication(orderId, fresh, f.view()).publicationAuthorized, true);
  const { momentumHeight: cancelHeight } = f.extend(second);
  const fields = { ...f.cancelFields(order, second), returnId: 'fixture-second-return', cancelHeight };
  assert.equal(f.receive({ ...order, signed: fresh, fields }, 'fixture-second-receive'), 'recovered');
  assert.equal(f.journal.snapshot().availableUnits, lot);
});

for (const [name, terms] of [['provider-receive', providerPolicy], ['receive', guardedPolicy]]) {
  test(`a receive follows recorded foreign blocks or adopts the receive of another wallet (${name})`, (t) => {
    const f = fixture(t, name, terms);
    const order = f.cancel(f.deliver('receive-a'), 'fixture-cancel-a');
    const behind = f.view();
    const foreign = f.extend('fixture-foreign-block');
    assert.equal(f.beginReceive(order, 'fixture-receive-a1'), null);
    f.chain.height += depth;
    assert.equal(f.supersede(order, 'Receive', f.see(foreign)).operationId, null);
    assert.equal(f.beginReceive(order, 'fixture-receive-a1', behind), null);
    assert.equal(f.beginReceive(order, 'fixture-receive-a1').executionAuthorized, true);
    assert.equal(f.journal.checkReceiveSigningFrontier(order.orderId, f.view()), true);
    const next = f.extend('fixture-next-foreign-block');
    f.chain.height += depth;
    assert.equal(f.supersede(order, 'Receive', f.see(next)).operationId, 'fixture-receive-a1');
    assert.deepEqual(readReconciliation(f.path).providerAccount, { status: 'held' });
    assert.throws(() => f.beginReceive(order, 'fixture-receive-a1'), /already superseded/);
    assert.equal(f.receive(order, 'fixture-receive-a2'), 'recovered');

    const adopted = f.cancel(f.deliver('receive-b'), 'fixture-cancel-b');
    const automatic = f.extend('fixture-automatic-receive');
    assert.equal(f.reclaim(adopted, automatic), 'committed');
    f.chain.height += depth;
    f.supersede(adopted, 'Receive', f.see(automatic));
    assert.equal(f.beginReceive(adopted, 'fixture-receive-b1').executionAuthorized, true);
    assert.equal(f.reclaim(adopted, automatic), 'committed');
    const replacement = f.extend('fixture-replacement-block');
    f.chain.height += depth;
    f.supersede(adopted, 'Receive', f.see(replacement));
    assert.equal(f.reclaim(adopted, automatic), 'recovered');
    assert.deepEqual(readReconciliation(f.path).providerAccount, { status: 'idle' });
    assert.equal(f.journal.snapshot().availableUnits, lot);
  });
}

test('paired observers must agree on the superseding block at the current anchor', (t) => {
  const f = fixture(t, 'paired', { ...guardedPolicy, observationReaders: observerIds });
  const order = f.start('paired');
  const original = f.view();
  const block = f.extend('fixture-foreign-block');
  f.now = order.deliveryDeadlineAt;
  f.journal.recordDeliveryTimeout(order.orderId);
  f.chain.height += depth;
  const agree = (other = block) => createSyntheticAgreementReader({
    operation: 'AccountBlock', readFixtureAnchor: f.view,
    readers: [block, other].map((seen, index) => ({ id: observerIds[index], read: () => f.see(seen) })),
  })(block.id);
  assert.equal(f.supersede(order, 'Fuse', f.see(block)), null);
  assert.equal(agree({ ...block, momentumHeight: block.momentumHeight - 1 }), undefined);
  const earlier = agree();
  f.chain.height += 1;
  assert.equal(f.supersede(order, 'Fuse', earlier), null);
  assert.deepEqual(f.supersede(order, 'Fuse', agree()).observerIds, observerIds);
  assert.equal(f.journal.readOrder(order.orderId).inventory, 'released');
  assert.equal(f.journal.checkFuseSigningFrontier(order.orderId, original), false);
});

test('a superseded cancellation keeps its paired authorization as evidence and can be authorized again', (t) => {
  const f = fixture(t, 'paired-cancel', { ...guardedPolicy, observationReaders: observerIds });
  const agree = (operation, operationId, facts) => createSyntheticAgreementReader({
    operation, readFixtureAnchor: f.view, readers: observerIds.map((id) => ({ id, read: () => ({ ...f.view(), ...facts }) })),
  })(operationId);
  const order = f.start('paired-cancel');
  const { fuseId, beneficiary, terms } = order;
  const { payloadSha256, accountFrontier } = f.publish('Fuse', order, { ...terms, beneficiary });
  f.extend(fuseId);
  const fusion = () => agree('Fuse', fuseId, {
    payloadSha256, accountFrontier, contract: { method: 'Fuse', state: 'applied', fuseId },
    entry: { id: fuseId, owner, beneficiary, allocationUnits: lot, eligibleHeight },
  });
  assert.equal(f.journal.observeDelivery({ ...terms, receiver, beneficiary, eligibleHeight }, fusion()).job, 'delivered');
  f.chain.height = eligibleHeight;
  const cancel = (cancelId) => f.journal.beginCancellation({ ...terms, receiver, cancelId, height: f.chain.height },
    { ...f.guarded(), sourceObservation: fusion() }).executionAuthorized;
  assert.equal(cancel('fixture-paired-first'), true);
  const block = f.extend('fixture-foreign-block');
  f.chain.height += depth;
  const { authorization } = f.supersede(order, 'CancelFuse', agree('AccountBlock', block.id, { block }));
  assert.deepEqual([authorization.operationId, authorization.height, authorization.observerIds], [fuseId, eligibleHeight, observerIds]);
  assert.equal(cancel('fixture-paired-second'), true);
});

test('an operation without a recorded account frontier cannot be superseded', (t) => {
  const f = fixture(t, 'plain', plainPolicy);
  const order = f.start('plain');
  const block = f.extend('fixture-foreign-block');
  f.now = order.deliveryDeadlineAt;
  f.journal.recordDeliveryTimeout(order.orderId);
  f.chain.height += depth;
  assert.throws(() => f.supersede(order, 'Fuse', f.see(block)), /no recorded account frontier/);
  assert.throws(() => f.supersede(order, 'Send', f.see(block)), /unknown provider operation/);
  assert.equal(f.journal.readOrder(order.orderId).inventory, 'committed');
});
