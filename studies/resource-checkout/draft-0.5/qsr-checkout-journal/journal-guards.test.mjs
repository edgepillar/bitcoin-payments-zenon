import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fixtureCancelFuseProfile, fixtureProfile } from './fixture-profiles.mjs';
import { createJournal, readReconciliation, reopenJournal } from './journal.mjs';
import { createSyntheticAgreementReader, readFixtureObservationAgreement } from './synthetic-zenon-observations.mjs';

const scratch = process.env.SPV_TASK_SCRATCH;
assert.ok(scratch, 'The guard cases require registered scratch files');
const { chainId, owner, plasmaContract, qsrToken } = fixtureCancelFuseProfile;
const { network, receiver } = fixtureProfile;
const policy = {
  inventoryUnits: 24, allocationUnits: 12, priceMsat: 5_000, quoteLifetimeMs: 60_000,
  maxUnpaidQuotes: 1, maxReservedUnits: 24, serializeProviderAccount: true,
};
const providerPolicy = {
  ...policy, requireProviderPlasma: true, requireFuseFrontier: true, requireCancelFrontier: true, requireReturnReceive: true,
};
const eligibleHeight = 3_610;
const identities = (name) => ({
  orderId: `fixture-order-${name}`, beneficiary: `fixture-beneficiary-${name}`, paymentId: `fixture-payment-${name}`,
});

function fixture(t, name, terms) {
  const state = { view: null };
  state.move = (height, frontierId, frontierHeight, price = 1_000) => {
    state.view = {
      chainId, owner, anchorId: `fixture-anchor-${height}`, height, momentumVersion: 2,
      nextFusionPrice: price, availablePlasma: 5_000_000, frontierId, frontierHeight,
    };
  };
  state.move(10, 'fixture-frontier', 5);
  const read = () => state.view;
  state.path = join(scratch, `guards-${name}.sqlite`);
  state.now = 10_000;
  state.journal = createJournal(state.path, {
    policy: terms, clock: () => state.now,
    readFixtureAnchor: read, readFixtureAccountFrontier: read, readFixtureProviderPlasma: read,
  });
  t.after(() => state.journal.close());
  state.buy = (label, fields = {}) => {
    const order = state.journal.quote({ ...identities(label), ...fields });
    return state.journal.acceptSettlement({
      paymentId: order.paymentId, network, receiver, amountMsat: order.amountMsat, settledAt: order.createdAt,
    });
  };
  state.guarded = () => ({ requiresPreparedPayload: true, accountFrontier: state.view, plasmaPrice: state.view.nextFusionPrice });
  return state;
}

const originalTerms = (order, fuseId) => ({ orderId: order.orderId, fuseId, chainId, owner, allocationUnits: 12 });

function envelope(preparation, terms, payload = Buffer.from(JSON.stringify(terms))) {
  return {
    ...terms, accountFrontier: preparation.accountFrontier, providerPlasma: preparation.providerPlasma,
    payload, payloadSha256: createHash('sha256').update(payload).digest('hex'),
  };
}

const published = ({ payloadSha256, accountFrontier }) => ({ payloadSha256, accountFrontier });

test('quote admission respects unpaid slots, stock, the held account and one order per beneficiary and incoming send', (t) => {
  const terms = { ...policy, requireFuseFrontier: true, requireReturnReceive: true };
  assert.throws(() => createJournal('unused', { policy: terms, clock: () => 0 }), /requires a guarded CancelFuse/);
  // Without the current height a journal could not apply the rules of these policies, so it does not open.
  for (const extra of [{ requireFuseFrontier: true }, { requireCancelFrontier: true }, { observationReaders: ['fixture-a', 'fixture-b'] }]) {
    assert.throws(() => createJournal(join(scratch, 'guards-blind.sqlite'), { policy: { ...policy, ...extra }, clock: () => 0 }),
      /needs an anchor reader/);
  }
  const f = fixture(t, 'admission', policy);
  const task = { incomingId: 'fixture-incoming-send', startHeight: 5, deadlineHeight: 90 };
  const first = f.journal.quote(identities('first'));
  assert.throws(() => f.journal.quote(identities('second')), /inventory admission refused/);
  f.buy('first');
  const fuseId = 'fixture-admission-fuse';
  assert.equal(f.journal.beginFulfillment(first.orderId, fuseId).executionAuthorized, true);
  assert.throws(() => f.journal.quote(identities('second')), /provider account held/);
  f.journal.observeDelivery({ ...originalTerms(first, fuseId), receiver, beneficiary: first.beneficiary, eligibleHeight });
  f.buy('second', { buyerReceiveTask: task });
  const { beneficiary } = identities('second');
  assert.throws(() => f.journal.quote({ ...identities('third'), beneficiary, buyerReceiveTask: task }), /task already has an order/);
  assert.equal(f.journal.snapshot().unpaidQuotes, 0);
  // The contract keeps the next Fuse for at least 3,600 momentums from now. Nothing guarantees a longer promise.
  const promise = (minEligibleHeight) => f.journal.quote({ ...identities('promise'), minEligibleHeight });
  assert.throws(() => promise(10 + 3_601), /out of reach/);
  assert.throws(() => promise(10 + 3_600), /inventory admission refused/);
  assert.throws(() => f.journal.quote({ ...identities('third'), buyerReceiveTask: task }), /inventory admission refused/);
  assert.equal(f.journal.snapshot().availableUnits, 0);
});

test('one Fuse grant binds one payload at its signed price and one matching delivery', (t) => {
  const f = fixture(t, 'signing', providerPolicy);
  const order = f.buy('signing');
  const { orderId, beneficiary } = order;
  const fuseId = 'fixture-signing-fuse';
  assert.equal(f.journal.beginFulfillment(orderId, fuseId, f.guarded()).executionAuthorized, true);
  assert.equal(f.journal.checkFuseSigningFrontier(orderId, fuseId, f.view), true);
  assert.equal(f.journal.checkFuseSigningFrontier(orderId, fuseId, f.view), false);

  const terms = { ...originalTerms(order, fuseId), beneficiary };
  const signed = envelope(f.journal.readFusePreparation(orderId), terms);
  f.move(11, 'fixture-frontier', 5, 1_200);
  const early = f.journal.authorizeFusePublication(orderId, signed, f.view);
  assert.deepEqual([early.publicationAuthorized, early.payloadSha256], [false, signed.payloadSha256]);
  const replacement = envelope(f.journal.readFusePreparation(orderId), terms, Buffer.from('a different signed payload'));
  f.move(12, 'fixture-frontier', 5);
  assert.equal(f.journal.authorizeFusePublication(orderId, replacement, f.view), null);
  assert.equal(f.journal.authorizeFusePublication(orderId, signed, f.view).publicationAuthorized, true);
  assert.equal(f.journal.authorizeFusePublication(orderId, signed, f.view).publicationAuthorized, true);
  assert.equal(f.journal.authorizeFusePublication(orderId, replacement, f.view), null);
  f.move(13, 'fixture-frontier', 5, 1_200);
  assert.equal(f.journal.authorizeFusePublication(orderId, signed, f.view).publicationAuthorized, false);
  f.move(14, fuseId, 6);
  assert.equal(f.journal.authorizeFusePublication(orderId, signed, f.view).publicationAuthorized, false);
  assert.equal(f.journal.readFusePreparation(orderId).publicationState, 'authorized');

  const delivery = { ...terms, receiver, eligibleHeight, ...published(signed) };
  for (const fields of [{ beneficiary: 'fixture-other-beneficiary' }, { allocationUnits: 11 }, { receiver: 'fixture-other-provider' }]) {
    assert.throws(() => f.journal.observeDelivery({ ...delivery, ...fields }), /does not match the original fusion/);
  }
  assert.equal(f.journal.observeDelivery({ ...delivery, payloadSha256: replacement.payloadSha256 }).job, 'unresolved');
  assert.equal(f.journal.observeDelivery(delivery).job, 'delivered');
});

test('a Fuse block that was never cleared for signing can be replaced when the price or the frontier moves', (t) => {
  const f = fixture(t, 'replaced', providerPolicy);
  const order = f.buy('replaced');
  const { orderId } = order;
  const begin = (fuseId, plasmaPrice, replaces) =>
    f.journal.beginFulfillment(orderId, fuseId, { ...f.guarded(), plasmaPrice, replaces });
  const sign = (fuseId) => f.journal.checkFuseSigningFrontier(orderId, fuseId, f.view);
  const [first, second, third, fourth] = ['first', 'second', 'third', 'fourth'].map((name) => `fixture-${name}-block`);
  assert.equal(begin(first, 1_000).executionAuthorized, true);
  // The block of the first Fuse carries too little Plasma once the price rises, so it can never be signed.
  f.move(11, 'fixture-frontier', 5, 1_050);
  assert.equal(sign(first), false);
  const { plannedPlasma, providerPlasma } = f.journal.readFusePreparation(orderId);
  assert.deepEqual([plannedPlasma, providerPlasma], [{ price: 1_000, amount: 52_500 }, null]);
  for (const replaces of [undefined, 'fixture-other-block']) {
    assert.deepEqual(begin(second, 1_050, replaces), { orderId, fuseId: first, executionAuthorized: false, status: 'unresolved' });
  }
  assert.equal(begin(first, 1_050, first).executionAuthorized, false);
  assert.equal(begin(second, 1_049, first).status, 'plasma-unavailable');
  assert.equal(f.journal.readOrder(orderId).job, 'ready');

  // A foreign block takes the account height. The next Fuse follows it and can still arrive in time.
  assert.equal(begin(second, 1_050).executionAuthorized, true);
  f.move(12, 'fixture-foreign-block', 6, 1_050);
  assert.equal(sign(second), false);
  assert.equal(f.journal.readFusePreparation(orderId).publicationState, 'conflicted');
  // The charge of the planned price has to be covered, not only the one of the current price.
  f.view.availablePlasma = 57_749;
  assert.equal(begin(third, 1_100, second).status, 'plasma-unavailable');
  f.view.availablePlasma = 57_750;
  assert.equal(begin(third, 1_100).executionAuthorized, true);
  assert.deepEqual([sign(second), sign(third)], [false, true]);
  assert.deepEqual(f.journal.readFusePreparation(orderId).providerPlasma, { price: 1_100, amount: 57_750 });
  assert.equal(begin(fourth, 1_100, third).fuseId, third);
  const terms = { ...originalTerms(order, third), beneficiary: order.beneficiary };
  assert.equal(f.journal.authorizeFusePublication(orderId, envelope(f.journal.readFusePreparation(orderId), terms), f.view)
    .publicationAuthorized, true);
});

test('a block is not replaced after the deadline, without recorded grants or for a price above the ceiling', (t) => {
  const f = fixture(t, 'kept', { ...providerPolicy, maxFusionPrice: 1_100 });
  const { orderId, deliveryDeadlineAt } = f.buy('kept');
  const begin = (journal, id, fuseId, options) => journal.beginFulfillment(id, fuseId, { ...f.guarded(), ...options });
  assert.equal(begin(f.journal, orderId, 'fixture-costly-block', { plasmaPrice: 1_101 }).status, 'plasma-unavailable');
  assert.equal(begin(f.journal, orderId, 'fixture-kept-block').executionAuthorized, true);
  // An operation from before v24 has no planned price. It is not signed, but its block can be replaced.
  const legacy = new DatabaseSync(f.path);
  legacy.exec('UPDATE fuse_frontiers SET planned_price = NULL;');
  legacy.close();
  f.move(11, 'fixture-frontier', 5, 1_050);
  f.now = deliveryDeadlineAt;
  assert.equal(begin(f.journal, orderId, 'fixture-late-block', { replaces: 'fixture-kept-block' }).fuseId, 'fixture-kept-block');
  f.now -= 1;
  assert.equal(f.journal.checkFuseSigningFrontier(orderId, 'fixture-kept-block', f.view), false);
  assert.throws(() => begin(f.journal, orderId, 'fixture-priced-block', { replaces: 'fixture-kept-block', plasmaPrice: undefined }),
    /needs the plasmaPrice/);
  assert.equal(begin(f.journal, orderId, 'fixture-priced-block', { replaces: 'fixture-kept-block' }).executionAuthorized, true);
  assert.equal(f.journal.checkFuseSigningFrontier(orderId, 'fixture-priced-block', f.view), true);
  assert.equal(f.journal.readFusePreparation(orderId).providerPlasma.price, 1_050);

  const plain = fixture(t, 'kept-ordinary', { ...providerPolicy, requireProviderPlasma: false });
  const other = plain.buy('kept-ordinary');
  assert.equal(begin(plain.journal, other.orderId, 'fixture-first-block').executionAuthorized, true);
  assert.equal(begin(plain.journal, other.orderId, 'fixture-next-block', { replaces: 'fixture-first-block' }).fuseId, 'fixture-first-block');
});

test('cancellation waits for eligibility and a return block cannot serve another order in the other role', (t) => {
  const f = fixture(t, 'reclaim', policy);
  f.move(eligibleHeight + 40, 'fixture-frontier', 5);
  const reclaim = (label, returnId, receiveId) => {
    const order = f.buy(label);
    const terms = { ...originalTerms(order, `fixture-fuse-${label}`), receiver };
    f.journal.beginFulfillment(order.orderId, terms.fuseId);
    f.journal.observeDelivery({ ...terms, beneficiary: order.beneficiary, eligibleHeight });
    const cancelId = `fixture-cancel-${label}`;
    assert.throws(() => f.journal.beginCancellation({ ...terms, cancelId, height: eligibleHeight - 1 }), /not eligible/);
    assert.equal(f.journal.readCancellation(order.orderId), null);
    assert.equal(f.journal.beginCancellation({ ...terms, cancelId, height: eligibleHeight }).executionAuthorized, true);
    return f.journal.observeReclaim({
      ...terms, cancelId, returnId, receiveId, kind: 'spendable-return', receiveHeight: eligibleHeight + 2,
    }, f.view);
  };
  assert.equal(reclaim('reclaim-a', 'fixture-return-a', 'fixture-receive-a').inventory, 'recovered');
  assert.throws(() => reclaim('reclaim-b', 'fixture-receive-a', 'fixture-receive-b'), /different role/);
  assert.equal(f.journal.readOrder('fixture-order-reclaim-b').inventory, 'committed');
  assert.equal(f.journal.snapshot().returns, 1);
});

test('each recovery step signs its own payload and each return belongs to one order', (t) => {
  const f = fixture(t, 'returns', providerPolicy);
  const sign = (operation, orderId, terms, payload) => {
    assert.equal(f.journal[`check${operation}SigningFrontier`](orderId, terms.receiveId ?? terms.cancelId ?? terms.fuseId, f.view), true);
    return envelope(f.journal[`read${operation}Preparation`](orderId), { ...terms, operation }, payload);
  };
  const cancelled = (label, start) => {
    const order = f.buy(label);
    const { orderId, beneficiary } = order;
    const fuseId = `fixture-fuse-${label}`;
    const cancelId = `fixture-cancel-${label}`;
    const terms = originalTerms(order, fuseId);
    f.journal.beginFulfillment(orderId, fuseId, f.guarded());
    const fusion = sign('Fuse', orderId, { ...terms, beneficiary });
    assert.equal(f.journal.authorizeFusePublication(orderId, fusion, f.view).publicationAuthorized, true);
    f.move(eligibleHeight + start, fuseId, start + 1);
    f.journal.observeDelivery({ ...terms, receiver, beneficiary, eligibleHeight, ...published(fusion) });
    f.journal.beginCancellation({ ...terms, receiver, cancelId, height: f.view.height }, { ...f.guarded(), sourceObservation: f.view });
    const cancelTerms = { ...terms, cancelId, eligibleHeight, plasmaContract, qsrToken };
    const cancellation = sign('Cancel', orderId, cancelTerms);
    assert.equal(f.journal.authorizeCancelPublication(orderId, { ...cancellation, ...envelope(
      f.journal.readCancelPreparation(orderId), cancelTerms, fusion.payload) }, f.view), null);
    assert.equal(f.journal.authorizeCancelPublication(orderId, cancellation, f.view).publicationAuthorized, true);
    f.move(eligibleHeight + start + 1, cancelId, start + 2);
    return { orderId, cancelTerms, evidence: { ...f.view, ...published(cancellation) }, cancelHeight: f.view.height };
  };
  const begin = ({ cancelTerms, evidence, cancelHeight }, returnId, receiveId) =>
    f.journal.beginReturnReceive({ ...cancelTerms, receiver, returnId, receiveId, cancelHeight }, evidence, f.view,
      { plasmaPrice: f.view.nextFusionPrice });

  const a = cancelled('returns-a', 5);
  const [returnId, receiveId] = ['fixture-return-a', 'fixture-receive-a'];
  assert.equal(begin(a, returnId, receiveId).executionAuthorized, true);
  const { cancelHeight } = a;
  const receive = sign('Receive', a.orderId, { ...a.cancelTerms, returnId, receiveId, cancelHeight });
  assert.equal(f.journal.authorizeReceivePublication(a.orderId, receive, f.view).publicationAuthorized, true);
  assert.equal(f.journal.observeReclaim({
    ...a.cancelTerms, ...a.evidence, receiver, returnId, receiveId, cancelHeight, kind: 'spendable-return',
    receiveHeight: cancelHeight + 1, receivePayloadSha256: receive.payloadSha256, receiveAccountFrontier: receive.accountFrontier,
  }).receiveId, receiveId);

  f.move(eligibleHeight + 7, receiveId, 8);
  const b = cancelled('returns-b', 8);
  for (const ids of [[returnId, 'fixture-receive-b'], [receiveId, 'fixture-receive-b'], ['fixture-return-b', returnId]]) {
    assert.throws(() => begin(b, ...ids), /already bound to another order/);
  }
  assert.equal(f.journal.readReturnReceive(b.orderId), null);
  assert.equal(begin(b, 'fixture-return-b', 'fixture-receive-b').executionAuthorized, true);
});

test('a process that stays open while another one upgrades the journal stops writing', (t) => {
  const f = fixture(t, 'overtaken', policy);
  const order = f.journal.quote(identities('overtaken'));
  const upgraded = new DatabaseSync(f.path);
  const { user_version: version } = upgraded.prepare('PRAGMA user_version').get();
  upgraded.exec(`PRAGMA user_version = ${version + 2};`);
  assert.throws(() => f.journal.recordCanceledInvoice(order.orderId), /another process upgraded the journal/);
  assert.equal(f.journal.readOrder(order.orderId).inventory, 'reserved');
  upgraded.exec(`PRAGMA user_version = ${version};`);
  assert.equal(f.journal.recordCanceledInvoice(order.orderId).inventory, 'released');

  // A journal that cannot be opened is not upgraded either.
  const guarded = fixture(t, 'unopened', { ...policy, requireFuseFrontier: true });
  guarded.journal.close();
  const older = new DatabaseSync(guarded.path);
  older.exec(`PRAGMA user_version = ${version - 2};`);
  older.close();
  upgraded.close();
  assert.throws(() => reopenJournal(guarded.path, { clock: () => 0 }), /needs an anchor reader/);
  assert.equal(readReconciliation(guarded.path).schemaVersion, version - 2);
});

test('observer agreement requires equal facts, the original object and an unchanged anchor', () => {
  let anchor = { chainId, anchorId: 'fixture-anchor-20', height: 20 };
  const readFixtureAnchor = () => anchor;
  const operationId = 'fixture-agreement-fuse';
  const observerIds = ['fixture-observer-a', 'fixture-observer-b'];
  const facts = (allocationUnits) => ({
    ...anchor, contract: { method: 'Fuse', state: 'applied', fuseId: operationId },
    entry: { id: operationId, owner, beneficiary: 'fixture-agreement-beneficiary', allocationUnits, eligibleHeight },
  });
  const agree = (secondUnits) => createSyntheticAgreementReader({
    operation: 'Fuse', readFixtureAnchor,
    readers: [{ id: observerIds[0], read: () => facts(12) }, { id: observerIds[1], read: () => facts(secondUnits) }],
  })(operationId);
  const receipt = (observation, operation = 'Fuse') =>
    readFixtureObservationAgreement(observation, { operation, operationId, observerIds, readFixtureAnchor });
  assert.equal(agree(13), undefined);
  const agreed = agree(12);
  assert.deepEqual(receipt(agreed).observerIds, observerIds);
  assert.equal(receipt(structuredClone(agreed)), null);
  assert.equal(receipt(agreed, 'CancelFuse'), null);
  anchor = { chainId, anchorId: 'fixture-anchor-21', height: 21 };
  assert.equal(receipt(agreed), null);
});
