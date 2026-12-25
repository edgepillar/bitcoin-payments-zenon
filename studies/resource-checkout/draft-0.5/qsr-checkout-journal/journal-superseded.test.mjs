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
  const chain = { branch: '', height: 10, frontierId: 'fixture-frontier', frontierHeight: 5 };
  const f = { path, chain, now: 10_000, price: 1_000, plasma: 5_000_000 };
  f.view = () => ({
    ...chain, chainId, owner, anchorId: `fixture-anchor-${chain.branch}${chain.height}`, momentumVersion: 2,
    nextFusionPrice: f.price, availablePlasma: f.plasma,
  });
  // The next reads may still come from a node that lags behind.
  f.anchors = [];
  const readFixtureAnchor = () => {
    if (f.anchorMissing) throw new Error('no anchor');
    if (f.anchors.length > 0) return f.anchors.shift();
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
      if (previousVersion < 24) {
        legacy.exec(`DROP TABLE settlement_approvals; DROP TABLE canceled_invoices; DROP TABLE failed_payouts;
          ${['fuse', 'cancel', 'receive'].map((step) => `ALTER TABLE ${step}_frontiers DROP COLUMN planned_price;`).join(' ')}`);
      }
      legacy.exec('DROP TABLE partial_payouts; DROP TABLE payout_decisions; DROP TABLE later_payments; DROP TABLE refund_invoices; DROP TABLE final_fuses;');
      if (previousVersion >= 24) legacy.exec('ALTER TABLE failed_payouts DROP COLUMN later_payment;');
      // Before v26 the first sight of a return freed its lot.
      legacy.exec(`UPDATE orders SET inventory = 'recovered' WHERE id IN (SELECT order_id FROM returns);
        PRAGMA user_version = ${previousVersion};`);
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
  // A longer branch replaces the last momentums, and the account is back at an earlier frontier.
  f.rollBack = ({ frontierId, frontierHeight }) => {
    Object.assign(chain, { branch: `${chain.branch}other-`, height: chain.height + 1, frontierId, frontierHeight });
  };
  f.see = (block, fields) => ({ ...f.view(), block, ...fields });
  // Facts at the current anchor. Paired observers both report them.
  f.agree = (operation, operationId, facts) => (terms.observationReaders ? createSyntheticAgreementReader({
    operation, readFixtureAnchor: f.view, readers: observerIds.map((id) => ({ id, read: () => ({ ...f.view(), ...facts }) })),
  })(operationId) : { ...f.view(), ...facts });
  f.fusion = ({ fuseId, beneficiary, signed: { payloadSha256, accountFrontier } }, height = eligibleHeight, fields) =>
    f.agree('Fuse', fuseId, {
      payloadSha256, accountFrontier, contract: { method: 'Fuse', state: 'applied', fuseId },
      entry: { id: fuseId, owner, beneficiary, allocationUnits: lot, eligibleHeight: height }, ...fields,
    });
  f.refund = ({ fields: { fuseId, cancelId, returnId, cancelHeight }, signed: { payloadSha256, accountFrontier } }, receive) =>
    f.agree('CancelFuse', cancelId, {
      payloadSha256, accountFrontier, ...(receive ? { receive } : {}),
      contract: { method: 'CancelFuse', state: 'applied', id: cancelId, fuseId, owner, height: cancelHeight },
      returnSend: { id: returnId, cancelId, source: plasmaContract, recipient: owner, token: qsrToken, allocationUnits: lot },
    });
  f.supersede = (order, operation, observation) =>
    f.journal.recordSupersededOperation({ orderId: order.orderId, operation }, observation);
  f.guarded = () => ({ requiresPreparedPayload: true, accountFrontier: f.view(), plasmaPrice: f.price });
  f.sign = (operation, order, fields, payload = Buffer.from(JSON.stringify({ operation, ...fields }))) => {
    const { accountFrontier, providerPlasma } = f.journal[`read${operation}Preparation`](order.orderId);
    return { ...fields, accountFrontier, providerPlasma, payload, payloadSha256: createHash('sha256').update(payload).digest('hex') };
  };
  f.publish = (operation, order, fields) => {
    assert.equal(f.journal[`check${operation}SigningFrontier`](
      order.orderId, fields.receiveId ?? fields.cancelId ?? fields.fuseId, f.view()), true);
    const signed = f.sign(operation, order, fields);
    assert.equal(f.journal[`authorize${operation}Publication`](order.orderId, signed, f.view()).publicationAuthorized, true);
    return signed;
  };
  f.pay = (name, { excessMsat = 0, minEligibleHeight } = {}) => {
    // Every Fuse after the quote meets the promised height, unless a rollback takes the chain back below the quote.
    const { height } = chain;
    if (minEligibleHeight) chain.height = Math.max(height, minEligibleHeight - 3_600);
    const quote = f.journal.quote({
      orderId: `fixture-order-${name}`, beneficiary: `fixture-beneficiary-${name}`, paymentId: `fixture-payment-${name}`,
      minEligibleHeight,
    });
    chain.height = height;
    return f.journal.acceptSettlement({
      paymentId: quote.paymentId, network, receiver, amountMsat: quote.amountMsat + excessMsat, settledAt: quote.createdAt,
    });
  };
  f.begin = (order, fuseId = `${order.orderId}-fuse`, accountFrontier = f.view()) =>
    f.journal.beginFulfillment(order.orderId, fuseId, { ...f.guarded(), accountFrontier }).status;
  f.start = (name, options) => {
    const order = f.pay(name, options);
    const fuseId = `fixture-fuse-${name}`;
    assert.equal(f.begin(order, fuseId), 'unresolved');
    return { ...order, fuseId, terms: { orderId: order.orderId, fuseId, chainId, owner, allocationUnits: lot } };
  };
  f.observe = (order, height = eligibleHeight, facts = f.fusion(order, height)) => f.journal.observeDelivery({
    ...order.terms, ...order.signed, receiver, beneficiary: order.beneficiary, eligibleHeight: height,
  }, facts);
  // Publish and confirm a Fuse, and record its first verified observation.
  f.confirm = (name, options) => {
    const order = f.start(name, options);
    const { beneficiary, minEligibleHeight, fuseId, terms: fields } = order;
    order.before = f.view();
    order.signed = f.publish('Fuse', order, { ...fields, beneficiary, minEligibleHeight });
    order.block = f.extend(fuseId);
    return { ...order, ...f.observe(order) };
  };
  f.deliver = (name) => {
    const order = f.confirm(name);
    assert.equal(order.job, 'delivered');
    chain.height = Math.max(chain.height, eligibleHeight);
    return order;
  };
  f.approve = ({ orderId, paymentId, fuseId }, reason, amountMsat, evidence) => f.journal.beginCompensation({
    orderId, paymentId, amountMsat, network, provider: receiver, reason, fuseId, approvalId: `${orderId}-approval`,
    payoutId: `${orderId}-payout`, destination: `${orderId}-destination`,
  }, evidence).executionAuthorized;
  f.beginCancel = (order, cancelId, sourceObservation = f.fusion(order)) => f.journal.beginCancellation(
    { ...order.terms, receiver, cancelId, height: chain.height }, { ...f.guarded(), sourceObservation });
  f.cancelFields = (order, cancelId) => ({ ...order.terms, cancelId, eligibleHeight, plasmaContract, qsrToken });
  f.cancel = (order, cancelId) => {
    assert.equal(f.beginCancel(order, cancelId).executionAuthorized, true);
    const signed = f.publish('Cancel', order, f.cancelFields(order, cancelId));
    const { momentumHeight: cancelHeight } = f.extend(cancelId);
    return { ...order, signed, fields: { ...f.cancelFields(order, cancelId), returnId: `${cancelId}-return`, cancelHeight } };
  };
  f.beginReceive = (order, receiveId, frontier = f.view()) =>
    f.journal.beginReturnReceive({ ...order.fields, receiver, receiveId }, f.refund(order), frontier, { plasmaPrice: f.price });
  f.seen = (order, { id, momentumHeight: height }, own) => f.refund(order, {
    id, returnId: order.fields.returnId, owner, token: qsrToken, allocationUnits: lot, height, state: 'spendable',
    payloadSha256: own?.payloadSha256, accountFrontier: own?.accountFrontier,
  });
  // A recorded return is 'returned' until it is final. The lot stays 'committed' while the evidence is refused.
  f.reclaim = (order, block, own, evidence = f.seen(order, block, own)) => {
    const { inventory, receiveId } = f.journal.observeReclaim({
      ...order.fields, receiver, kind: 'spendable-return', receiveId: block.id, receiveHeight: block.momentumHeight,
      payloadSha256: order.signed.payloadSha256, accountFrontier: order.signed.accountFrontier,
      receivePayloadSha256: own?.payloadSha256, receiveAccountFrontier: own?.accountFrontier,
    }, evidence);
    return inventory === 'committed' && receiveId === block.id ? 'returned' : inventory;
  };
  f.receive = (order, receiveId) => {
    assert.equal(f.beginReceive(order, receiveId).executionAuthorized, true);
    const signed = f.publish('Receive', order, { ...order.fields, receiveId });
    const block = f.extend(receiveId);
    assert.equal(f.reclaim(order, block, signed), 'returned');
    return { block, signed };
  };
  f.finish = (order, { block, signed }) => {
    chain.height = Math.max(chain.height, block.momentumHeight + depth);
    return f.reclaim(order, block, signed);
  };
  return f;
}

test('a Fuse whose account height holds another deep block frees its lot and the account', (t) => {
  const f = fixture(t, 'fuse', providerPolicy);
  const order = f.start('replaced');
  const { orderId, beneficiary, fuseId, amountMsat, terms } = order;
  assert.equal(f.journal.checkFuseSigningFrontier(orderId, fuseId, f.view()), true);
  const signed = f.sign('Fuse', order, { ...terms, beneficiary });
  const original = f.view();
  const block = f.extend('fixture-foreign-block');
  assert.equal(f.journal.authorizeFusePublication(orderId, signed, f.view()).publicationAuthorized, false);
  f.reopen(15, orderId);
  assert.equal(readReconciliation(f.path).schemaVersion, 33);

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
  assert.throws(() => f.supersede(order, 'Fuse', f.see({ ...block, accountHeight: block.accountHeight + 1 })), /no open operation/);
  const report = readReconciliation(f.path, { orderId });
  assert.deepEqual([report.order.job, report.order.inventory, report.order.liability], ['unresolved', 'released', 'delivery-timeout']);
  assert.deepEqual(report.order.supersededOperations, [record]);
  assert.deepEqual(report.providerAccount, { status: 'idle' });

  // Neither a stale view nor a late report can bring the dead Fuse back. Its claim stays payable.
  assert.equal(f.journal.authorizeFusePublication(orderId, signed, original).publicationAuthorized, false);
  assert.throws(() => f.journal.observeDelivery({ ...terms, ...signed, receiver, beneficiary, eligibleHeight }), /superseded/);
  assert.equal(f.approve(order, 'delivery-timeout', amountMsat), true);
  assert.equal(f.start('replaced-next').job, 'ready');
});

test('a superseded cancellation starts again under a new identity and recovers the lot', (t) => {
  const f = fixture(t, 'cancel', guardedPolicy);
  const order = f.deliver('cancel');
  const { orderId } = order;
  const unrelated = f.extend('fixture-unrelated-block');
  f.chain.height += depth;
  assert.equal(f.supersede(order, 'Fuse', f.see(unrelated)), null);
  assert.throws(() => f.supersede(order, 'CancelFuse', f.see(unrelated)), /no open operation/);
  const first = 'fixture-first-cancel';
  assert.equal(f.beginCancel(order, first).executionAuthorized, true);
  const signed = f.sign('Cancel', order, f.cancelFields(order, first));
  const block = f.extend('fixture-foreign-block');
  assert.equal(f.journal.authorizeCancelPublication(orderId, signed, f.view()).publicationAuthorized, false);
  f.reopen(14, orderId);
  assert.equal(readReconciliation(f.path).schemaVersion, 32);
  f.chain.height += depth;
  assert.throws(() => f.supersede(order, 'Fuse', f.see(block)), /no open operation/);
  assert.equal(f.supersede(order, 'CancelFuse', f.see(block)).operationId, first);
  assert.equal(f.journal.readCancellation(orderId), null);
  assert.deepEqual(readReconciliation(f.path).providerAccount, { status: 'idle' });

  const second = 'fixture-second-cancel';
  assert.throws(() => f.beginCancel(order, first), /already superseded/);
  assert.equal(f.beginCancel(order, second).executionAuthorized, true);
  // The delivery deadline binds only the Fuse.
  f.now = order.deliveryDeadlineAt;
  assert.equal(f.journal.checkCancelSigningFrontier(orderId, second, f.view()), true);
  const reused = f.sign('Cancel', order, f.cancelFields(order, second), signed.payload);
  assert.equal(f.journal.authorizeCancelPublication(orderId, reused, f.view()), null);
  const fresh = f.sign('Cancel', order, f.cancelFields(order, second));
  assert.equal(f.journal.authorizeCancelPublication(orderId, fresh, f.view()).publicationAuthorized, true);
  const { momentumHeight: cancelHeight } = f.extend(second);
  const fields = { ...f.cancelFields(order, second), returnId: 'fixture-second-return', cancelHeight };
  const canceled = { ...order, signed: fresh, fields };
  assert.equal(f.finish(canceled, f.receive(canceled, 'fixture-second-receive')), 'recovered');
  assert.equal(f.journal.snapshot().availableUnits, lot);
});

for (const [name, terms] of [['provider-receive', providerPolicy], ['receive', guardedPolicy]]) {
  test(`a receive follows recorded foreign blocks or adopts the receive of another wallet (${name})`, (t) => {
    const f = fixture(t, name, terms);
    const order = f.cancel(f.deliver('receive-a'), 'fixture-cancel-a');
    const behind = f.view();
    const foreign = f.extend('fixture-foreign-block');
    assert.equal(f.beginReceive(order, 'fixture-receive-a1').heightTaken, true);
    const inconsistent = { ...behind, frontierHeight: behind.frontierHeight - 1 };
    for (const lagging of [null, order.before, { ...behind, frontierId: 'fixture-other-block' }, inconsistent]) {
      assert.equal(f.beginReceive(order, 'fixture-receive-a1', lagging).frontierUnobserved, true);
    }
    f.chain.height += depth;
    assert.equal(f.supersede(order, 'Receive', f.see(foreign)).operationId, null);
    assert.equal(f.beginReceive(order, 'fixture-receive-a1', behind).frontierUnobserved, true);
    assert.equal(f.beginReceive(order, 'fixture-receive-a1').executionAuthorized, true);
    assert.equal(f.journal.checkReceiveSigningFrontier(order.orderId, 'fixture-receive-a1', f.view()), true);
    const next = f.extend('fixture-next-foreign-block');
    f.chain.height += depth;
    assert.equal(f.supersede(order, 'Receive', f.see(next)).operationId, 'fixture-receive-a1');
    assert.deepEqual(readReconciliation(f.path).providerAccount, { status: 'held' });
    assert.throws(() => f.beginReceive(order, 'fixture-receive-a1'), /already superseded/);
    assert.equal(f.finish(order, f.receive(order, 'fixture-receive-a2')), 'recovered');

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
    const later = f.extend('fixture-later-block');
    f.chain.height += depth;
    assert.equal(f.supersede(adopted, 'Receive', f.see(later)), null);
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
  assert.equal(f.journal.checkFuseSigningFrontier(order.orderId, order.fuseId, original), false);
});

test('a superseded cancellation keeps its paired authorization as evidence and can be authorized again', (t) => {
  const f = fixture(t, 'paired-cancel', { ...guardedPolicy, observationReaders: observerIds });
  const order = f.deliver('paired-cancel');
  const { fuseId } = order;
  const cancel = (cancelId) => f.beginCancel(order, cancelId).executionAuthorized;
  assert.equal(cancel('fixture-paired-first'), true);
  const block = f.extend('fixture-foreign-block');
  f.chain.height += depth;
  const { authorization } = f.supersede(order, 'CancelFuse', f.agree('AccountBlock', block.id, { block }));
  assert.deepEqual([authorization.operationId, authorization.height, authorization.observerIds], [fuseId, eligibleHeight, observerIds]);
  assert.equal(cancel('fixture-paired-second'), true);
});

test('a cancellation that the contract rejected is closed by its own block and starts again', (t) => {
  const f = fixture(t, 'rejected', { ...providerPolicy, observationReaders: observerIds });
  const order = f.deliver('rejected');
  const { fuseId, orderId } = order;
  const proof = (block, fields) => f.agree('AccountBlock', block.id, { block: { ...block, ...fields } });
  const cancel = (cancelId) => f.beginCancel(order, cancelId, f.agree('Fuse', fuseId, f.fusion(order, order.signed, eligibleHeight)));
  assert.equal(cancel('fixture-rejected-first').executionAuthorized, true);
  f.publish('Cancel', order, f.cancelFields(order, 'fixture-rejected-first'));
  const block = f.extend('fixture-rejected-first');
  f.chain.height += depth;
  for (const observation of [proof(block), proof(block, { rejected: 'yes' }), f.see({ ...block, rejected: true })]) {
    assert.equal(f.supersede(order, 'CancelFuse', observation), null);
  }
  f.chain.height -= 1;
  assert.equal(f.supersede(order, 'CancelFuse', proof(block, { rejected: true })), null);
  f.chain.height += 1;
  const record = f.supersede(order, 'CancelFuse', proof(block, { rejected: true }));
  assert.deepEqual([record.operationId, record.blockId, record.rejected], [block.id, block.id, true]);
  assert.deepEqual(readReconciliation(f.path).providerAccount, { status: 'idle' });
  assert.throws(() => cancel('fixture-rejected-first'), /already superseded/);
  assert.equal(cancel('fixture-rejected-second').executionAuthorized, true);
  assert.equal(f.journal.readCancellation(orderId), 'fixture-rejected-second');
});

test('a rejected Fuse stays open because its refund still has to be received', (t) => {
  const f = fixture(t, 'rejected-fuse', guardedPolicy);
  const order = f.start('rejected-fuse');
  f.publish('Fuse', order, { ...order.terms, beneficiary: order.beneficiary });
  const block = { ...f.extend(order.fuseId), rejected: true };
  f.now = order.deliveryDeadlineAt;
  f.chain.height += depth;
  assert.equal(f.supersede(order, 'Fuse', f.see(block)), null);
  assert.equal(f.journal.readOrder(order.orderId).inventory, 'committed');
  // The rejected call of another operation still takes the account height.
  const other = fixture(t, 'rejected-other', guardedPolicy);
  const lost = other.start('rejected-other');
  const taken = { ...other.extend('fixture-other-call'), rejected: true };
  other.now = lost.deliveryDeadlineAt;
  other.chain.height += depth;
  assert.equal(other.supersede(lost, 'Fuse', other.see(taken)).rejected, undefined);
  assert.equal(other.journal.readOrder(lost.orderId).inventory, 'released');
});

test('no operation starts on an account frontier below a recorded block', (t) => {
  const f = fixture(t, 'outdated', { ...guardedPolicy, inventoryUnits: 3 * lot, compensateDeliveryShortfall: true });
  const next = f.pay('outdated-next');
  const cancel = (order, cancelId, accountFrontier) => f.journal.beginCancellation(
    { ...order.terms, receiver, cancelId, height: f.chain.height },
    { ...f.guarded(), accountFrontier, sourceObservation: f.fusion(order) });
  // A node that lags behind still shows the frontier before each recorded block.
  const order = f.deliver('outdated');
  assert.equal(f.begin(next, 'fixture-outdated-fuse', order.before), 'frontier-unobserved');
  assert.equal(cancel(order, 'fixture-outdated-cancel', order.before).frontierUnobserved, true);
  const short = f.confirm('outdated-short', { minEligibleHeight: eligibleHeight + 1 });
  assert.equal(short.liability, 'delivery-shortfall');
  assert.equal(f.begin(next, 'fixture-outdated-fuse', short.before), 'frontier-unobserved');

  const canceled = f.cancel(order, 'fixture-outdated-cancel');
  const refunded = f.view();
  f.receive(canceled, 'fixture-outdated-receive');
  assert.equal(f.begin(next, 'fixture-outdated-fuse', refunded), 'frontier-unobserved');

  const outdated = f.view();
  assert.equal(f.beginCancel(short, 'fixture-superseded-cancel').executionAuthorized, true);
  const block = f.extend('fixture-foreign-block');
  f.chain.height += depth;
  f.supersede(short, 'CancelFuse', f.see(block));
  assert.equal(f.begin(next, 'fixture-outdated-fuse', outdated), 'frontier-unobserved');
  assert.equal(cancel(short, 'fixture-next-cancel', outdated).frontierUnobserved, true);
  assert.equal(cancel(short, 'fixture-next-cancel', f.view()).executionAuthorized, true);
});

test('after a rollback the recorded block keeps its account height until another block takes it', (t) => {
  const f = fixture(t, 'kept-height', { ...providerPolicy, inventoryUnits: 3 * lot });
  const order = f.confirm('kept-height');
  const next = f.pay('kept-height-next');
  f.rollBack(order.before);
  const publish = () => f.journal.authorizeFusePublication(order.orderId, order.signed, f.view()).publicationAuthorized;
  assert.deepEqual([f.begin(next), publish()], ['frontier-unobserved', true]);
  assert.throws(() => f.pay('kept-height-late'), /out of date/);
  f.rollBack(order.before);
  f.extend('fixture-foreign-block');
  assert.equal(f.pay('kept-height-late').job, 'ready');
  assert.deepEqual([publish(), f.begin(next)], [false, 'unresolved']);

  // Before v26 the next order could begin on the lower frontier. The upgraded journal still does not sign its block.
  f.rollBack(order.before);
  const legacy = new DatabaseSync(f.path);
  legacy.prepare('UPDATE fuse_frontiers SET frontier_id = ?, frontier_height = ? WHERE order_id = ?')
    .run(f.chain.frontierId, f.chain.frontierHeight, next.orderId);
  legacy.close();
  const sign = () => f.journal.checkFuseSigningFrontier(next.orderId, `${next.orderId}-fuse`, f.view());
  assert.deepEqual([sign(), publish()], [false, true]);
  assert.equal(f.journal.readFusePreparation(next.orderId).publicationState, 'pending');
});

test('a receive does not start on the account height of a recorded block of another order', (t) => {
  const f = fixture(t, 'outdated-receive', { ...guardedPolicy, inventoryUnits: 2 * lot });
  const order = f.cancel(f.deliver('outdated-a'), 'fixture-outdated-cancel');
  const refunded = f.view();
  f.receive(order, 'fixture-lost-receive');
  f.confirm('outdated-b');
  // The rollback removes the receive and the Fuse behind it. Another wallet takes the height of the receive.
  f.rollBack(refunded);
  const block = f.extend('fixture-other-wallet-block');
  f.chain.height += depth;
  f.supersede(order, 'Receive', f.see(block));
  assert.equal(f.beginReceive(order, 'fixture-next-receive').frontierUnobserved, true);
  f.extend('fixture-next-block');
  assert.equal(f.beginReceive(order, 'fixture-next-receive').executionAuthorized, true);
});

test('a cancellation is neither signed nor published while the chain is below its reclaim height', (t) => {
  const f = fixture(t, 'early', guardedPolicy);
  const order = f.deliver('early');
  const { orderId } = order;
  assert.equal(f.beginCancel(order, 'fixture-early-cancel').executionAuthorized, true);
  const signed = f.sign('Cancel', order, f.cancelFields(order, 'fixture-early-cancel'));
  const publish = () => f.journal.authorizeCancelPublication(orderId, signed, f.view()).publicationAuthorized;
  f.chain.height = eligibleHeight - 1;
  assert.deepEqual([f.journal.checkCancelSigningFrontier(orderId, 'fixture-early-cancel', f.view()), publish()], [false, false]);
  f.anchorMissing = true;
  assert.equal(publish(), false);
  f.anchorMissing = false;
  f.chain.height = eligibleHeight;
  assert.equal(publish(), true);
  f.chain.height -= 1;
  assert.equal(publish(), false);
});

test('a settlement without a recorded deadline can still close a dead Fuse', (t) => {
  const f = fixture(t, 'historical', guardedPolicy);
  const order = f.start('historical');
  const legacy = new DatabaseSync(f.path);
  legacy.exec('UPDATE settlements SET observed_at = NULL, paid_msat = NULL;');
  legacy.close();
  assert.throws(() => f.journal.recordDeliveryTimeout(order.orderId), /has not been established/);
  const block = f.extend('fixture-foreign-block');
  f.chain.height += depth;
  f.supersede(order, 'Fuse', f.see(block));
  const { inventory, liability } = f.journal.readOrder(order.orderId);
  assert.deepEqual([inventory, liability], ['released', 'delivery-timeout']);
  assert.equal(f.approve(order, 'delivery-timeout', order.amountMsat), true);
});

test('a settlement without a recorded deadline is claimed at once when its Fuse falls short', (t) => {
  for (const [name, compensateDeliveryShortfall, claim, job] of [
    ['historical-short', false, 'delivery-timeout', 'delivered'], ['historical-shortfall', true, 'delivery-shortfall', 'unresolved'],
  ]) {
    const f = fixture(t, name, { ...guardedPolicy, compensateDeliveryShortfall });
    const order = f.start(name, { minEligibleHeight: eligibleHeight + 1 });
    const legacy = new DatabaseSync(f.path);
    legacy.exec('UPDATE settlements SET observed_at = NULL, paid_msat = NULL;');
    legacy.close();
    order.signed = f.publish('Fuse', order, { ...order.terms, beneficiary: order.beneficiary, minEligibleHeight: order.minEligibleHeight });
    f.extend(order.fuseId);
    const recorded = f.observe(order);
    assert.deepEqual([recorded.liability, recorded.job, recorded.inventory], [claim, job, 'committed']);
    assert.deepEqual(readReconciliation(f.path).providerAccount, { status: 'idle' });
    assert.equal(f.journal.readReclaimTerms(order.orderId).earliestHeight, eligibleHeight + 1);
  }
});

test('a clock that steps back adds no second claim to a missed delivery', (t) => {
  const f = fixture(t, 'clock', { ...guardedPolicy, compensateDeliveryShortfall: true });
  const order = f.start('clock', { minEligibleHeight: eligibleHeight + 1 });
  order.signed = f.publish('Fuse', order, { ...order.terms, beneficiary: order.beneficiary, minEligibleHeight: order.minEligibleHeight });
  f.extend(order.fuseId);
  f.now = order.deliveryDeadlineAt;
  f.journal.recordDeliveryTimeout(order.orderId);
  f.now -= 1;
  const { job, liability } = f.observe(order);
  assert.deepEqual([job, liability, f.journal.snapshot().liabilities], ['delivered', 'delivery-timeout', 1]);
});

test('a replacement never revives an order that is closed or claimed', (t) => {
  const f = fixture(t, 'closed', providerPolicy);
  const order = f.start('closed');
  const { orderId, fuseId } = order;
  const replace = () => f.journal.beginFulfillment(orderId, 'fixture-revived-fuse', { ...f.guarded(), replaces: fuseId });
  const block = f.extend('fixture-foreign-block');
  f.chain.height += depth;
  f.now = order.deliveryDeadlineAt;
  f.supersede(order, 'Fuse', f.see(block));
  // The clock steps back below the deadline. The claim and the freed lot still count.
  f.now -= 1;
  assert.deepEqual(replace(), { orderId, fuseId, executionAuthorized: false, status: 'unresolved' });
  assert.equal(f.approve(order, 'delivery-timeout', order.amountMsat), true);
  assert.equal(f.start('closed-next').job, 'ready');
});

test('a recovery block that was never cleared for signing can be replaced', (t) => {
  const f = fixture(t, 'recovery-block', { ...providerPolicy, observationReaders: observerIds });
  const order = f.deliver('recovery-block');
  const { orderId } = order;
  const begin = (cancelId, options) => f.journal.beginCancellation({ ...order.terms, receiver, cancelId, height: f.chain.height },
    { ...f.guarded(), sourceObservation: f.fusion(order), ...options }).executionAuthorized;
  assert.equal(begin('fixture-first-cancel'), true);
  f.price = 1_050;
  assert.equal(f.journal.checkCancelSigningFrontier(orderId, 'fixture-first-cancel', f.view()), false);
  assert.equal(begin('fixture-second-cancel'), false);
  assert.equal(begin('fixture-second-cancel', { replaces: 'fixture-first-cancel', plasmaPrice: 1_100 }), true);
  assert.equal(f.journal.readCancelPreparation(orderId).plannedPlasma.price, 1_100);
  const signed = f.publish('Cancel', order, f.cancelFields(order, 'fixture-second-cancel'));
  assert.equal(begin('fixture-third-cancel', { replaces: 'fixture-second-cancel' }), false);
  const before = f.view();
  const confirm = (returnId) => {
    const { momentumHeight: cancelHeight } = f.extend('fixture-second-cancel');
    return { ...order, signed, fields: { ...f.cancelFields(order, 'fixture-second-cancel'), returnId, cancelHeight } };
  };
  const receive = (canceled, receiveId, options) => f.journal.beginReturnReceive({ ...canceled.fields, receiver, receiveId },
    f.refund(canceled), f.view(), { plasmaPrice: f.price, ...options });
  const lost = confirm('fixture-first-return');
  assert.equal(receive(lost, 'fixture-first-receive', { plasmaPrice: f.price - 1 }).plasmaUnavailable, true);
  assert.equal(receive(lost, 'fixture-first-receive').executionAuthorized, true);
  // The cancellation is confirmed again, so its refund is another block. The receive was not signed yet.
  f.rollBack(before);
  const canceled = confirm('fixture-second-return');
  const { refundReplaced, returnId } = receive(canceled, 'fixture-second-receive');
  assert.deepEqual([refundReplaced, returnId], [true, 'fixture-first-return']);
  assert.equal(receive(canceled, 'fixture-second-receive', { replaces: 'fixture-first-receive', plasmaPrice: 1_100 }).executionAuthorized, true);
  assert.equal(f.journal.readReceivePreparation(orderId).plannedPlasma.price, 1_100);
  const own = f.publish('Receive', order, { ...canceled.fields, receiveId: 'fixture-second-receive' });
  const { executionAuthorized, refundReplaced: another } = receive(canceled, 'fixture-third-receive', { replaces: 'fixture-second-receive' });
  assert.deepEqual([executionAuthorized, another], [false, undefined]);
  assert.equal(f.reclaim(canceled, f.extend('fixture-second-receive'), own), 'returned');
});

for (const [name, terms] of [['evidence', guardedPolicy], ['provider-evidence', providerPolicy]]) {
  test(`contract facts from a single observer have to prove each step (${name})`, (t) => {
    const f = fixture(t, name, terms);
    const order = f.start(name);
    const { fuseId } = order;
    order.signed = f.publish('Fuse', order, { ...order.terms, beneficiary: order.beneficiary });
    f.extend(fuseId);
    const rejected = { contract: { method: 'Fuse', state: 'rejected', fuseId }, entry: null };
    const outdated = f.fusion(order);
    f.chain.height += 1;
    for (const facts of [f.fusion(order, eligibleHeight, rejected), f.fusion(order, eligibleHeight + 1), outdated]) {
      assert.equal(f.observe(order, eligibleHeight, facts).job, 'unresolved');
    }
    assert.equal(f.observe(order).job, 'delivered');

    f.chain.height = eligibleHeight;
    const cancelId = `fixture-${name}-cancel`;
    for (const facts of [f.fusion(order, eligibleHeight, { entry: null }), f.fusion(order, eligibleHeight + 3)]) {
      assert.equal(f.beginCancel(order, cancelId, facts).observationUnverified, true);
    }
    const canceled = f.cancel(order, cancelId);
    const refund = (fields) => ({ ...f.refund(canceled), ...fields });
    const receiveId = `fixture-${name}-receive`;
    const receive = (evidence) => f.journal.beginReturnReceive({ ...canceled.fields, receiver, receiveId }, evidence, f.view(),
      { plasmaPrice: f.price });
    for (const fields of [{ returnSend: null }, { contract: { ...f.refund(canceled).contract, state: 'rejected' } },
      { returnSend: { ...f.refund(canceled).returnSend, id: 'fixture-other-return' } },
      f.seen(canceled, { id: 'fixture-other-wallet-receive', momentumHeight: f.chain.height })]) {
      assert.equal(receive(refund(fields)).observationUnverified, true);
    }
    assert.equal(receive(refund()).executionAuthorized, true);
    const signed = f.publish('Receive', order, { ...canceled.fields, receiveId });
    const block = f.extend(receiveId);
    assert.equal(f.reclaim(canceled, block, signed, f.refund(canceled)), 'committed');
    assert.equal(f.reclaim(canceled, block, signed), 'returned');
  });
}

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

test('a Fuse that a rollback confirms at another height is followed to its new reclaim height', (t) => {
  const f = fixture(t, 'moved', { ...providerPolicy, inventoryUnits: 2 * lot, observationReaders: observerIds });
  const order = f.confirm('moved');
  const { orderId, fuseId, signed } = order;
  const at = (height, fields) => f.fusion(order, height, fields);
  f.rollBack(order.before);
  assert.equal(f.journal.authorizeFusePublication(orderId, signed, f.view()).publicationAuthorized, true);
  f.extend(fuseId);
  f.now = order.deliveryDeadlineAt;
  const moved = eligibleHeight + 2;
  const stale = at(moved);
  f.chain.height += 1;
  for (const facts of [null, stale, at(moved + 1), at(moved, { payloadSha256: '0'.repeat(64) })]) {
    assert.throws(() => f.observe(order, moved, facts), /conflicts with the stored observation/);
  }
  f.chain.height = moved;
  assert.equal(f.beginCancel(order, 'fixture-moved-cancel', at(moved)).observationUnverified, true);
  const { job, liability } = f.observe(order, moved, at(moved));
  assert.deepEqual([job, liability, f.journal.readReclaimTerms(orderId).earliestHeight], ['delivered', null, moved]);
  const [receipt] = readReconciliation(f.path, { orderId }).order.observationAgreements;
  assert.deepEqual([receipt.step, receipt.height], ['fuse-observed', moved]);
  assert.equal(f.beginCancel(order, 'fixture-moved-cancel', at(moved)).executionAuthorized, true);
  assert.throws(() => f.observe(order, moved + 1, at(moved + 1)), /conflicts with the stored observation/);
});

test('a shortfall keeps its claim when a rollback moves its reclaim height', (t) => {
  const f = fixture(t, 'moved-shortfall', { ...guardedPolicy, compensateDeliveryShortfall: true });
  const quotedHeight = eligibleHeight + 10;
  const order = f.confirm('moved-shortfall', { minEligibleHeight: quotedHeight });
  assert.deepEqual([order.job, order.liability, order.shortfallHeight], ['unresolved', 'delivery-shortfall', eligibleHeight]);
  f.rollBack(f.view());
  const moved = quotedHeight + 1;
  assert.throws(() => f.observe(order, moved, null), /conflicts with the stored observation/);
  const followed = f.observe(order, moved);
  assert.deepEqual([followed.job, followed.liability, followed.shortfallHeight], ['unresolved', 'delivery-shortfall', moved]);
  assert.equal(f.journal.readReclaimTerms(order.orderId).earliestHeight, moved);
});

test('a delivered Fuse that a rollback removed frees its lot and leaves a claim for the full payment', (t) => {
  const f = fixture(t, 'removed', { ...providerPolicy, observationReaders: observerIds });
  const order = f.confirm('removed');
  const { orderId, fuseId, block, amountMsat } = order;
  const proof = (seen) => f.agree('AccountBlock', seen.id, { block: seen });
  f.chain.height += depth;
  assert.equal(f.supersede(order, 'Fuse', proof(block)), null);
  f.chain.height -= depth;
  f.rollBack(order.before);
  const other = f.extend('fixture-other-block');
  f.chain.height += depth;
  assert.throws(() => f.supersede(order, 'Fuse', proof(other)), /missed delivery deadline/);
  f.now = order.deliveryDeadlineAt;
  const record = f.supersede(order, 'Fuse', proof(other));
  assert.deepEqual([record.operationId, record.blockId, record.removed], [fuseId, other.id, { eligibleHeight }]);
  const { job, inventory, liability } = f.journal.readOrder(orderId);
  assert.deepEqual([job, inventory, liability], ['unresolved', 'released', 'delivery-timeout']);
  assert.equal(f.journal.readReclaimTerms(orderId), null);
  assert.equal(f.journal.snapshot().availableUnits, lot);
  assert.equal(f.approve(order, 'delivery-timeout', amountMsat), true);
});

test('an excess is paid out only for a final Fuse and otherwise becomes part of the full refund', (t) => {
  const f = fixture(t, 'excess', { ...guardedPolicy, inventoryUnits: 3 * lot, maxReservedUnits: 3 * lot });
  const excessMsat = 7;
  const approveExcess = (order, evidence) => f.approve(order, 'overpaid', excessMsat, evidence);
  const paid = f.confirm('excess-paid', { excessMsat });
  assert.equal(paid.liability, 'overpaid');
  f.chain.height += depth - 1;
  for (const evidence of [undefined, f.see(paid.block), f.see({ ...paid.block, id: 'fixture-other-block', momentumHeight: 1 })]) {
    assert.throws(() => approveExcess(paid, evidence), /can no longer be rolled back/);
  }
  f.chain.height += 1;
  assert.equal(approveExcess(paid, f.see(paid.block)), true);
  assert.equal(approveExcess(paid), false);

  const removed = f.confirm('excess-removed', { excessMsat });
  f.rollBack(removed.before);
  const other = f.extend('fixture-other-block');
  f.chain.height += depth;
  assert.throws(() => f.supersede(removed, 'Fuse', f.see(other)), /missed delivery deadline/);
  f.now = removed.deliveryDeadlineAt;
  f.supersede(removed, 'Fuse', f.see(other));
  assert.throws(() => approveExcess(removed, f.see(removed.block)), /does not match/);
  assert.equal(f.approve(removed, 'delivery-timeout', removed.amountMsat + excessMsat), true);
  // A node that still shows the old account frontier cannot bring the dead block back.
  assert.equal(f.journal.authorizeFusePublication(removed.orderId, removed.signed, removed.before).publicationAuthorized, false);

  // An earlier version could approve an excess before its Fuse was final.
  const early = f.confirm('excess-early', { excessMsat });
  const legacy = new DatabaseSync(f.path);
  legacy.prepare("INSERT INTO compensations VALUES (?, 'fixture-early-approval', 'fixture-early-payout', 'fixture-early-destination', NULL)")
    .run(early.orderId);
  legacy.close();
  f.rollBack(early.before);
  const next = f.extend('fixture-next-block');
  f.chain.height += depth;
  f.now = early.deliveryDeadlineAt;
  assert.throws(() => f.supersede(early, 'Fuse', f.see(next)), /already approved/);
  assert.equal(f.journal.readOrder(early.orderId).job, 'delivered');
});

test('a delivery is final once its Fuse is too deep for a rollback and still has its reclaim height', (t) => {
  const f = fixture(t, 'final', { ...providerPolicy, inventoryUnits: 2 * lot, observationReaders: observerIds });
  const order = f.confirm('final', { excessMsat: 7 });
  const { orderId, fuseId } = order;
  const lots = () => readReconciliation(f.path, { orderId, includePending: true });
  const view = (block = order.block, height = eligibleHeight, fields) => ({
    block: f.agree('AccountBlock', fuseId, { block }), fusion: f.fusion(order, height, fields),
  });
  const record = (evidence = view()) => f.journal.recordFinalFuse(orderId, evidence);
  // The contract counts 3,600 momentums from the one in which it saw the Fuse. That one is final 30 momentums later.
  const finalHeight = eligibleHeight - 3_600 + depth;
  assert.deepEqual(lots().pending, [{ orderId, stage: 'payment-liability', lotStage: 'delivered', reclaimHeight: eligibleHeight, finalHeight }]);
  assert.equal(Object.hasOwn(lots().order, 'finalFuse'), false);
  // An older file cannot say that anybody checked it.
  f.journal.close();
  const older = new DatabaseSync(f.path);
  older.exec('DROP TABLE final_fuses; PRAGMA user_version = 31;');
  older.close();
  assert.deepEqual([lots().schemaVersion, lots().pending[0].finalHeight], [31, finalHeight]);
  f.reopen();
  f.chain.height = order.block.momentumHeight + depth - 1;
  assert.equal(record(), null);
  f.chain.height += 1;
  const { block, fusion } = view();
  assert.equal(f.journal.recordFinalFuse(orderId), null);
  for (const evidence of [{}, { block }, { fusion }, { block, fusion: { ...fusion } }, { block: f.see(order.block), fusion },
    view({ ...order.block, rejected: true }), view(order.block, eligibleHeight, { payloadSha256: '0'.repeat(64) }),
    view(order.block, eligibleHeight, { entry: { ...fusion.entry, beneficiary: 'fixture-other-beneficiary' } })]) {
    assert.equal(record(evidence), null);
  }
  // The two facts may not come from two states of the chain.
  const earlier = f.view();
  f.chain.height += 1;
  f.anchors.push(earlier);
  assert.equal(record({ block: view().block, fusion }), null);
  // A rollback moved the height from which the Fuse can be canceled, and nobody has observed that yet.
  assert.throws(() => record(view(order.block, eligibleHeight + 2)), /observe its delivery again first/);
  assert.equal(f.journal.readFinalFuse(orderId), null);
  assert.throws(() => f.approve(order, 'overpaid', 7), /can no longer be rolled back/);
  for (const attempt of ['first', 'repeated']) assert.equal(record(), order.block.momentumHeight, attempt);
  f.reopen();
  // The excess needs no other proof now, and the report asks for nothing before the cancellation.
  assert.equal(f.journal.readFinalFuse(orderId), order.block.momentumHeight);
  assert.deepEqual(lots().pending, [{ orderId, stage: 'payment-liability', lotStage: 'delivered', reclaimHeight: eligibleHeight }]);
  // But a block that contradicts the record counts more.
  const { block: young } = view({ ...order.block, momentumHeight: f.chain.height });
  assert.throws(() => f.approve(order, 'overpaid', 7, young), /can no longer be rolled back/);
  assert.equal(f.approve(order, 'overpaid', 7), true);

  // A node that followed a losing branch was wrong. The new height needs a new look.
  const moved = eligibleHeight + 40;
  f.observe(order, moved);
  assert.equal(f.journal.readFinalFuse(orderId), null);
  assert.equal(lots().pending[0].finalHeight, finalHeight + 40);
  const again = { ...order.block, momentumHeight: order.block.momentumHeight + 40 };
  f.chain.height = again.momentumHeight + depth;
  assert.equal(record(view(again, moved)), again.momentumHeight);

  // The same holds for a Fuse that is gone after all.
  const gone = f.confirm('final-gone');
  const sight = { block: f.agree('AccountBlock', gone.fuseId, { block: gone.block }), fusion: f.fusion(gone) };
  assert.equal(f.journal.recordFinalFuse(gone.orderId, sight), null);
  f.chain.height += depth;
  const deep = { block: f.agree('AccountBlock', gone.fuseId, { block: gone.block }), fusion: f.fusion(gone) };
  assert.equal(f.journal.recordFinalFuse(gone.orderId, deep), gone.block.momentumHeight);
  f.rollBack(gone.before);
  const other = f.extend('fixture-final-other');
  f.chain.height += depth;
  f.now = gone.deliveryDeadlineAt;
  f.supersede(gone, 'Fuse', f.agree('AccountBlock', other.id, { block: other }));
  assert.equal(f.journal.readFinalFuse(gone.orderId), null);
  assert.throws(() => f.journal.recordFinalFuse(gone.orderId, deep), /no delivery whose Fuse/);

  // Once the lot is back, there is nothing left to confirm.
  const back = f.cancel(f.deliver('final-back'), 'fixture-final-cancel');
  assert.equal(f.finish(back, f.receive(back, 'fixture-final-receive')), 'recovered');
  assert.throws(() => f.journal.recordFinalFuse(back.orderId, {
    block: f.agree('AccountBlock', back.fuseId, { block: back.block }), fusion: f.fusion(back),
  }), /no delivery whose Fuse/);
});

test('a return frees the account at first sight and its lot once no rollback can remove it', (t) => {
  const f = fixture(t, 'returned', { ...providerPolicy, inventoryUnits: 2 * lot });
  const next = f.pay('returned-next');
  const order = f.cancel(f.deliver('returned'), 'fixture-returned-cancel');
  const refunded = f.view();
  const { block, signed } = f.receive(order, 'fixture-returned-receive');
  const report = () => readReconciliation(f.path, { orderId: order.orderId, includePending: true });
  const { pending, providerAccount, inventory, stages } = report();
  assert.deepEqual(pending[0], { orderId: order.orderId, stage: 'returned', finalHeight: block.momentumHeight + depth });
  assert.deepEqual([providerAccount.status, inventory.committedUnits, stages.returned], ['idle', 2 * lot, 1]);

  // A rollback confirms the receive again. The new height counts.
  f.rollBack(refunded);
  f.chain.height += 3;
  const moved = f.extend('fixture-returned-receive');
  f.chain.height = moved.momentumHeight + depth - 1;
  assert.equal(f.reclaim(order, moved, signed), 'returned');
  assert.equal(report().order.receiveHeight, moved.momentumHeight);
  // An upgrade takes back a lot that an older version freed too early. It needs the current height to tell.
  f.anchorMissing = true;
  assert.throws(() => f.reopen(25, order.orderId), /needs the current height/);
  f.anchorMissing = false;
  assert.deepEqual([report().schemaVersion, report().inventory.committedUnits], [25, lot]);
  f.reopen();
  assert.deepEqual([report().schemaVersion, report().order.stage, report().inventory.committedUnits], [33, 'returned', 2 * lot]);
  // The lot needs no more Plasma for its recovery, so the next Fuse may use what is left.
  f.plasma = 52_500;
  assert.equal(f.begin(next), 'unresolved');
  // The depth counts at the anchor of the observation, not at the height that another node reports.
  const earlier = f.view();
  const facts = f.seen(order, moved, signed);
  f.anchors = [facts, facts];
  f.chain.height += 1;
  assert.equal(f.reclaim(order, moved, signed, facts), 'returned');
  assert.equal(f.reclaim(order, moved, signed, earlier), 'returned');
  f.anchorMissing = true;
  assert.equal(f.reclaim(order, moved, signed, f.view()), 'returned');
  f.anchorMissing = false;
  assert.equal(f.reclaim(order, moved, signed), 'recovered');
  assert.throws(() => f.reclaim(order, { ...moved, momentumHeight: moved.momentumHeight + 1 }, signed), /conflicts with the stored/);
  f.reopen(25, order.orderId);
  assert.deepEqual([report().schemaVersion, report().inventory.committedUnits], [33, lot]);
});

for (const [name, extra] of [['reopened', {}], ['reopened-paired', { observationReaders: observerIds }]]) {
  test(`a receive that a rollback removed starts again for the new refund (${name})`, (t) => {
    const f = fixture(t, name, { ...providerPolicy, inventoryUnits: 2 * lot, ...extra });
    const order = f.cancel(f.deliver('reopened'), 'fixture-reopened-cancel');
    const { orderId, fields } = order;
    const refunded = f.view();
    const { block: lost } = f.receive(order, 'fixture-first-receive');
    // The cancellation is confirmed again. Its refund is a new block, so the recorded receive can never return.
    f.rollBack(refunded);
    const block = f.extend('fixture-foreign-block');
    const next = f.start('reopened-next');
    next.signed = f.publish('Fuse', next, { ...next.terms, beneficiary: next.beneficiary });
    f.extend(next.fuseId);
    f.chain.height += depth;
    const proof = () => f.agree('AccountBlock', block.id, { block });
    assert.throws(() => f.supersede(order, 'Receive', proof()), /account held/);
    f.observe(next);
    assert.throws(() => f.supersede(order, 'CancelFuse', proof()), /no open operation/);
    const record = f.supersede(order, 'Receive', proof());
    assert.deepEqual([record.operationId, record.removed],
      ['fixture-first-receive', { returnId: fields.returnId, receiveHeight: lost.momentumHeight }]);
    assert.deepEqual([f.journal.readOrder(orderId).returnId, f.journal.snapshot().availableUnits], [null, 0]);
    assert.deepEqual(readReconciliation(f.path).providerAccount, { status: 'held' });

    Object.assign(fields, { returnId: 'fixture-new-return', cancelHeight: refunded.height + 1 });
    assert.throws(() => f.beginReceive(order, 'fixture-first-receive'), /already superseded/);
    const behind = f.view();
    assert.equal(f.finish(order, f.receive(order, 'fixture-second-receive')), 'recovered');
    assert.deepEqual([f.journal.readOrder(orderId).returnId, f.journal.snapshot().availableUnits], ['fixture-new-return', lot]);

    // The node had followed a losing branch for longer than 30 momentums. Proof undoes even a final return.
    f.rollBack(behind);
    const taken = f.extend('fixture-next-foreign-block');
    f.chain.height += depth;
    assert.equal(f.supersede(order, 'Receive', f.agree('AccountBlock', taken.id, { block: taken })).operationId, 'fixture-second-receive');
    assert.deepEqual([f.journal.readOrder(orderId).inventory, f.journal.snapshot().availableUnits], ['committed', 0]);
  });
}

test('a rollback can undo a return that another wallet received', (t) => {
  // Without receive authority the journal records the receive of any wallet, so only the cancellation can be closed.
  const f = fixture(t, 'unattended', { ...guardedPolicy, requireReturnReceive: false, inventoryUnits: 2 * lot });
  const delivered = f.deliver('unattended');
  const before = f.view();
  const order = f.cancel(delivered, 'fixture-lost-cancel');
  const lost = f.extend('fixture-lost-receive');
  assert.equal(f.reclaim(order, lost), 'returned');
  f.rollBack(before);
  assert.equal(f.begin(f.pay('unattended-next')), 'frontier-unobserved');
  const block = f.extend('fixture-foreign-block');
  f.chain.height += depth;
  assert.throws(() => f.supersede(order, 'Receive', f.see(block)), /no open operation/);
  const record = f.supersede(order, 'CancelFuse', f.see(block));
  assert.deepEqual(record.removed, { returnId: order.fields.returnId, receiveHeight: lost.momentumHeight });
  assert.equal(f.journal.readOrder(order.orderId).returnId, null);
  assert.equal(f.beginCancel(delivered, 'fixture-next-cancel').executionAuthorized, true);

});

for (const [name, extra] of [['adopted', {}], ['adopted-paired', { observationReaders: observerIds }]]) {
  test(`the journal receives a refund itself after a rollback removed the receive of another wallet (${name})`, (t) => {
    const f = fixture(t, name, { ...providerPolicy, ...extra });
    const order = f.cancel(f.deliver(name), `fixture-${name}-cancel`);
    const foreign = f.extend('fixture-foreign-block');
    f.chain.height += depth;
    f.supersede(order, 'Receive', f.agree('AccountBlock', foreign.id, { block: foreign }));
    const refunded = f.view();
    const receive = (evidence) => f.journal.beginReturnReceive({ ...order.fields, receiver, receiveId: 'fixture-own-receive' },
      evidence, f.view(), { plasmaPrice: f.price });
    // The receive that the chain has now replaces the recorded one.
    for (const receiveId of ['fixture-first-wallet-receive', 'fixture-second-wallet-receive']) {
      const lagging = f.refund(order);
      assert.equal(f.reclaim(order, f.extend(receiveId)), 'returned');
      // A node that has not reached the receive yet still shows an open refund.
      f.anchors = [lagging, lagging];
      assert.equal(receive(lagging).observationUnverified, true);
      f.anchors = [];
      f.rollBack(refunded);
    }
    // An observer that only vouches for the refund does not outweigh the recorded return.
    const { payloadSha256, accountFrontier } = order.signed;
    assert.equal(receive({ ...f.view(), payloadSha256, accountFrontier }).observationUnverified, true);
    assert.equal(f.journal.readOrder(order.orderId).receiveId, 'fixture-second-wallet-receive');

    // The third receive counts as final, but the node had followed a losing branch. Facts undo it once the chain has
    // passed it by 30 momentums. Until then the node may only lag behind.
    const third = f.extend('fixture-third-wallet-receive');
    f.chain.height += depth;
    assert.equal(f.reclaim(order, third), 'recovered');
    f.rollBack(refunded);
    f.chain.height = third.momentumHeight + depth - 1;
    assert.equal(receive(f.refund(order)).observationUnverified, true);
    f.chain.height += 1;
    const next = f.start(`${name}-next`);
    assert.equal(receive(f.refund(order)).accountHeld, true);
    f.now = next.deliveryDeadlineAt;
    f.journal.recordDeliveryTimeout(next.orderId);
    assert.equal(receive(f.refund(order)).executionAuthorized, true);
    const { returnId, inventory } = f.journal.readOrder(order.orderId);
    assert.deepEqual([returnId, inventory], [null, 'committed']);
    assert.deepEqual(readReconciliation(f.path).providerAccount, { status: 'held' });
  });
}

test('a view behind the recorded account frontier withholds authority without recording a conflict', (t) => {
  const f = fixture(t, 'behind', guardedPolicy);
  const order = f.start('behind');
  const { frontierId, frontierHeight } = f.chain;
  const behind = { ...f.view(), frontierId: 'fixture-earlier-block', frontierHeight: frontierHeight - 1 };
  assert.equal(f.journal.checkFuseSigningFrontier(order.orderId, order.fuseId, behind), false);
  const signed = f.sign('Fuse', order, { ...order.terms, beneficiary: order.beneficiary });
  assert.equal(f.journal.authorizeFusePublication(order.orderId, signed, behind).publicationAuthorized, false);
  assert.equal(f.journal.readFusePreparation(order.orderId).publicationState, 'pending');
  assert.equal(f.journal.authorizeFusePublication(order.orderId, signed, f.view()).publicationAuthorized, true);

  const other = fixture(t, 'replaced-frontier', guardedPolicy);
  const waiting = other.start('replaced-frontier');
  const replaced = { ...other.view(), frontierId: 'fixture-other-block' };
  assert.equal(replaced.frontierHeight, frontierHeight);
  assert.notEqual(replaced.frontierId, frontierId);
  assert.equal(other.journal.checkFuseSigningFrontier(waiting.orderId, waiting.fuseId, replaced), false);
  assert.equal(other.journal.readFusePreparation(waiting.orderId).publicationState, 'conflicted');
});
