import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createLndFixtureObserver, lndFixturePaymentId } from '../qsr-checkout-profiles/lnd-lookup.mjs';
import { fixtureCancelFuseProfile, fixtureFuseProfile, fixtureProfile } from './fixture-profiles.mjs';
import { createJournal, readReconciliation, reopenJournal } from './journal.mjs';
import { normalizeFixtureTaskPrice, taskPriceFitsLot } from './synthetic-task-plasma.mjs';
import { createSyntheticAgreementReader } from './synthetic-zenon-observations.mjs';

const scratch = process.env.SPV_TASK_SCRATCH;
assert.ok(scratch, 'The Plasma cases require registered scratch files');
const policy = {
  inventoryUnits: 48, allocationUnits: 12, priceMsat: 500_000, quoteLifetimeMs: 60_000,
  maxUnpaidQuotes: 4, maxReservedUnits: 48, serializeProviderAccount: true,
};
const providerPolicy = {
  ...policy, requireProviderPlasma: true, requireFuseFrontier: true, requireCancelFrontier: true, requireReturnReceive: true,
};
const { chainId, owner } = fixtureFuseProfile;
const { network, receiver } = fixtureProfile;
const pricedAnchor = (height, price, frontierId, frontierHeight) => ({
  chainId, owner, anchorId: `fixture-anchor-${height}`, height, momentumVersion: 2,
  nextFusionPrice: price, availablePlasma: 5_000_000, frontierId, frontierHeight,
});
const identities = (name) => ({
  orderId: `fixture-order-${name}`, beneficiary: `fixture-beneficiary-${name}`, paymentId: `fixture-payment-${name}`,
});
const settle = (journal, order) => journal.acceptSettlement({
  paymentId: order.paymentId, network, receiver, amountMsat: order.amountMsat, settledAt: order.createdAt,
});

function database(t, name, terms, readers) {
  const path = join(scratch, `zenon-controls-${name}.sqlite`);
  const options = { clock: () => 10_000, ...readers };
  let current = createJournal(path, { ...options, policy: terms });
  t.after(() => current.close());
  return {
    path,
    get journal() { return current; },
    reopen() {
      current.close();
      current = reopenJournal(path, options);
    },
  };
}

function publish(journal, operation, orderId, terms, view) {
  const prepared = journal[`read${operation}Preparation`](orderId);
  const payload = Buffer.from(JSON.stringify({ ...terms, operation }));
  const envelope = {
    ...terms, accountFrontier: prepared.accountFrontier, providerPlasma: prepared.providerPlasma,
    payload, payloadSha256: createHash('sha256').update(payload).digest('hex'),
  };
  assert.equal(journal[`authorize${operation}Publication`](orderId, envelope, view).publicationAuthorized, true);
  return { payloadSha256: envelope.payloadSha256, accountFrontier: envelope.accountFrontier };
}

function authorize(journal, operation, orderId, terms, view) {
  assert.equal(journal[`check${operation}SigningFrontier`](orderId, terms.receiveId ?? terms.cancelId ?? terms.fuseId, view), true);
  return publish(journal, operation, orderId, terms, view);
}

test('a persisted provider price ceiling blocks quote and fresh Fuse but permits original stock recovery', (t) => {
  let view = pricedAnchor(10, 1_100, 'fixture-frontier', 5);
  const f = database(t, 'ceiling', { ...providerPolicy, maxFusionPrice: 1_100 }, {
    readFixtureAnchor: () => view, readFixtureAccountFrontier: () => view, readFixtureProviderPlasma: () => view,
  });
  const first = f.journal.quote(identities('ceiling-a'));
  const second = f.journal.quote(identities('ceiling-b'));
  for (const order of [first, second]) settle(f.journal, order);
  const fuseId = 'fixture-original-fuse';
  const start = (orderId, id) => f.journal.beginFulfillment(orderId, id, { accountFrontier: view, plasmaPrice: view.nextFusionPrice, requiresPreparedPayload: true });
  assert.equal(start(first.orderId, fuseId).executionAuthorized, true);
  view = pricedAnchor(11, 1_500, 'fixture-frontier', 5);
  assert.equal(f.journal.checkFuseSigningFrontier(first.orderId, fuseId, view), false);
  assert.equal(f.journal.readFusePreparation(first.orderId).providerPlasma, null);
  f.reopen();
  assert.deepEqual(start(first.orderId, 'fixture-replacement-fuse'), {
    orderId: first.orderId, fuseId, executionAuthorized: false, status: 'unresolved',
  });
  view = pricedAnchor(12, 1_100, 'fixture-frontier', 5);
  const terms = { orderId: first.orderId, fuseId, chainId, owner, allocationUnits: 12 };
  const fusion = authorize(f.journal, 'Fuse', first.orderId, { ...terms, beneficiary: first.beneficiary }, view);
  const eligibleHeight = 3_611;
  view = pricedAnchor(eligibleHeight, 1_500, fuseId, 6);
  f.reopen();
  assert.deepEqual(start(first.orderId, 'fixture-replacement-fuse'), {
    orderId: first.orderId, fuseId, executionAuthorized: false, status: 'unresolved',
  });
  assert.equal(f.journal.observeDelivery({
    ...terms, receiver, beneficiary: first.beneficiary, eligibleHeight, ...fusion,
  }).job, 'delivered');
  assert.throws(() => f.journal.quote(identities('ceiling-c')), /fusion price ceiling exceeded/);
  assert.equal(start(second.orderId, 'fixture-too-expensive-fuse').executionAuthorized, false);
  assert.equal(f.journal.readOrder(second.orderId).job, 'ready');
  assert.equal(f.journal.readFusePreparation(second.orderId), null);
  const cancelId = 'fixture-original-cancel';
  assert.equal(f.journal.beginCancellation({ ...terms, receiver, cancelId, height: view.height }, {
    accountFrontier: view, plasmaPrice: view.nextFusionPrice, requiresPreparedPayload: true, sourceObservation: view,
  }).executionAuthorized, true);
  const { plasmaContract, qsrToken } = fixtureCancelFuseProfile;
  const cancellation = authorize(f.journal, 'Cancel', first.orderId, {
    ...terms, cancelId, eligibleHeight, plasmaContract, qsrToken,
  }, view);
  const cancelHeight = eligibleHeight + 1;
  view = pricedAnchor(cancelHeight, 1_500, cancelId, 7);
  const receiveId = 'fixture-original-return-receive';
  const returned = { ...terms, receiver, cancelId, returnId: 'fixture-original-return', receiveId, cancelHeight };
  assert.equal(f.journal.beginReturnReceive(returned, { ...view, ...cancellation }, view, { plasmaPrice: view.nextFusionPrice }).executionAuthorized, true);
  const receive = authorize(f.journal, 'Receive', first.orderId, { ...returned, eligibleHeight, plasmaContract, qsrToken }, view);
  // The account is free as soon as the return is seen, and the lot once it is 30 momentums deep.
  for (const [depth, committedUnits] of [[0, 24], [30, 12]]) {
    view = pricedAnchor(cancelHeight + 1 + depth, 1_500, receiveId, 8);
    f.journal.observeReclaim({
      ...returned, ...cancellation, receivePayloadSha256: receive.payloadSha256, receiveAccountFrontier: receive.accountFrontier,
      kind: 'spendable-return', receiveHeight: cancelHeight + 1,
    }, view);
    const report = readReconciliation(f.path);
    assert.deepEqual([report.providerAccount.status, report.inventory.committedUnits], ['idle', committedUnits]);
    assert.equal(report.schemaVersion, 33);
  }
});

test('a Fuse without signing authority times out into a refundable liability and frees the provider account', (t) => {
  let now = 10_000;
  let view = pricedAnchor(10, 1_100, 'fixture-frontier', 5);
  const f = database(t, 'unsigned', { ...providerPolicy, maxFusionPrice: 1_100 }, {
    clock: () => now,
    readFixtureAnchor: () => view, readFixtureAccountFrontier: () => view, readFixtureProviderPlasma: () => view,
  });
  const moved = f.journal.quote(identities('unsigned-frontier'));
  const priced = f.journal.quote(identities('unsigned-price'));
  const start = (orderId, id) => f.journal.beginFulfillment(orderId, id, { accountFrontier: view, plasmaPrice: view.nextFusionPrice, requiresPreparedPayload: true });
  settle(f.journal, moved);
  assert.equal(start(moved.orderId, 'fixture-unsigned-fuse-a').executionAuthorized, true);
  view = pricedAnchor(11, 1_100, 'fixture-intervening-block', 6);
  assert.equal(f.journal.checkFuseSigningFrontier(moved.orderId, 'fixture-unsigned-fuse-a', view), false);
  assert.equal(f.journal.readFusePreparation(moved.orderId).publicationState, 'conflicted');
  now = 60_000;
  assert.equal(settle(f.journal, priced).deliveryDeadlineAt, 180_000);
  now = 129_999;
  assert.throws(() => f.journal.recordDeliveryTimeout(moved.orderId), /deadline/);
  assert.equal(start(priced.orderId, 'fixture-unsigned-fuse-b').status, 'account-held');

  now = 130_000;
  const expired = f.journal.recordDeliveryTimeout(moved.orderId);
  assert.deepEqual([expired.job, expired.inventory, expired.liability], [null, 'released', 'delivery-timeout']);
  f.reopen();
  assert.deepEqual(f.journal.recordDeliveryTimeout(moved.orderId), expired);
  assert.equal(f.journal.readFusePreparation(moved.orderId), null);
  assert.equal(f.journal.checkFuseSigningFrontier(moved.orderId, 'fixture-unsigned-fuse-a', view), false);
  assert.throws(() => start(moved.orderId, 'fixture-unsigned-fuse-c'), /no fulfillment job/);

  assert.equal(start(priced.orderId, 'fixture-unsigned-fuse-b').executionAuthorized, true);
  view = pricedAnchor(12, 1_500, 'fixture-intervening-block', 6);
  assert.equal(f.journal.checkFuseSigningFrontier(priced.orderId, 'fixture-unsigned-fuse-b', view), false);
  view = pricedAnchor(13, 1_100, 'fixture-intervening-block', 6);
  now = 180_000;
  assert.equal(f.journal.checkFuseSigningFrontier(priced.orderId, 'fixture-unsigned-fuse-b', view), false);
  assert.equal(f.journal.readFusePreparation(priced.orderId).providerPlasma, null);
  assert.equal(f.journal.recordDeliveryTimeout(priced.orderId).liability, 'delivery-timeout');

  const report = readReconciliation(f.path);
  assert.deepEqual(report.paymentLiabilities, { count: 2, amountMsat: '1000000' });
  assert.deepEqual(report.providerAccount, { status: 'idle' });
  assert.equal(report.inventory.committedUnits, 0);
  assert.equal(f.journal.beginCompensation({
    orderId: moved.orderId, paymentId: moved.paymentId, amountMsat: moved.amountMsat, network, provider: receiver,
    reason: 'delivery-timeout', approvalId: 'fixture-unsigned-approval', payoutId: 'fixture-unsigned-payout',
    destination: 'fixture-unsigned-destination',
  }).executionAuthorized, true);
});

test('recorded signing authority keeps the lot and account held until the original bytes are delivered', (t) => {
  let now = 10_000;
  let view = pricedAnchor(10, 1_100, 'fixture-frontier', 5);
  const f = database(t, 'authority', providerPolicy, {
    clock: () => now,
    readFixtureAnchor: () => view, readFixtureAccountFrontier: () => view, readFixtureProviderPlasma: () => view,
  });
  const order = f.journal.quote(identities('authority'));
  const { orderId, beneficiary } = order;
  now = settle(f.journal, order).deliveryDeadlineAt - 1;
  const fuseId = 'fixture-authority-fuse';
  assert.equal(f.journal.beginFulfillment(orderId, fuseId, { accountFrontier: view, plasmaPrice: view.nextFusionPrice, requiresPreparedPayload: true }).executionAuthorized, true);
  assert.equal(f.journal.checkFuseSigningFrontier(orderId, fuseId, view), true);
  now += 3_600_000;
  f.reopen();
  assert.equal(f.journal.readFusePreparation(orderId).payload, null);
  const claimed = f.journal.recordDeliveryTimeout(orderId);
  assert.deepEqual([claimed.job, claimed.inventory, claimed.liability], ['unresolved', 'committed', 'delivery-timeout']);
  assert.throws(() => f.journal.quote(identities('authority-next')), /provider account held/);
  const terms = { orderId, fuseId, chainId, owner, allocationUnits: 12, beneficiary };
  publish(f.journal, 'Fuse', orderId, terms, view);
  f.reopen();
  const publication = publish(f.journal, 'Fuse', orderId, terms, view);
  assert.deepEqual(readReconciliation(f.path).providerAccount, { status: 'held' });

  view = pricedAnchor(11, 1_100, fuseId, 6);
  const delivered = f.journal.observeDelivery({ ...terms, receiver, eligibleHeight: 3_611, ...publication });
  assert.deepEqual([delivered.job, delivered.inventory, delivered.liability], ['delivered', 'committed', 'delivery-timeout']);
  const report = readReconciliation(f.path);
  assert.deepEqual(report.providerAccount, { status: 'idle' });
  assert.deepEqual(report.paymentLiabilities, { count: 1, amountMsat: '500000' });
  assert.equal(f.journal.quote(identities('authority-next')).inventory, 'reserved');
});

test('a journal that does not record signing authority keeps the Fuse held past the deadline and after a conflict', (t) => {
  let now = 10_000;
  const view = pricedAnchor(10, 1_100, 'fixture-frontier', 5);
  const f = database(t, 'frontier-only', { ...policy, requireFuseFrontier: true }, { clock: () => now, readFixtureAnchor: () => view });
  const order = f.journal.quote(identities('frontier-only'));
  now = settle(f.journal, order).deliveryDeadlineAt - 1;
  f.journal.beginFulfillment(order.orderId, 'fixture-frontier-only-fuse', { accountFrontier: view, plasmaPrice: view.nextFusionPrice, requiresPreparedPayload: true });
  assert.equal(f.journal.checkFuseSigningFrontier(order.orderId, 'fixture-frontier-only-fuse', view), true);
  now += 1;
  const { payload: stored, accountFrontier } = f.journal.readFusePreparation(order.orderId);
  assert.equal(stored, null);
  assert.equal(f.journal.checkFuseSigningFrontier(order.orderId, 'fixture-frontier-only-fuse', view), false);
  assert.equal(f.journal.recordDeliveryTimeout(order.orderId).job, 'unresolved');
  // The claim stands even if the clock steps back.
  now -= 1;
  assert.equal(f.journal.checkFuseSigningFrontier(order.orderId, 'fixture-frontier-only-fuse', view), false);
  now += 1;

  const payload = Buffer.from('signed before the frontier moved');
  const envelope = {
    orderId: order.orderId, fuseId: 'fixture-frontier-only-fuse', chainId, owner, allocationUnits: 12,
    beneficiary: order.beneficiary, accountFrontier, payload, payloadSha256: createHash('sha256').update(payload).digest('hex'),
  };
  for (const frontier of [pricedAnchor(11, 1_100, 'fixture-intervening-block', 6), view]) {
    assert.equal(f.journal.authorizeFusePublication(order.orderId, envelope, frontier).publicationAuthorized, false);
    assert.equal(f.journal.readFusePreparation(order.orderId).publicationState, 'conflicted');
  }
  assert.equal(f.journal.snapshot().committedUnits, 12);
});

test('price ceiling fails closed when task pricing is missing and rechecks its current anchor', (t) => {
  let price = 1_000;
  const view = pricedAnchor(10, price, 'fixture-frontier', 5);
  const f = database(t, 'task-price', { ...policy, maxFusionPrice: 1_000 }, {
    readFixtureAnchor: () => view,
    readFixtureTaskPrice: ({ taskId, beneficiary }) => ({
      ...view, taskId, beneficiary, basePlasma: 21_000, nextFusionPrice: price, fusedUnits: 0,
      availablePlasma: 0, requiredFusedPlasma: 21 * price,
    }),
  });
  assert.throws(() => f.journal.quote(identities('missing-price')), /ceiling or is unavailable/);
  const order = f.journal.quote({ ...identities('task-price'), taskId: 'fixture-priced-task' });
  settle(f.journal, order);
  price = 1_001;
  assert.equal(f.journal.beginFulfillment(order.orderId, 'fixture-price-held').status, 'fusion-price-held');
  assert.equal(f.journal.readOrder(order.orderId).inventory, 'committed');
  price = 1_000;
  assert.equal(f.journal.beginFulfillment(order.orderId, 'fixture-price-allowed').executionAuthorized, true);
});

test('a task price rounds up, and a lot counts only from the fusion minimum up to the effective cap', () => {
  const price = (fields) => normalizeFixtureTaskPrice({
    ...pricedAnchor(10, 1_001, 'fixture-frontier', 5), taskId: 'fixture-task', beneficiary: 'fixture-buyer',
    basePlasma: 21_001, fusedUnits: 0, availablePlasma: 0, requiredFusedPlasma: 21_023, ...fields,
  });
  assert.equal(price({}).requiredFusedPlasma, 21_023);
  assert.equal(price({ requiredFusedPlasma: 21_022 }), null);
  const small = price({ basePlasma: 1, requiredFusedPlasma: 2 });
  assert.deepEqual([9, 10].map((units) => taskPriceFitsLot(small, units)), [false, true]);
  const nearCap = price({ fusedUnits: 100_000_000 - 1, availablePlasma: 18_923 });
  assert.equal(taskPriceFitsLot(nearCap, 12), true);
  assert.equal(taskPriceFitsLot({ ...nearCap, availablePlasma: 18_922 }, 12), false);
});

test('settled LND replay reports the shortfall, keeps its lot committed and frees the account', (t) => {
  let now = 10_000;
  let view = pricedAnchor(100, 1_100, 'fixture-frontier', 5);
  const f = database(t, 'shortfall', { ...providerPolicy, compensateDeliveryShortfall: true }, {
    clock: () => now,
    readFixtureAnchor: () => view, readFixtureAccountFrontier: () => view, readFixtureProviderPlasma: () => view,
  });
  const hash = '5a'.repeat(32);
  const minEligibleHeight = 3_700;
  const { orderId, beneficiary, allocationUnits, paymentId, amountMsat } = f.journal.quote({
    ...identities('shortfall'), paymentId: lndFixturePaymentId(hash), minEligibleHeight,
  });
  // The Fuse falls short, because a rollback takes the chain back below the height of the quote.
  view = pricedAnchor(80, 1_100, 'fixture-frontier', 5);
  let lookups = 0;
  function observe() {
    return createLndFixtureObserver({
      journal: f.journal,
      readFixtureLookup({ path }) {
        lookups += 1;
        assert.equal(path, `/v1/invoice/${hash}`);
        return {
          network, issuer: receiver, invoice: {
            r_hash: Buffer.from(hash, 'hex').toString('base64'), value_msat: String(amountMsat),
            amt_paid_msat: String(amountMsat), state: 'SETTLED', settle_date: '10',
            htlcs: [{ state: 'SETTLED', amt_msat: String(amountMsat), resolve_time: '10' }],
          },
        };
      },
    }).observeOrder(orderId);
  }
  assert.deepEqual(observe(), { status: 'job-recorded', orderId, job: 'ready' });

  const fuseId = 'fixture-shortfall-fuse';
  const work = f.journal.beginFulfillment(orderId, fuseId, { requiresPreparedPayload: true, accountFrontier: view, plasmaPrice: view.nextFusionPrice });
  assert.equal(work.executionAuthorized, true);
  const terms = { chainId, owner, orderId, fuseId, allocationUnits, beneficiary, minEligibleHeight };
  const publication = authorize(f.journal, 'Fuse', orderId, terms, view);
  const shortfallHeight = 3_681;
  view = pricedAnchor(81, 1_100, fuseId, 6);
  const shortfall = f.journal.observeDelivery({ ...terms, receiver, eligibleHeight: shortfallHeight, ...publication });
  assert.equal(shortfall.job, 'unresolved');
  assert.equal(shortfall.liability, 'delivery-shortfall');
  assert.equal(shortfall.inventory, 'committed');

  f.reopen();
  const expected = { status: 'liability-recorded', orderId, reason: 'delivery-shortfall' };
  assert.deepEqual(observe(), expected);
  assert.deepEqual(f.journal.beginFulfillment(orderId, 'fixture-replacement-fuse'), {
    orderId, fuseId, executionAuthorized: false, status: 'unresolved',
  });
  const reclaimTerms = { observedHeight: shortfallHeight, earliestHeight: minEligibleHeight };
  assert.deepEqual(f.journal.readReclaimTerms(orderId), reclaimTerms);
  assert.equal(readReconciliation(f.path).providerAccount.status, 'idle');
  const approval = {
    orderId, paymentId, amountMsat, network, provider: receiver, reason: 'delivery-shortfall',
    fuseId, shortfallHeight, minEligibleHeight, approvalId: 'fixture-shortfall-approval',
    payoutId: 'fixture-shortfall-payout', destination: 'fixture-shortfall-destination',
  };
  for (const fields of [{ shortfallHeight: shortfallHeight + 1 }, { minEligibleHeight: minEligibleHeight + 1 }]) {
    assert.throws(() => f.journal.beginCompensation({ ...approval, ...fields }), /does not match/);
  }
  assert.equal(f.journal.beginCompensation(approval).executionAuthorized, true);
  f.journal.observeCompensation(orderId, { ...approval, state: 'confirmed', receiptId: 'fixture-shortfall-receipt' });
  f.reopen();
  assert.deepEqual(observe(), expected);
  assert.equal(lookups, 1);
  assert.equal(f.journal.snapshot().settlements, 1);
  assert.equal(f.journal.snapshot().committedUnits, allocationUnits);
  assert.equal(f.journal.beginCompensation(approval).executionAuthorized, false);
  assert.deepEqual(f.journal.readReclaimTerms(orderId), reclaimTerms);
  const report = readReconciliation(f.path, { orderId });
  assert.equal(report.order.stage, 'shortfall-stock-held');
  assert.deepEqual(report.compensationPaid, { count: 1, amountMsat: String(amountMsat) });
  assert.equal(report.providerAccount.status, 'idle');

  // The next paid order proceeds, but not with the Plasma that an eligible lot needs for its own recovery.
  const next = f.journal.quote(identities('after-shortfall'));
  settle(f.journal, next);
  const guarded = () => ({ requiresPreparedPayload: true, accountFrontier: view, plasmaPrice: view.nextFusionPrice });
  const start = (height) => {
    view = { ...pricedAnchor(height, 1_100, fuseId, 6), availablePlasma: 57_750 };
    return f.journal.beginFulfillment(next.orderId, 'fixture-next-fuse', guarded()).status;
  };
  assert.equal(start(minEligibleHeight), 'plasma-unavailable');
  assert.equal(start(minEligibleHeight - 1), 'unresolved');
  assert.equal(readReconciliation(f.path).providerAccount.status, 'held');
  view = pricedAnchor(minEligibleHeight, 1_100, fuseId, 6);
  assert.equal(f.journal.beginCancellation({ ...terms, receiver, cancelId: 'fixture-shortfall-cancel', height: view.height },
    { ...guarded(), sourceObservation: view }).accountHeld, true);
  now = f.journal.readOrder(orderId).deliveryDeadlineAt;
  assert.throws(() => f.journal.recordDeliveryTimeout(orderId), /existing claim/);
});

function buyerView(anchor, task, beneficiary, receiveId, height) {
  const confirm = (momentumHeight) => ({
    momentumHeight, momentumHash: `fixture-anchor-${momentumHeight}`, numConfirmations: anchor.height - momentumHeight + 1,
  });
  const send = {
    hash: task.incomingId, toAddress: beneficiary, tokenStandard: 'fixture-znn', amount: '100000000',
    blockType: 2, confirmationDetail: confirm(task.startHeight),
  };
  return {
    anchor, creditedZnnAtoms: send.amount, fusedPlasma: 23_142, workDifficulty: 0,
    send: { ...anchor, block: send },
    receive: { ...anchor, block: {
      hash: receiveId, blockType: 3, address: beneficiary, fromBlockHash: send.hash,
      pairedAccountBlock: send, confirmationDetail: confirm(height),
    } },
  };
}

test('buyer coverage, receive deadlines, reuse rejection and agreements reconcile after reopen', (t) => {
  let view = pricedAnchor(16, 1_100, 'fixture-frontier', 5);
  let availablePlasma = 0;
  const readFixtureAnchor = () => view;
  const observerIds = ['fixture-observer-a', 'fixture-observer-b'];
  const paired = (read) => observerIds.map((id) => ({ id, read: (event) => read(event) }));
  const taskPriceReaders = paired(({ beneficiary, taskId }) => ({
    ...view, taskId, beneficiary, basePlasma: 21_000, requiredFusedPlasma: 23_100,
    fusedUnits: availablePlasma === 0 ? 0 : 12, availablePlasma,
  }));
  const f = database(t, 'buyer', { ...policy, requireTaskPlasma: true, observationReaders: observerIds }, {
    readFixtureAnchor, taskPriceReaders,
  });
  const agreement = (operation, read) => createSyntheticAgreementReader({
    operation, readFixtureAnchor, readers: paired(read),
  });
  const buy = (name) => {
    const task = { incomingId: `fixture-incoming-${name}`, startHeight: 16, deadlineHeight: 20 };
    const order = f.journal.quote({ ...identities(name), buyerReceiveTask: task, taskId: task.incomingId });
    settle(f.journal, order);
    assert.equal(f.journal.checkTaskPlasma(order.orderId).status, 'stock-unavailable');
    const fuseId = `fixture-fuse-${name}`;
    assert.equal(f.journal.beginFulfillment(order.orderId, fuseId).executionAuthorized, true);
    assert.deepEqual(readReconciliation(f.path).providerAccount, { status: 'held' });
    const eligibleHeight = 3_620;
    const source = agreement('Fuse', () => ({
      ...view, contract: { method: 'Fuse', state: 'applied', fuseId },
      entry: { id: fuseId, owner, beneficiary: order.beneficiary, allocationUnits: 12, eligibleHeight },
    }))(fuseId);
    assert.ok(source);
    assert.equal(f.journal.observeDelivery({ ...order, fuseId, receiver, eligibleHeight }, source).job, 'delivered');
    return order;
  };
  const first = buy('buyer-a');
  const second = buy('buyer-b');
  view = pricedAnchor(22, 1_100, 'fixture-frontier', 5);
  assert.equal(f.journal.checkTaskPlasma(first.orderId).status, 'plasma-shortfall');
  availablePlasma = 25_200;
  assert.equal(f.journal.checkTaskPlasma(first.orderId).status, 'covered');
  const observe = (order, receiveId, height) => f.journal.observeBuyerReceive(order.orderId,
    agreement('BuyerReceive', () => buyerView(view, order.buyerReceiveTask, order.beneficiary, receiveId, height))(
      order.buyerReceiveTask.incomingId));
  // A receipt waits until a rollback can no longer change it.
  view = pricedAnchor(49, 1_100, 'fixture-frontier', 5);
  assert.equal(observe(first, 'fixture-receive-on-time', 20), null);
  view = pricedAnchor(51, 1_100, 'fixture-frontier', 5);
  const onTime = observe(first, 'fixture-receive-on-time', 20);
  assert.equal(onTime.status, 'confirmed-on-time');
  assert.equal(observe(second, onTime.receiveId, 21), null);
  const late = observe(second, 'fixture-receive-late', 21);
  assert.equal(late.status, 'confirmed-late');
  f.reopen();
  const report = readReconciliation(f.path, { orderIds: [first.orderId, second.orderId] });
  assert.deepEqual(report.providerAccount, { status: 'idle' });
  assert.deepEqual(report.orders.map((order) => order.buyerReceiveReceipt), [onTime, late]);
  for (const order of report.orders) {
    assert.deepEqual(order.observationAgreements.map(({ step, observerIds }) => ({ step, observerIds })), [
      { step: 'fuse-observed', observerIds },
    ]);
  }
});

test('v13 provider database upgrades to v33 and retains its original guarded settlement', (t) => {
  let view = pricedAnchor(10, 1_100, 'fixture-frontier', 5);
  const f = database(t, 'upgrade', providerPolicy, {
    readFixtureAnchor: () => view, readFixtureAccountFrontier: () => view, readFixtureProviderPlasma: () => view,
  });
  const order = f.journal.quote(identities('prior-provider'));
  settle(f.journal, order);
  f.journal.close();
  const legacy = new DatabaseSync(f.path);
  try {
    assert.equal(legacy.prepare('PRAGMA journal_mode = TRUNCATE').get().journal_mode, 'truncate');
    legacy.exec(`
      ALTER TABLE orders DROP COLUMN task_deadline_at;
      ALTER TABLE settlements DROP COLUMN paid_msat;
      ALTER TABLE settlements DROP COLUMN observed_at;
      DROP TABLE superseded_operations;
      DROP TABLE settlement_approvals;
      DROP TABLE canceled_invoices;
      DROP TABLE failed_payouts;
      DROP TABLE partial_payouts;
      DROP TABLE payout_decisions;
      DROP TABLE later_payments;
      DROP TABLE refund_invoices;
      DROP TABLE final_fuses;
      ALTER TABLE fuse_frontiers DROP COLUMN planned_price;
      ALTER TABLE cancel_frontiers DROP COLUMN planned_price;
      ALTER TABLE receive_frontiers DROP COLUMN planned_price;
      PRAGMA user_version = 13;
    `);
  } finally {
    legacy.close();
  }
  assert.equal(readReconciliation(f.path).schemaVersion, 13);
  f.reopen();
  assert.equal(readReconciliation(f.path).schemaVersion, 33);
  view = pricedAnchor(11, 1_100, 'fixture-frontier', 5);
  const work = f.journal.beginFulfillment(order.orderId, 'fixture-prior-fuse', { accountFrontier: view, plasmaPrice: view.nextFusionPrice, requiresPreparedPayload: true });
  assert.equal(work.executionAuthorized, true);
  assert.equal(f.journal.checkFuseSigningFrontier(order.orderId, 'fixture-prior-fuse', view), true);
  assert.deepEqual(f.journal.readFusePreparation(order.orderId).providerPlasma, { price: 1_100, amount: 57_750 });
});
