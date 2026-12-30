import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createJournal, PayoutConflictError, readReconciliation, reopenJournal } from '../qsr-checkout-journal/journal.mjs';
import { fixtureProfile } from '../qsr-checkout-journal/fixture-profiles.mjs';
import { PayoutDecidedError } from '../qsr-checkout-journal/refund-rules.mjs';
import { createLndFixtureObserver, lndFixturePaymentId } from './lnd-lookup.mjs';

const scratch = process.env.SPV_TASK_SCRATCH;
assert.ok(scratch, 'The checkout cases require registered scratch files');
const policy = {
  inventoryUnits: 20, allocationUnits: 10, priceMsat: 5_000, quoteLifetimeMs: 2_000,
  maxUnpaidQuotes: 2, maxReservedUnits: 20,
};
const { network, receiver } = fixtureProfile;
const hash = (id) => createHash('sha256').update(id).digest('hex');
const settle = (order, amountMsat = order.amountMsat, settledAt = order.createdAt) => ({
  paymentId: order.paymentId, network, receiver, amountMsat, settledAt,
});

function checkout(t, label, terms = policy) {
  const path = join(scratch, `lnd-core-${label}.sqlite`);
  let now = 11_500;
  const options = { policy: terms, clock: () => now };
  let current = createJournal(path, options);
  t.after(() => current.close());
  return {
    path,
    get journal() { return current; },
    reopen() {
      current.close();
      current = reopenJournal(path, options);
    },
    time(value) { now = value; },
    quote(name = label, fields = {}) {
      const orderId = `fixture-order-${name}`;
      return current.quote({
        orderId, paymentId: lndFixturePaymentId(hash(orderId)), beneficiary: 'fixture-service-beneficiary', ...fields,
      });
    },
  };
}

function observe(journal, order, fields = {}, options = {}) {
  const paymentHash = hash(order.orderId);
  return createLndFixtureObserver({
    journal,
    readFixtureLookup() {
      const invoice = {
        r_hash: Buffer.from(paymentHash, 'hex').toString('base64'),
        value_msat: String(order.amountMsat), amt_paid_msat: String(order.amountMsat),
        state: 'SETTLED', settle_date: '11', ...fields,
      };
      const htlcs = [{ state: 'SETTLED', amt_msat: invoice.amt_paid_msat, resolve_time: invoice.settle_date }];
      return { network, issuer: receiver, invoice: { htlcs, ...invoice } };
    },
  }).observeOrder(order.orderId, options);
}

function approval(order, reason, amountMsat = order.amountMsat) {
  return {
    orderId: order.orderId, paymentId: order.paymentId, network, provider: receiver, amountMsat, reason,
    approvalId: order.orderId + '-approval', destination: 'fixture-payout-destination', payoutId: order.orderId + '-payout',
  };
}

function receipt(intent, receiptId = intent.orderId + '-receipt') {
  return { ...intent, state: 'confirmed', receiptId };
}

test('strict invoice identity and underpayment leave the reservation untouched', (t) => {
  const f = checkout(t, 'invoice');
  const order = f.quote();
  for (const fields of [{ r_hash: 'incorrect' }, { value_msat: '4999' }, { amt_paid_msat: '4999' },
    { is_amp: true }, { is_keysend: true }]) {
    assert.deepEqual(observe(f.journal, order, fields), { status: 'invalid-observation', orderId: order.orderId });
  }
  for (const fields of [{ network: 'fixture-other-network' }, { receiver: 'fixture-other-provider' }]) {
    assert.throws(() => f.journal.acceptSettlement({ ...settle(order), ...fields }), /outside the fixture domain/);
  }
  assert.equal(f.journal.snapshot().settlements, 0);
  assert.equal(f.journal.snapshot().reservedUnits, 10);
});

test('a payment above twice the price records the whole amount, no job, and durable compensation', (t) => {
  const f = checkout(t, 'overpaid');
  const order = f.quote();
  const outcome = { status: 'liability-recorded', orderId: order.orderId, reason: 'overpaid' };
  assert.deepEqual(observe(f.journal, order, { amt_paid_msat: '10001' }), outcome);
  f.reopen();
  assert.deepEqual(observe(f.journal, order), outcome);
  assert.equal(f.journal.acceptSettlement(settle(order, 10_001)).paidMsat, 10_001);
  assert.throws(() => f.journal.acceptSettlement(settle(order)), /settlement conflicts/);
  assert.throws(() => f.journal.beginFulfillment(order.orderId, 'fixture-unauthorized-operation'), /no fulfillment job/);
  assert.equal(f.journal.snapshot().settlements, 1);
  assert.equal(f.journal.snapshot().jobs, 0);
  assert.equal(f.journal.snapshot().availableUnits, 20);
  assert.deepEqual(readReconciliation(f.path).paymentLiabilities, { count: 1, amountMsat: '10001' });
  assert.throws(() => f.journal.beginCompensation(approval(order, 'overpaid')), /does not match/);
  const intent = approval(order, 'overpaid', 10_001);
  assert.equal(f.journal.beginCompensation(intent).executionAuthorized, true);
  assert.equal(f.journal.observeCompensation(order.orderId, { ...receipt(intent), amountMsat: 5_000 }).payoutReceiptId, null);
  const confirmed = f.journal.observeCompensation(order.orderId, receipt(intent));
  f.reopen();
  assert.deepEqual(f.journal.beginCompensation(intent), { ...confirmed, executionAuthorized: false });
  assert.deepEqual(f.journal.observeCompensation(order.orderId, receipt(intent)), confirmed);
  assert.deepEqual(readReconciliation(f.path).compensationPaid, { count: 1, amountMsat: '10001' });
  assert.deepEqual(readReconciliation(f.path).paymentLiabilities, { count: 0, amountMsat: '0' });
});

test('an on-time payment of up to twice the price is delivered and owes back only the excess', (t) => {
  const f = checkout(t, 'excess');
  const buy = (name, paidMsat) => {
    const order = f.quote(name);
    const { orderId, beneficiary } = order;
    assert.deepEqual(observe(f.journal, order, { amt_paid_msat: String(paidMsat) }), { status: 'job-recorded', orderId, job: 'ready' });
    const fuseId = `fixture-fuse-${name}`;
    f.journal.beginFulfillment(orderId, fuseId);
    return { order, fuseId, delivery: { orderId, fuseId, receiver, beneficiary, allocationUnits: 10, eligibleHeight: 3_600 } };
  };
  const served = buy('excess-served', 10_000);
  const missed = buy('excess-missed', 5_001);
  assert.equal(f.journal.snapshot().liabilities, 0);
  const delivered = f.journal.observeDelivery(served.delivery);
  assert.deepEqual([delivered.job, delivered.inventory, delivered.liability], ['delivered', 'committed', 'overpaid']);
  f.reopen();
  assert.equal(observe(f.journal, served.order).reason, 'overpaid');
  assert.deepEqual(readReconciliation(f.path).paymentLiabilities, { count: 1, amountMsat: '5000' });

  const { fuseId } = served;
  assert.throws(() => f.journal.beginCompensation({ ...approval(served.order, 'overpaid', 10_000), fuseId }), /does not match/);
  const intent = approval(served.order, 'overpaid', 5_000);
  assert.equal(f.journal.beginCompensation({ ...intent, fuseId }).executionAuthorized, true);
  assert.equal(f.journal.observeCompensation(served.order.orderId, { ...receipt(intent), amountMsat: 10_000 }).payoutReceiptId, null);
  f.journal.observeCompensation(served.order.orderId, receipt(intent));

  f.time(f.journal.readOrder(missed.order.orderId).deliveryDeadlineAt);
  assert.equal(f.journal.observeDelivery(missed.delivery).liability, 'delivery-timeout');
  const report = readReconciliation(f.path);
  assert.deepEqual(report.paymentLiabilities, { count: 1, amountMsat: '5001' });
  assert.deepEqual(report.compensationPaid, { count: 1, amountMsat: '5000' });
});

test('payment closes while the task deadline still leaves time for delivery', (t) => {
  const terms = { ...policy, quoteLifetimeMs: 60_000, minDeliveryMs: 30_000 };
  assert.throws(() => createJournal('unused', { policy: { ...terms, minDeliveryMs: 120_001 }, clock: () => 0 }), /delivery window/);
  const f = checkout(t, 'window', terms);
  assert.throws(() => f.quote('window-short', { taskDeadlineAt: 41_500 }), /leaves no time for delivery/);
  assert.equal(f.quote('window-last', { taskDeadlineAt: 41_501 }).expiresAt, 11_501);
  f.reopen();
  const order = f.quote('window', { taskDeadlineAt: 60_000 });
  assert.equal(order.expiresAt, 30_000);
  f.time(30_000);
  assert.equal(observe(f.journal, order).reason, 'quote-expired');
});

test('late observation records one claim per payment and counts unswept stock', (t) => {
  const f = checkout(t, 'late');
  const exact = f.quote('late-exact');
  const excess = f.quote('late-excess');
  f.time(exact.expiresAt);
  assert.equal(f.journal.snapshot().reservedUnits, 20);
  assert.equal(readReconciliation(f.path).inventory.reservedUnits, 20);
  assert.equal(f.journal.expireQuote(exact.orderId).inventory, 'released');
  assert.equal(observe(f.journal, exact).reason, 'quote-expired');
  assert.equal(observe(f.journal, excess, { amt_paid_msat: '5100' }).reason, 'overpaid');
  assert.deepEqual(readReconciliation(f.path).paymentLiabilities, { count: 2, amountMsat: '10100' });
  assert.equal(f.journal.snapshot().jobs, 0);
  for (const reason of ['overpaid', 'delivery-timeout', 'delivery-shortfall']) {
    assert.throws(() => f.journal.beginCompensation(approval(exact, reason)), /does not match/);
  }
  assert.throws(() => f.journal.beginCompensation(approval(excess, undefined, 5_100)), /does not match/);
  assert.equal(f.journal.beginCompensation(approval(exact, undefined)).executionAuthorized, true);
});

test('delivery timeout uses the earlier task deadline and commits exactly once', (t) => {
  const f = checkout(t, 'timeout');
  const order = f.quote('timeout', { taskDeadlineAt: 80_000 });
  const paid = f.journal.acceptSettlement(settle(order));
  assert.equal(paid.deliveryDeadlineAt, 80_000);
  f.time(79_999);
  assert.throws(() => f.journal.recordDeliveryTimeout(order.orderId), /deadline/);
  assert.equal(f.journal.snapshot().committedUnits, 10);
  f.time(80_000);
  assert.equal(f.journal.beginFulfillment(order.orderId, 'fixture-never-authorized').status, 'delivery-timeout');
  const expired = f.journal.recordDeliveryTimeout(order.orderId);
  assert.equal(expired.inventory, 'released');
  assert.equal(expired.job, null);
  f.reopen();
  assert.deepEqual(f.journal.recordDeliveryTimeout(order.orderId), expired);
  assert.equal(observe(f.journal, order).reason, 'delivery-timeout');
  assert.equal(f.journal.snapshot().availableUnits, 20);
  assert.deepEqual(readReconciliation(f.path).paymentLiabilities, { count: 1, amountMsat: '5000' });
  const intent = approval(order, 'delivery-timeout');
  assert.throws(() => f.journal.beginCompensation({ ...intent, fuseId: 'fixture-never-authorized' }), /does not match/);
  assert.equal(f.journal.beginCompensation(intent).executionAuthorized, true);
  f.journal.observeCompensation(order.orderId, receipt(intent));
  assert.deepEqual(readReconciliation(f.path).compensationPaid, { count: 1, amountMsat: '5000' });
});

test('a missed deadline records the claim and keeps a possibly published Fuse with its lot', (t) => {
  const f = checkout(t, 'unresolved');
  const order = f.quote();
  const { orderId, beneficiary } = order;
  f.time(12_000);
  assert.equal(f.journal.acceptSettlement(settle(order)).deliveryDeadlineAt, 132_000);
  f.time(131_999);
  const fuseId = 'fixture-original-service-operation';
  assert.equal(f.journal.beginFulfillment(orderId, fuseId).executionAuthorized, true);
  assert.throws(() => f.journal.recordDeliveryTimeout(orderId), /deadline/);
  f.reopen();
  f.time(132_000);
  const claimed = f.journal.recordDeliveryTimeout(orderId);
  assert.deepEqual([claimed.job, claimed.fuseId, claimed.inventory, claimed.liability],
    ['unresolved', fuseId, 'committed', 'delivery-timeout']);
  assert.deepEqual(f.journal.recordDeliveryTimeout(orderId), claimed);
  assert.equal(observe(f.journal, order).reason, 'delivery-timeout');
  assert.deepEqual(f.journal.beginFulfillment(orderId, 'fixture-replacement-operation'), {
    orderId, fuseId, executionAuthorized: false, status: 'unresolved',
  });

  const intent = approval(order, 'delivery-timeout');
  const pending = () => readReconciliation(f.path, { includePending: true }).pending;
  assert.throws(() => f.journal.beginCompensation(intent), /does not match/);
  assert.equal(f.journal.beginCompensation({ ...intent, fuseId }).executionAuthorized, true);
  assert.deepEqual(pending(), [{ orderId, stage: 'compensation-unresolved', lotStage: 'fuse-unresolved' }]);
  f.journal.observeCompensation(orderId, receipt(intent));
  assert.deepEqual(pending(), [{ orderId, stage: 'fuse-unresolved' }]);
  assert.equal(f.journal.snapshot().committedUnits, 10);

  const delivered = f.journal.observeDelivery({
    orderId, fuseId, receiver, beneficiary, allocationUnits: 10, eligibleHeight: 3_600,
  });
  assert.deepEqual([delivered.job, delivered.inventory, delivered.liability], ['delivered', 'committed', 'delivery-timeout']);
  f.reopen();
  assert.equal(observe(f.journal, order).reason, 'delivery-timeout');
  assert.equal(f.journal.beginCompensation({ ...intent, fuseId }).executionAuthorized, false);
  const report = readReconciliation(f.path);
  assert.deepEqual(pending(), [{ orderId, stage: 'delivered', reclaimHeight: 3_600, finalHeight: 30 }]);
  assert.equal(report.stages.delivered, 1);
  assert.deepEqual(report.compensationPaid, { count: 1, amountMsat: '5000' });
  assert.deepEqual(report.paymentLiabilities, { count: 0, amountMsat: '0' });
});

test('the first verified delivery decides whether the deadline was met', (t) => {
  const f = checkout(t, 'lateness');
  const buy = (name, fields) => {
    const order = f.quote(name, fields);
    f.journal.acceptSettlement(settle(order));
    const fuseId = `fixture-fuse-${name}`;
    f.journal.beginFulfillment(order.orderId, fuseId);
    return { orderId: order.orderId, fuseId, receiver, beneficiary: order.beneficiary, allocationUnits: 10 };
  };
  const early = buy('lateness-early');
  const late = buy('lateness-late', { minEligibleHeight: 3_700 });
  const deadline = f.journal.readOrder(early.orderId).deliveryDeadlineAt;
  f.time(deadline - 1);
  assert.equal(f.journal.observeDelivery({ ...early, eligibleHeight: 3_700 }).liability, null);
  assert.equal(f.journal.observeDelivery({ ...late, eligibleHeight: 3_600 }).job, 'unresolved');
  f.time(deadline);
  assert.throws(() => f.journal.recordDeliveryTimeout(early.orderId), /without a verified delivery/);
  const delivered = f.journal.observeDelivery({ ...late, eligibleHeight: 3_600 });
  assert.deepEqual([delivered.job, delivered.inventory, delivered.liability], ['delivered', 'committed', 'delivery-timeout']);
  assert.deepEqual(f.journal.recordDeliveryTimeout(late.orderId), delivered);
  const report = () => readReconciliation(f.path, { includePending: true });
  assert.deepEqual(report().paymentLiabilities, { count: 1, amountMsat: '5000' });
  const waiting = { orderId: early.orderId, stage: 'delivered', reclaimHeight: 3_700, finalHeight: 130 };
  assert.deepEqual(report().pending,
    [waiting, { orderId: late.orderId, stage: 'payment-liability', lotStage: 'delivered', reclaimHeight: 3_700, finalHeight: 30 }]);

  assert.deepEqual(f.journal.readReclaimTerms(late.orderId), { observedHeight: 3_600, earliestHeight: 3_700 });
  const cancel = (height) => f.journal.beginCancellation({ ...late, cancelId: 'fixture-late-cancel', height });
  assert.throws(() => cancel(3_699), /not eligible/);
  assert.equal(cancel(3_700).executionAuthorized, true);
  assert.deepEqual(report().pending,
    [waiting, { orderId: late.orderId, stage: 'payment-liability', lotStage: 'cancel-unresolved' }]);
  // Without an anchor reader the journal cannot tell how deep the receive is, so its first sight has to do.
  assert.equal(f.journal.observeReclaim({
    ...late, cancelId: 'fixture-late-cancel', kind: 'spendable-return', returnId: 'fixture-late-return',
    receiveId: 'fixture-late-receive', receiveHeight: 3_702,
  }).inventory, 'recovered');
});

test('LND forward skew is bounded at 1000 ms and replay preserves the observation cutoff', (t) => {
  const f = checkout(t, 'skew');
  const order = f.quote('skew', { taskDeadlineAt: 13_000 });
  f.time(11_999);
  const conflict = { status: 'invalid-observation', orderId: order.orderId, reason: 'settlement-time' };
  assert.deepEqual(observe(f.journal, order, { settle_date: '13' }), conflict);
  assert.equal(f.journal.snapshot().settlements, 0);
  f.time(12_000);
  assert.throws(() => f.journal.acceptSettlement(settle(order, order.amountMsat, 13_000)), /invalid settlement time/);
  const outcome = observe(f.journal, order, { settle_date: '13' });
  assert.equal(outcome.status, 'job-recorded');
  const stored = f.journal.readOrder(order.orderId);
  assert.equal(stored.settledAt, 13_000);
  assert.equal(stored.observedAt, 12_000);
  assert.equal(stored.deliveryDeadlineAt, 13_000);
  f.reopen();
  f.time(order.expiresAt + 1);
  assert.deepEqual(observe(f.journal, order, { settle_date: '13' }), outcome);
  assert.equal(f.journal.snapshot().settlements, 1);
});

test('LND backward skew is bounded at 1000 ms and records the settlement at order creation', (t) => {
  const f = checkout(t, 'behind');
  f.time(11_999);
  const within = f.quote('behind-within');
  f.time(12_000);
  const beyond = f.quote('behind-beyond');
  assert.equal(observe(f.journal, within, { settle_date: '10' }).status, 'job-recorded');
  assert.equal(f.journal.readOrder(within.orderId).settledAt, 11_999);
  assert.equal(observe(f.journal, beyond, { settle_date: '10' }).reason, 'settlement-time');
  assert.equal(f.journal.snapshot().settlements, 1);
  f.time(beyond.expiresAt);
  f.reopen();
  assert.equal(observe(f.journal, within, { settle_date: '10' }).status, 'job-recorded');
  assert.equal(observe(f.journal, beyond, { settle_date: '11' }).reason, 'quote-expired');
});

test('an operator approval turns a paid invoice with a conflicting time into a claim, never a delivery', (t) => {
  const f = checkout(t, 'conflict');
  const early = f.quote('conflict-early');
  const later = f.quote('conflict-later');
  const conflict = { status: 'invalid-observation', orderId: early.orderId, reason: 'settlement-time' };
  const timeApprovalId = 'fixture-time-approval';
  assert.deepEqual(observe(f.journal, early, { settle_date: '5' }), conflict);
  assert.equal(f.journal.snapshot().settlements, 0);
  const recorded = { status: 'liability-recorded', orderId: early.orderId, reason: 'quote-expired' };
  assert.deepEqual(observe(f.journal, early, { settle_date: '5' }, { timeApprovalId }), recorded);
  f.reopen();
  assert.deepEqual(observe(f.journal, early, { settle_date: '5' }), recorded);
  const { order } = readReconciliation(f.path, { orderId: early.orderId });
  assert.deepEqual([order.settledAt, order.job, order.inventory, order.timeApprovalId], [5_000, null, 'released', timeApprovalId]);
  assert.deepEqual(readReconciliation(f.path).paymentLiabilities, { count: 1, amountMsat: '5000' });

  // One approval settles one question. It cannot pay the refund or accept another payment.
  assert.throws(() => f.journal.beginCompensation({ ...approval(early, 'quote-expired'), approvalId: timeApprovalId }), /already in use/);
  assert.throws(() => observe(f.journal, later, { settle_date: '90' }, { timeApprovalId }), /already in use/);
  assert.equal(f.journal.beginCompensation(approval(early, 'quote-expired')).executionAuthorized, true);
  // An approval changes nothing while the time is acceptable.
  assert.deepEqual(observe(f.journal, later, {}, { timeApprovalId: 'fixture-unneeded-approval' }),
    { status: 'job-recorded', orderId: later.orderId, job: 'ready' });
  assert.equal(readReconciliation(f.path, { orderId: later.orderId }).order.timeApprovalId, undefined);
});

test('compensation rejects conflicting intent, conflicting receipt and cross-order identity reuse', (t) => {
  const f = checkout(t, 'payout');
  const a = f.quote('payout-a');
  const b = f.quote('payout-b');
  const intentA = approval(a, 'overpaid', 12_000);
  const intentB = approval(b, 'overpaid', 12_000);
  f.journal.acceptSettlement(settle(a, 12_000));
  f.journal.acceptSettlement(settle(b, 12_000));
  assert.equal(f.journal.beginCompensation(intentA).executionAuthorized, true);
  assert.equal(f.journal.beginCompensation(intentA).executionAuthorized, false);
  assert.throws(() => f.journal.beginCompensation({ ...intentA, payoutId: 'fixture-conflicting-payout' }), /conflicts/);
  assert.throws(() => f.journal.beginCompensation({ ...intentB, approvalId: intentA.payoutId }), /already in use/);
  assert.throws(() => f.journal.beginCompensation({ ...intentB, payoutId: intentA.approvalId }), /already in use/);
  assert.equal(f.journal.beginCompensation(intentB).executionAuthorized, true);
  f.journal.observeCompensation(a.orderId, receipt(intentA));
  assert.throws(() => f.journal.observeCompensation(a.orderId, receipt(intentA, 'fixture-conflicting-receipt')), /conflicts/);
  assert.throws(() => f.journal.observeCompensation(b.orderId, receipt(intentB, receipt(intentA).receiptId)), /already in use/);
  assert.equal(f.journal.readCompensation(b.orderId).payoutReceiptId, null);
  assert.deepEqual(readReconciliation(f.path).paymentLiabilities, { count: 1, amountMsat: '12000' });
});

test('a payout that failed for good opens its claim for one new approval', (t) => {
  const f = checkout(t, 'failed');
  const order = f.quote('failed');
  const other = f.quote('failed-other');
  const { orderId } = order;
  f.journal.acceptSettlement(settle(order, 12_000));
  f.journal.acceptSettlement(settle(other, 12_000));
  const first = approval(order, 'overpaid', 12_000);
  const observed = (intent, state, fields) => f.journal.observeCompensation(intent.orderId, { ...intent, state, ...fields });
  const second = { ...first, approvalId: 'fixture-second-approval', payoutId: 'fixture-second-payout', destination: 'fixture-second-invoice' };
  assert.equal(f.journal.beginCompensation(first).executionAuthorized, true);
  const { destination: otherDestination, payoutId: otherPayout } = second;
  for (const [state, fields] of [
    ['in-flight'], ['failed', { amountMsat: 11_999 }], ['failed', { payoutId: otherPayout }], ['failed', { destination: otherDestination }],
  ]) {
    assert.deepEqual([observed(first, state, fields).payoutId, f.journal.readCompensation(orderId).payoutId], [first.payoutId, first.payoutId]);
  }
  assert.throws(() => f.journal.beginCompensation(second), /conflicts with the original payout/);

  const failure = observed(first, 'failed');
  assert.deepEqual([failure.failed, f.journal.readCompensation(orderId)], [true, null]);
  f.reopen();
  assert.deepEqual(observed(first, 'failed'), failure);
  const { order: record, pending } = readReconciliation(f.path, { orderId, includePending: true });
  assert.deepEqual(pending.map(({ stage }) => stage), ['payment-liability', 'payment-liability']);
  const { approvalId, payoutId, destination } = first;
  assert.deepEqual(record.failedPayouts, [{ approvalId, payoutId, destination, amountMsat: 12_000 }]);
  // Neither the failed payout nor its approval can be used again, not even for another order.
  assert.throws(() => f.journal.beginCompensation(first), /already in use/);
  for (const fields of [{ payoutId }, { approvalId }]) {
    assert.throws(() => f.journal.beginCompensation({ ...approval(other, 'overpaid', 12_000), ...fields }), /already in use/);
  }
  assert.equal(f.journal.beginCompensation(second).executionAuthorized, true);
  assert.throws(() => observed(first, 'confirmed', { receiptId: 'fixture-first-receipt' }), /beside another approval/);
  assert.equal(observed(second, 'confirmed', { receiptId: 'fixture-second-receipt' }).payoutReceiptId, 'fixture-second-receipt');
  assert.throws(() => observed(second, 'failed'), /confirmed payout cannot fail/);
  assert.deepEqual(readReconciliation(f.path).compensationPaid, { count: 1, amountMsat: '12000' });

  // A payout that was paid although it had been recorded as failed closes the claim instead of a second payment.
  const late = approval(other, 'overpaid', 12_000);
  f.journal.beginCompensation(late);
  observed(late, 'failed');
  assert.equal(observed(late, 'confirmed', { receiptId: 'fixture-late-receipt', amountMsat: 1 }).failed, true);
  for (const attempt of ['first', 'repeated']) {
    assert.equal(observed(late, 'confirmed', { receiptId: 'fixture-late-receipt' }).payoutReceiptId, 'fixture-late-receipt', attempt);
  }
  assert.equal(readReconciliation(f.path, { orderId: other.orderId }).order.failedPayouts, undefined);
  assert.deepEqual(readReconciliation(f.path).paymentLiabilities, { count: 0, amountMsat: '0' });
  assert.throws(() => f.journal.beginCompensation({ ...second, ...late, payoutId: 'fixture-third-payout' }), /conflicts with the original payout/);
});

test('v12 upgrade preserves historical principal and does not invent a delivery deadline', (t) => {
  const f = checkout(t, 'upgrade');
  const ready = f.quote('upgrade-ready');
  const late = f.quote('upgrade-late');
  f.journal.acceptSettlement(settle(ready));
  f.time(late.expiresAt);
  f.journal.acceptSettlement(settle(late));
  const intent = approval(late, 'quote-expired');
  f.journal.beginCompensation(intent);
  f.journal.observeCompensation(late.orderId, receipt(intent));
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
      PRAGMA user_version = 12;
    `);
  } finally {
    legacy.close();
  }
  assert.equal(readReconciliation(f.path).schemaVersion, 12);
  f.reopen();
  const report = readReconciliation(f.path, { orderId: late.orderId });
  assert.equal(report.schemaVersion, 32);
  assert.equal(report.order.payoutReceiptId, receipt(intent).receiptId);
  assert.deepEqual(report.compensationPaid, { count: 1, amountMsat: '5000' });
  f.time(1_000_000);
  assert.throws(() => f.journal.recordDeliveryTimeout(ready.orderId), /deadline has not been established/);
  assert.equal(f.journal.readOrder(ready.orderId).inventory, 'committed');
});

test('v18 upgrade keeps claims and payouts and can then record a partial payment', (t) => {
  const f = checkout(t, 'reasons');
  const late = f.quote('reasons-late');
  const partial = f.quote('reasons-partial');
  f.time(late.expiresAt);
  f.journal.acceptSettlement(settle(late));
  const intent = approval(late, 'quote-expired');
  f.journal.beginCompensation(intent);
  f.journal.close();
  const legacy = new DatabaseSync(f.path);
  try {
    assert.equal(legacy.prepare('PRAGMA journal_mode = TRUNCATE').get().journal_mode, 'truncate');
    legacy.exec(`
      ALTER TABLE compensations RENAME TO new_compensations;
      ALTER TABLE liabilities RENAME TO new_liabilities;
      CREATE TABLE liabilities (
        order_id TEXT PRIMARY KEY REFERENCES settlements (order_id),
        reason TEXT NOT NULL CHECK (reason IN ('quote-expired', 'overpaid', 'delivery-timeout'))
      ) STRICT;
      CREATE TABLE compensations (
        order_id TEXT PRIMARY KEY REFERENCES liabilities (order_id),
        approval_id TEXT NOT NULL UNIQUE,
        payout_id TEXT NOT NULL UNIQUE,
        destination TEXT NOT NULL,
        receipt_id TEXT UNIQUE CHECK (receipt_id IS NULL OR receipt_id <> payout_id)
      ) STRICT;
      INSERT INTO liabilities SELECT * FROM new_liabilities;
      INSERT INTO compensations SELECT * FROM new_compensations;
      DROP TABLE new_compensations;
      DROP TABLE new_liabilities;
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
      PRAGMA user_version = 18;
    `);
  } finally {
    legacy.close();
  }
  const openInvoices = () => readReconciliation(f.path, { includePending: true }).openInvoices;
  assert.equal(readReconciliation(f.path).schemaVersion, 18);
  assert.deepEqual(openInvoices(), [partial.orderId]);
  f.reopen();
  assert.equal(readReconciliation(f.path).schemaVersion, 32);
  assert.deepEqual(openInvoices(), [partial.orderId]);
  assert.equal(f.journal.beginCompensation(intent).executionAuthorized, false);
  assert.equal(f.journal.acceptSettlement({ ...settle(partial, 1), partial: true }).liability, 'underpaid');
  assert.deepEqual(readReconciliation(f.path).paymentLiabilities, { count: 2, amountMsat: '5001' });
});

const owedAndPaid = (f) => {
  const { paymentLiabilities, compensationPaid } = readReconciliation(f.path);
  return [paymentLiabilities.count, paymentLiabilities.amountMsat, compensationPaid.count, compensationPaid.amountMsat];
};
const isDecided = (error) => error instanceof PayoutDecidedError;
const confirm = (f, intent, receiptId) => f.journal.observeCompensation(intent.orderId, receipt(intent, receiptId)).payoutReceiptId;

test('money that arrives after the settlement is owed beside the order and refunded on its own', (t) => {
  const f = checkout(t, 'later');
  const order = f.quote();
  const { orderId, paymentId } = order;
  const collect = (collectedMsat, fields = {}) =>
    f.journal.recordLaterPayment(orderId, { paymentId, network, receiver, collectedMsat, ...fields });
  assert.throws(() => collect(10_000), /needs the recorded settlement/);
  f.journal.acceptSettlement(settle(order));
  for (const fields of [{ network: 'fixture-other' }, { receiver: 'fixture-other' }]) {
    assert.throws(() => collect(10_000, fields), /outside the fixture domain/);
  }
  assert.throws(() => collect(10_000, { paymentId: 'fixture-other' }), /needs the recorded settlement/);
  assert.throws(() => collect(4_999), /cannot have collected less/);
  assert.deepEqual(collect(5_000), { laterPayments: [], waitingMsat: 0 });
  assert.throws(() => f.journal.beginCompensation(approval(order, 'paid-again', 5_000)), /does not match/);

  // Two more payments before the first refund belong to one claim. The order itself is still delivered, and the approval
  // of the refund does not depend on its Fuse.
  f.journal.beginFulfillment(orderId, 'fixture-fuse-later');
  for (const total of [10_000, 11_000, 11_000]) collect(total);
  assert.deepEqual(f.journal.readLaterPayments(orderId).map(({ amountMsat }) => amountMsat), [6_000]);
  assert.deepEqual([f.journal.readOrder(orderId).job, f.journal.recordedMsat(orderId), ...owedAndPaid(f)], ['unresolved', 11_000, 1, '6000', 0, '0']);
  const intent = approval(order, 'paid-again', 6_000);
  assert.throws(() => f.journal.beginCompensation({ ...intent, amountMsat: 5_000 }), /does not match/);
  assert.equal(f.journal.beginCompensation(intent).executionAuthorized, true);
  f.reopen();
  assert.equal(f.journal.beginCompensation(intent).executionAuthorized, false);
  assert.throws(() => f.journal.beginCompensation({ ...intent, payoutId: 'fixture-another-payout' }), /conflicts with the original payout/);

  // The amount of an approved refund is fixed, so more money waits until its outcome is known.
  assert.equal(collect(12_000).waitingMsat, 1_000);
  assert.deepEqual(readReconciliation(f.path, { includePending: true }).laterPayments,
    [{ orderId, stage: 'compensation-unresolved', amountMsat: 6_000 }]);
  const failed = { ...intent, state: 'failed' };
  assert.equal(f.journal.observeCompensation(orderId, failed).failed, true);
  assert.equal(collect(12_000).laterPayments[0].amountMsat, 7_000);
  // The refund that was recorded as failed arrived after all. Its money counts, so only the rest is approved.
  const terms = { approvalId: intent.approvalId, paymentId, destination: intent.destination, refundInvoice: null };
  assert.deepEqual(f.journal.readPayoutStatus(orderId, intent.payoutId),
    { status: 'failed', recordableMsat: 7_000, decided: false, collectedMsat: 0, amountMsat: 6_000, ...terms });
  for (const attempt of ['first', 'repeated']) assert.equal(confirm(f, intent, 'fixture-late-receipt'), 'fixture-late-receipt', attempt);
  assert.deepEqual(owedAndPaid(f), [1, '1000', 0, '6000']);
  assert.throws(() => f.journal.observeCompensation(orderId, failed), isDecided);
  const second = { ...intent, amountMsat: 1_000, approvalId: 'fixture-second-approval', payoutId: 'fixture-second-payout' };
  assert.throws(() => f.journal.beginCompensation({ ...second, amountMsat: 7_000 }), /does not match/);
  assert.equal(f.journal.beginCompensation(second).executionAuthorized, true);
  assert.deepEqual([intent, second].map(({ payoutId }) => f.journal.readPayoutStatus(orderId, payoutId)),
    [{ status: 'partly-paid', recordableMsat: 0, decided: false, collectedMsat: 6_000, amountMsat: 6_000, ...terms },
      { status: 'open', amountMsat: 1_000, ...terms, approvalId: second.approvalId }]);
  assert.equal(f.journal.readPayoutStatus(orderId, 'fixture-unknown-payout'), null);
  for (const attempt of ['first', 'repeated']) assert.equal(confirm(f, second), orderId + '-receipt', attempt);
  assert.throws(() => f.journal.observeCompensation(orderId, { ...second, state: 'failed' }), /confirmed payout cannot fail/);
  assert.deepEqual(owedAndPaid(f), [0, '0', 1, '7000']);

  // The next payment opens a new claim. A failed refund of it that was paid after all closes it.
  collect(13_000);
  const third = { ...intent, amountMsat: 1_000, approvalId: 'fixture-third-approval', payoutId: 'fixture-third-payout' };
  f.journal.beginCompensation(third);
  f.journal.observeCompensation(orderId, { ...third, state: 'failed' });
  assert.equal(confirm(f, third, 'fixture-third-receipt'), 'fixture-third-receipt');
  assert.deepEqual(owedAndPaid(f), [0, '0', 2, '8000']);
  const { order: record } = readReconciliation(f.path, { orderId });
  assert.deepEqual(record.laterPayments.map(({ number, amountMsat, payoutId }) => [number, amountMsat, payoutId]),
    [[1, 1_000, second.payoutId], [2, 1_000, third.payoutId]]);
  assert.deepEqual([record.failedPayouts, record.partialPayouts], [undefined, [{
    approvalId: intent.approvalId, payoutId: intent.payoutId, destination: intent.destination, payoutReceiptId: 'fixture-late-receipt',
    amountMsat: 6_000, collectedMsat: 6_000, laterPayment: true,
  }]]);
  // Its approvals, payouts and receipts cannot serve another claim.
  const other = f.quote('later-other');
  f.journal.acceptSettlement(settle(other, 12_000));
  const claim = approval(other, 'overpaid', 12_000);
  for (const used of [second.approvalId, second.payoutId, orderId + '-receipt']) {
    assert.throws(() => f.journal.beginCompensation({ ...claim, approvalId: used }), /already in use/);
  }
});

test('a refund that arrived in part leaves the rest owed for one new approval', (t) => {
  const f = checkout(t, 'partial');
  const order = f.quote();
  const { orderId, paymentId } = order;
  f.journal.acceptSettlement(settle(order, 12_000));
  const first = approval(order, 'overpaid', 12_000);
  const part = { payoutId: first.payoutId, receiptId: 'fixture-part-receipt', collectedMsat: 7_000, decisionId: 'fixture-part-decision' };
  const record = (fields = {}) => f.journal.recordPartialPayout(orderId, { ...part, ...fields });
  assert.throws(() => record(), /no unresolved payout/);
  f.journal.beginCompensation(first);
  assert.throws(() => record({ payoutId: 'fixture-other-payout' }), /no unresolved payout/);
  for (const collectedMsat of [0, 12_000, 12_001]) assert.throws(() => record({ collectedMsat }), /in full or not at all/);
  assert.throws(() => record({ collectedMsat: -1 }), /safe integer/);
  assert.throws(() => record({ receiptId: undefined }), /synthetic fixture ID/);
  for (const fields of [{ decisionId: first.approvalId }, { receiptId: first.payoutId }, { decisionId: part.receiptId }]) {
    assert.throws(() => record(fields), /already in use/);
  }
  const recorded = record();
  assert.deepEqual([recorded.amountMsat, recorded.collectedMsat, recorded.decisionId], [12_000, 7_000, part.decisionId]);
  f.reopen();
  assert.deepEqual(record(), recorded);
  for (const fields of [{ collectedMsat: 6_000 }, { receiptId: 'fixture-other-receipt' }]) {
    assert.throws(() => record(fields), /conflicts with the record or was replaced/);
  }
  // More arrived later, for example from the chain. A new decision corrects the amount in either direction.
  const amounts = [['fixture-more', 9_000], ['fixture-less', 6_999], ['fixture-same', 6_999], ['fixture-last', 7_000]];
  for (const [decisionId, collectedMsat] of amounts) {
    assert.throws(() => record({ decisionId, collectedMsat, receiptId: 'fixture-other-receipt' }), /already in use/);
    assert.equal(record({ decisionId, collectedMsat }).collectedMsat, collectedMsat);
    assert.deepEqual(owedAndPaid(f), [1, String(12_000 - collectedMsat), 0, String(collectedMsat)]);
  }
  // A late repeat of an older decision does not undo a newer one, not even with the same amount.
  assert.throws(() => record(), /was replaced/);
  assert.throws(() => record({ decisionId: 'fixture-more', collectedMsat: 9_000 }), /was replaced/);
  assert.equal(record({ decisionId: 'fixture-last' }).decisionId, 'fixture-last');
  // LND cannot take back what an operator recorded.
  for (const outcome of [{ state: 'failed' }, { state: 'confirmed', receiptId: part.receiptId }, { state: 'confirmed', receiptId: 'fixture-other-receipt' }]) {
    assert.throws(() => f.journal.observeCompensation(orderId, { ...first, ...outcome }), isDecided);
  }
  assert.equal(f.journal.observeCompensation(orderId, { ...first, state: 'in-flight' }).collectedMsat, 7_000);
  assert.throws(() => record({ decisionId: 'fixture-too-much', collectedMsat: 12_001 }), /more than was approved/);
  assert.deepEqual([f.journal.readOrder(orderId).returnedMsat, ...owedAndPaid(f)], [7_000, 1, '5000', 0, '7000']);

  // Neither the payout nor any of its identities can be used again, and only the rest can be approved.
  assert.throws(() => f.journal.beginCompensation({ ...first, amountMsat: 5_000 }), /already in use/);
  const second = { ...first, approvalId: 'fixture-rest-approval', payoutId: 'fixture-rest-payout' };
  assert.throws(() => f.journal.beginCompensation(second), /does not match/);
  assert.throws(() => f.journal.beginCompensation({ ...second, amountMsat: 5_000, approvalId: part.decisionId }), /already in use/);
  assert.equal(f.journal.beginCompensation({ ...second, amountMsat: 5_000 }).executionAuthorized, true);
  assert.throws(() => confirm(f, { ...second, amountMsat: 5_000 }, part.receiptId), /receipt already in use/);
  assert.equal(confirm(f, { ...second, amountMsat: 5_000 }), orderId + '-receipt');
  assert.throws(() => f.journal.recordPartialPayout(orderId, {
    ...part, payoutId: second.payoutId, receiptId: 'fixture-r', collectedMsat: 1, decisionId: 'fixture-d',
  }), /confirmed payout cannot be corrected/);
  assert.deepEqual(owedAndPaid(f), [0, '0', 1, '12000']);
  assert.deepEqual(readReconciliation(f.path, { orderId }).order.partialPayouts, [{ ...recorded, decisionId: 'fixture-last' }]);
  assert.throws(() => record({ payoutId: second.payoutId, receiptId: 'fixture-r', decisionId: 'fixture-d', collectedMsat: 1 }), /confirmed payout cannot be corrected/);

  // The same holds for the refund of a later payment, and the journal still knows what the invoice collected.
  const collect = (collectedMsat) => f.journal.recordLaterPayment(orderId, { paymentId, network, receiver, collectedMsat });
  collect(20_000);
  const later = { ...first, reason: 'paid-again', amountMsat: 8_000, approvalId: 'fixture-later-approval', payoutId: 'fixture-later-payout' };
  f.journal.beginCompensation(later);
  const laterPart = { payoutId: later.payoutId, receiptId: 'fixture-later-part', collectedMsat: 3_000, decisionId: 'fixture-later-decision' };
  assert.throws(() => f.journal.recordPartialPayout(orderId, { ...laterPart, receiptId: orderId + '-receipt' }), /already in use/);
  f.journal.recordPartialPayout(orderId, laterPart);
  assert.deepEqual([f.journal.recordedMsat(orderId), collect(20_000).laterPayments.at(-1).amountMsat, ...owedAndPaid(f)],
    [20_000, 5_000, 1, '5000', 1, '15000']);
  const rest = { ...later, amountMsat: 5_000, approvalId: 'fixture-later-rest', payoutId: 'fixture-later-rest-payout' };
  assert.equal(f.journal.beginCompensation(rest).executionAuthorized, true);
  assert.equal(confirm(f, rest, 'fixture-later-receipt'), 'fixture-later-receipt');
  assert.deepEqual(owedAndPaid(f), [0, '0', 2, '20000']);

  // A part of a later refund does not reduce what the order itself owes.
  const both = f.quote('partial-both');
  f.journal.acceptSettlement(settle(both, 12_000));
  f.journal.recordLaterPayment(both.orderId, { paymentId: both.paymentId, network, receiver, collectedMsat: 14_000 });
  const own = { ...approval(both, 'overpaid', 12_000), approvalId: 'fixture-own-approval', payoutId: 'fixture-own-payout' };
  f.journal.beginCompensation(approval(both, 'paid-again', 2_000));
  f.journal.recordPartialPayout(both.orderId, {
    payoutId: both.orderId + '-payout', receiptId: 'fixture-both-part', collectedMsat: 500, decisionId: 'fixture-both-decision',
  });
  assert.equal(f.journal.beginCompensation(own).executionAuthorized, true);
  assert.deepEqual(owedAndPaid(f), [2, '13500', 2, '20500']);
});

test('a refund with a wrong outcome is corrected until another one is approved', (t) => {
  const f = checkout(t, 'corrected');
  const order = f.quote();
  const { orderId, paymentId } = order;
  f.journal.acceptSettlement(settle(order, 12_000));
  const refund = (name, amountMsat, fields) => ({
    ...approval(order, 'overpaid', amountMsat), approvalId: `fixture-${name}-approval`, payoutId: `fixture-${name}-payout`, ...fields,
  });
  const fail = (intent) => assert.equal(f.journal.observeCompensation(orderId, { ...intent, state: 'failed' }).failed, true);
  const part = (intent, collectedMsat, decisionId) => f.journal.recordPartialPayout(orderId, {
    payoutId: intent.payoutId, receiptId: intent.payoutId + '-receipt', collectedMsat, decisionId,
  });
  const first = refund('first', 12_000);
  f.journal.beginCompensation(first);
  fail(first);
  // The amount of an approved refund is fixed, so the first one can only be recorded once the second one has failed too.
  const second = refund('second', 12_000);
  f.journal.beginCompensation(second);
  const conflict = (action) => assert.throws(action, (error) => error instanceof PayoutConflictError);
  conflict(() => confirm(f, first));
  conflict(() => part(first, 7_000, 'fixture-first-decision'));
  assert.equal(f.journal.readPayoutStatus(orderId, first.payoutId).recordableMsat, 0);
  assert.equal(f.journal.readPayoutStatus(orderId, 'fixture-unknown-payout'), null);
  fail(second);
  assert.throws(() => confirm(f, first, second.approvalId), /receipt already in use/);
  part(first, 7_000, 'fixture-first-decision');
  assert.deepEqual(owedAndPaid(f), [1, '5000', 0, '7000']);
  assert.deepEqual(readReconciliation(f.path, { orderId }).order.failedPayouts.map(({ payoutId }) => payoutId), [second.payoutId]);

  // The rest arrives as well, so nothing is owed any more.
  f.reopen();
  assert.throws(() => confirm(f, first, first.payoutId + '-receipt'), isDecided);
  part(first, 12_000, 'fixture-all-decision');
  assert.equal(confirm(f, first, first.payoutId + '-receipt'), first.payoutId + '-receipt');
  assert.throws(() => confirm(f, first, 'fixture-wrong-receipt'), isDecided);
  for (const amount of [7_000, 12_000]) assert.throws(() => part(first, amount, 'fixture-first-decision'), /conflicts with the record/);
  assert.deepEqual([readReconciliation(f.path, { orderId, includePending: true }).order.stage, ...owedAndPaid(f)], ['compensated', 0, '0', 1, '12000']);
  assert.throws(() => f.journal.beginCompensation(refund('none', 0)), /does not match/);
  conflict(() => confirm(f, second));
  // Less arrived after all. The rest is approved, and from then on nothing can be corrected.
  part(first, 11_000, 'fixture-less-decision');
  const rest = refund('rest', 1_000);
  assert.equal(f.journal.beginCompensation(rest).executionAuthorized, true);
  conflict(() => part(first, 10_000, 'fixture-late-decision'));
  confirm(f, rest);
  assert.throws(() => confirm(f, first, first.payoutId + '-receipt'), isDecided);
  assert.deepEqual(owedAndPaid(f), [0, '0', 1, '12000']);

  // Nothing arrived after all, so the refund counts as failed again. No receipt is needed for that.
  const bare = f.quote('corrected-nothing');
  f.journal.acceptSettlement(settle(bare, 12_000));
  const none = approval(bare, 'overpaid', 12_000);
  f.journal.beginCompensation(none);
  const say = (collectedMsat, decisionId, fields = { receiptId: 'fixture-bare-receipt' }) =>
    f.journal.recordPartialPayout(bare.orderId, { payoutId: none.payoutId, collectedMsat, decisionId, ...fields });
  say(7_000, 'fixture-bare-part');
  for (const attempt of ['first', 'repeated']) assert.equal(say(0, 'fixture-bare-nothing', {}).collectedMsat, 0, attempt);
  assert.throws(() => say(0, 'fixture-bare-again', {}), /nothing to correct/);
  assert.throws(() => say(7_000, 'fixture-bare-part'), /was replaced/);
  assert.deepEqual([f.journal.readPayoutStatus(bare.orderId, none.payoutId).status, ...owedAndPaid(f)], ['failed', 1, '12000', 1, '12000']);
  // A part can still be recorded with the same receipt, because it belongs to the same payment.
  say(5_000, 'fixture-bare-later');
  assert.throws(() => f.journal.beginCompensation(refund('taken', 7_000, { ...approval(bare, 'overpaid', 7_000), approvalId: 'fixture-bare-part' })), /already in use/);
  assert.deepEqual(owedAndPaid(f), [1, '7000', 1, '17000']);
  say(0, 'fixture-bare-last', {});
  assert.throws(() => confirm(f, none, 'fixture-bare-receipt'), isDecided);
  assert.equal(f.journal.observeCompensation(bare.orderId, { ...none, state: 'failed' }).failed, true);
  say(12_000, 'fixture-bare-all');
  assert.equal(confirm(f, none, 'fixture-bare-receipt'), 'fixture-bare-receipt');

  // The same for a later payment, whose claim goes when nothing is left of it.
  const collect = (collectedMsat) => f.journal.recordLaterPayment(orderId, { paymentId, network, receiver, collectedMsat }).laterPayments;
  collect(20_000);
  const again = refund('again', 8_000, { reason: 'paid-again' });
  f.journal.beginCompensation(again);
  part(again, 3_000, 'fixture-again-decision');
  part(again, 8_000, 'fixture-again-everything');
  assert.deepEqual([collect(20_000), f.journal.recordedMsat(orderId), ...owedAndPaid(f)], [[], 20_000, 0, '0', 2, '32000']);
  part(again, 6_000, 'fixture-again-less');
  assert.deepEqual([f.journal.readLaterPayments(orderId)[0].amountMsat, ...owedAndPaid(f)], [2_000, 1, '2000', 2, '30000']);
  // Each identity of a former payout stays used.
  for (const used of [first.approvalId, first.payoutId, first.payoutId + '-receipt', 'fixture-again-less']) {
    assert.throws(() => f.journal.beginCompensation(refund('used', 2_000, { reason: 'paid-again', approvalId: used })), /already in use/);
  }
  // A failed refund of a later payment that arrives when nothing is owed any more was a second one.
  const [lost, paid] = ['lost', 'paid'].map((name) => refund(name, 2_000, { reason: 'paid-again' }));
  f.journal.beginCompensation(lost);
  fail(lost);
  f.journal.beginCompensation(paid);
  confirm(f, paid, paid.payoutId + '-receipt');
  conflict(() => confirm(f, lost, lost.payoutId + '-receipt'));
  conflict(() => part(again, 8_000, 'fixture-again-both'));
  assert.deepEqual(owedAndPaid(f), [0, '0', 3, '32000']);
  // Of the first refund less arrived, or nothing. That opens a new claim for the difference.
  part(again, 6_000, 'fixture-again-same');
  part(again, 5_000, 'fixture-again-fewer');
  assert.deepEqual(f.journal.readLaterPayments(orderId).map(({ number, amountMsat }) => [number, amountMsat]), [[1, 2_000], [2, 1_000]]);
  part(again, 0, 'fixture-again-nothing');
  assert.deepEqual([f.journal.recordedMsat(orderId), ...owedAndPaid(f)], [20_000, 1, '6000', 3, '26000']);
  assert.deepEqual(readReconciliation(f.path, { orderId }).order.failedPayouts.map(({ payoutId, laterPayment }) => [payoutId, laterPayment]).at(-1), [again.payoutId, true]);
  part(again, 6_000, 'fixture-again-all');

  // The rest of a part can arrive while the claim happens to owe just the approved amount again.
  collect(26_000);
  const grown = refund('grown', 6_000, { reason: 'paid-again' });
  f.journal.beginCompensation(grown);
  part(grown, 4_000, 'fixture-grown-decision');
  collect(30_000);
  assert.deepEqual(f.journal.readLaterPayments(orderId).map(({ number, amountMsat }) => [number, amountMsat]), [[1, 2_000], [2, 6_000]]);
  part(grown, 6_000, 'fixture-grown-everything');
  assert.deepEqual(owedAndPaid(f), [1, '4000', 3, '38000']);
});

test('an excess below the smallest refund is kept and reported', (t) => {
  for (const minRefundMsat of [5_001, -1, 1.5]) {
    assert.throws(() => createJournal('unused', { policy: { ...policy, minRefundMsat }, clock: () => 0 }), /minRefundMsat/);
  }
  const f = checkout(t, 'smallest', { ...policy, inventoryUnits: 30, minRefundMsat: 1_000 });
  const deliver = (name, paidMsat) => {
    const order = f.quote(name);
    f.journal.acceptSettlement(settle(order, paidMsat));
    const fuseId = `fixture-fuse-${name}`;
    f.journal.beginFulfillment(order.orderId, fuseId);
    return f.journal.observeDelivery({
      orderId: order.orderId, fuseId, receiver, beneficiary: order.beneficiary, allocationUnits: 10, eligibleHeight: 3_600,
    }).liability;
  };
  assert.deepEqual([deliver('small', 5_999), deliver('large', 6_000)], [null, 'overpaid']);
  f.reopen();
  const kept = () => readReconciliation(f.path).keptExcess;
  assert.deepEqual([kept(), ...owedAndPaid(f)], [{ count: 1, amountMsat: '999' }, 1, '1000', 0, '0']);
  // Before the delivery the excess can still become a part of a full refund.
  f.journal.acceptSettlement(settle(f.quote('undelivered'), 5_001));
  assert.deepEqual(kept(), { count: 1, amountMsat: '999' });
  const plain = checkout(t, 'smallest-none');
  assert.equal(Object.hasOwn(readReconciliation(plain.path), 'keptExcess'), false);
});

test('a v26 journal keeps its claims and refunds and can then record later and partial payments', (t) => {
  const f = checkout(t, 'v26');
  const [paid, failing] = [f.quote('v26-paid'), f.quote('v26-failing')];
  for (const order of [paid, failing]) f.journal.acceptSettlement(settle(order, 12_000));
  const [closed, lost] = [approval(paid, 'overpaid', 12_000), approval(failing, 'overpaid', 12_000)];
  for (const intent of [closed, lost]) f.journal.beginCompensation(intent);
  confirm(f, closed);
  f.journal.observeCompensation(failing.orderId, { ...lost, state: 'failed' });
  const before = owedAndPaid(f);
  f.journal.close();
  const older = new DatabaseSync(f.path);
  older.exec(`DROP TABLE partial_payouts; DROP TABLE payout_decisions; DROP TABLE later_payments; DROP TABLE refund_invoices; DROP TABLE final_fuses; ALTER TABLE failed_payouts DROP COLUMN later_payment;
    UPDATE policy SET terms = json_remove(terms, '$.minRefundMsat'); PRAGMA user_version = 26;`);
  older.close();
  // The report reads the old file without changing it.
  const failedPayouts = [{ approvalId: lost.approvalId, payoutId: lost.payoutId, destination: lost.destination, amountMsat: 12_000 }];
  // Only versions before v26 need the current height for the upgrade.
  const upgrade = () => {
    reopenJournal(f.path, { clock: () => 11_500, readFixtureAnchor: () => { throw new Error('offline'); } }).close();
    f.reopen();
  };
  for (const [version, step] of [[26, () => {}], [32, upgrade]]) {
    step();
    assert.deepEqual([readReconciliation(f.path).schemaVersion, ...owedAndPaid(f)], [version, ...before]);
    assert.deepEqual(readReconciliation(f.path, { orderId: failing.orderId }).order.failedPayouts, failedPayouts);
  }
  assert.equal(confirm(f, lost, 'fixture-v26-late-receipt'), 'fixture-v26-late-receipt');
  const { orderId, paymentId } = paid;
  f.journal.recordLaterPayment(orderId, { paymentId, network, receiver, collectedMsat: 13_000 });
  assert.deepEqual(owedAndPaid(f), [1, '1000', 2, '24000']);
  const later = { ...approval(paid, 'paid-again', 1_000), approvalId: 'fixture-v26-later', payoutId: 'fixture-v26-later-payout' };
  f.journal.beginCompensation(later);
  assert.equal(f.journal.observeCompensation(orderId, { ...later, state: 'failed' }).failed, true);
  assert.deepEqual(readReconciliation(f.path, { orderId }).order.failedPayouts.map(({ laterPayment }) => laterPayment), [true]);
});
