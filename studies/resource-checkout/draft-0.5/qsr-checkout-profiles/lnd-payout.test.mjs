import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createJournal, PayoutConflictError, readReconciliation, reopenJournal } from '../qsr-checkout-journal/journal.mjs';
import { fixtureProfile } from '../qsr-checkout-journal/fixture-profiles.mjs';
import { PayoutDecidedError } from '../qsr-checkout-journal/refund-rules.mjs';
import { lndFixturePaymentId } from './lnd-lookup.mjs';
import { checkLndFixtureRefundInvoice, createLndFixturePayoutObserver, readLndFixtureRefundInvoice } from './lnd-payout.mjs';

const scratch = process.env.SPV_TASK_SCRATCH;
assert.ok(scratch, 'The payout cases require registered scratch files');
const { network, receiver } = fixtureProfile;
const sha256 = (hex) => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
const orderId = 'fixture-payout-order';
const paymentId = lndFixturePaymentId('c3'.repeat(32));
const amountMsat = 12_000;
const noPreimage = '0'.repeat(64);
const expiresAt = 20_000;
const invoiceClosedAt = expiresAt + 60_000;

/** Answers the lookups of channels. Every other lookup goes to `other`. */
const withChannels = (other, { waiting = [], forced = [], closed = [] } = {}) => ({ method, path }) => {
  const wrap = (points) => points.map((point) => ({ channel: { channel_point: point } }));
  if (path === '/v1/channels/pending') {
    return { network, issuer: receiver, pending: { waiting_close_channels: wrap(waiting), pending_force_closing_channels: wrap(forced) } };
  }
  if (path === '/v1/channels/closed') return { network, issuer: receiver, closed: { channels: closed.map((point) => ({ channel_point: point })) } };
  return other({ method, path });
};

/** An order whose customer is owed the whole payment. */
function claim(t, name) {
  const path = join(scratch, `lnd-payout-${name}.sqlite`);
  let now = 11_500;
  let lookup;
  const options = { clock: () => now };
  let journal = createJournal(path, {
    ...options, policy: { inventoryUnits: 10, allocationUnits: 10, priceMsat: 5_000, quoteLifetimeMs: 500, maxUnpaidQuotes: 1, maxReservedUnits: 10 },
  });
  t.after(() => journal.close());
  journal.quote({ orderId, paymentId, beneficiary: 'fixture-payout-beneficiary' });
  journal.acceptSettlement({ paymentId, network, receiver, amountMsat, settledAt: 11_500 });
  let ahead = 0;
  const createReader = () => createLndFixturePayoutObserver({ journal, clock: () => now + ahead, readFixtureLookup: (request) => lookup(request) });
  let reader = createReader();
  return {
    path,
    get journal() { return journal; },
    time(value) { now = value; },
    // The clock of the reader runs ahead of the one of the journal.
    readerAhead(value) { ahead = value; },
    restart() {
      journal.close();
      journal = reopenJournal(path, options);
      reader = createReader();
    },
    openRefunds: () => readReconciliation(path, { includePending: true }).openRefunds,
    approve(number, preimage, fields = {}) {
      const approval = {
        orderId, paymentId, network, provider: receiver, amountMsat, reason: 'overpaid',
        approvalId: `fixture-payout-approval-${number}`, destination: `fixture-payout-destination-${number}`,
        payoutId: lndFixturePaymentId(sha256(preimage)), ...fields,
      };
      approval.refundInvoice ??= {
        payoutId: approval.payoutId, paymentRequest: `lnbcrt1fixture${number}`, amountMsat: approval.amountMsat, expiresAt, closedChannels: ['old:0'],
      };
      assert.equal(journal.beginCompensation(approval).executionAuthorized, true);
      return approval;
    },
    read(approval, other, channels = { closed: ['old:0'] }) {
      lookup = typeof channels === 'function' ? channels : withChannels(other, channels);
      // The journal knows everything else.
      return reader.observePayout({ orderId: approval.orderId, payoutId: approval.payoutId });
    },
    observe(...answers) { return this.read(...answers).status; },
    failFirstIsKnown(approval, preimage) {
      for (const time of [expiresAt, invoiceClosedAt]) {
        now = time;
        assert.equal(this.observe(approval, answer(preimage, 'FAILED')), 'payout-partly-paid');
      }
    },
    /** Let the reader see the failure once, long enough before its invoice closes. */
    failFirst(approval, preimage) {
      now = expiresAt;
      assert.equal(this.observe(approval, answer(preimage, 'FAILED')), 'payout-failed-waiting');
      now = invoiceClosedAt;
    },
    owed: () => readReconciliation(path).paymentLiabilities.amountMsat,
    paid: () => readReconciliation(path).compensationPaid.amountMsat,
  };
}

const part = (status, amount) => ({ status, route: { total_amt_msat: String(amount + 7), total_fees_msat: '7' } });
function answer(preimage, status, fields = {}, envelope = {}) {
  const payment = {
    payment_hash: sha256(preimage), value_msat: String(amountMsat), status, failure_reason: 'FAILURE_REASON_NONE',
    payment_preimage: status === 'SUCCEEDED' ? preimage : noPreimage, htlcs: [part(status, amountMsat)], ...fields,
  };
  return () => ({ network, issuer: receiver, payment, ...envelope });
}

test('only the status decides whether a refund was paid', (t) => {
  const f = claim(t, 'status');
  const preimage = 'fb'.repeat(32);
  const approval = f.approve(1, preimage);
  const timeout = { failure_reason: 'FAILURE_REASON_TIMEOUT' };
  for (const status of ['INITIATED', 'IN_FLIGHT']) {
    assert.equal(f.observe(approval, answer(preimage, status, timeout)), 'payout-in-flight');
    assert.equal(f.journal.readCompensation(orderId).payoutReceiptId, null);
  }
  for (const attempt of ['first', 'repeated']) {
    assert.equal(f.observe(approval, answer(preimage, 'SUCCEEDED', timeout)), 'payout-confirmed', attempt);
  }
  assert.deepEqual([f.owed(), f.paid()], ['0', '12000']);
});

test('a refund that LND does not know stays open', (t) => {
  const f = claim(t, 'unknown');
  // This hash has both characters that a path cannot carry. LND refuses the request without the padding at the end.
  const preimage = '3'.padStart(64, '0');
  const approval = f.approve(1, preimage);
  const lookups = [];
  assert.equal(f.observe(approval, (lookup) => { lookups.push(lookup); return null; }), 'payout-unknown');
  const text = Buffer.from(sha256(preimage), 'hex').toString('base64');
  assert.ok(text.includes('+') && text.includes('/') && text.endsWith('='), text);
  assert.deepEqual(lookups, [{ method: 'GET', path: `/v2/router/track/${text.replaceAll('+', '-').replaceAll('/', '_')}` }]);
  assert.equal(f.observe(approval, () => { throw new Error('refused'); }), 'unavailable');
  assert.equal(f.journal.readCompensation(orderId).payoutId, approval.payoutId);
  assert.throws(() => f.observe({ ...approval, payoutId: 'fixture-other-payout' }, () => null), /must name the payment hash/);
  // Not even after the invoice expired, because a paid refund that was deleted from LND looks the same.
  f.time(invoiceClosedAt);
  assert.equal(f.observe(approval, () => null), 'payout-unknown');
  assert.equal(f.journal.readCompensation(orderId).payoutId, approval.payoutId);
});

test('an answer that does not fit the approved refund changes nothing', (t) => {
  const f = claim(t, 'mismatch');
  const preimage = 'fb'.repeat(32);
  const approval = f.approve(1, preimage);
  f.failFirst(approval, preimage);
  for (const response of [
    answer(preimage, 'FAILED', { value_msat: '11999' }),
    answer(preimage, 'SUCCEEDED', { payment_hash: 'c3'.repeat(32) }),
    answer(preimage, 'SUCCEEDED', { value_msat: '11999' }),
    ...[undefined, '', amountMsat].map((value_msat) => answer(preimage, 'SUCCEEDED', { value_msat })),
    ...[undefined, [{ status: 'SUCCEEDED' }], [{ status: 'SUCCEEDED', route: { total_amt_msat: '12000' } }]].map((htlcs) =>
      answer(preimage, 'SUCCEEDED', { htlcs })),
    // An empty fee is not a fee of 0. Otherwise this refund would look complete, although 5 msat are missing.
    ...['', null, undefined, '-7', '07', 7, '12002'].map((total_fees_msat) => answer(preimage, 'SUCCEEDED', {
      htlcs: [{ status: 'SUCCEEDED', route: { total_amt_msat: '12002', total_fees_msat } }],
    })),
    ...['', amountMsat].map((total_amt_msat) => answer(preimage, 'SUCCEEDED', {
      htlcs: [part('SUCCEEDED', amountMsat), { status: 'SUCCEEDED', route: { total_amt_msat, total_fees_msat: '0' } }],
    })),
    answer(preimage, 'SUCCEEDED', { payment_preimage: noPreimage }),
    answer(preimage, 'SUCCEEDED', { payment_preimage: undefined }),
    ...['SUCCEEDED', 'IN_FLIGHT'].flatMap((status) => [
      answer(preimage, status, {}, { network: 'fixture-other-network' }),
      answer(preimage, status, {}, { issuer: 'fixture-other-provider' }),
    ]),
    answer(preimage, 'UNKNOWN'),
    () => ({ network, issuer: receiver }),
  ]) assert.equal(f.observe(approval, response), 'invalid-observation');
  assert.equal(f.journal.readCompensation(orderId).payoutReceiptId, null);
  assert.deepEqual([f.owed(), f.paid()], ['12000', '0']);
});

test('a refund that lost a part is not confirmed', (t) => {
  const f = claim(t, 'partial');
  const preimage = 'fb'.repeat(32);
  const approval = f.approve(1, preimage);
  const parts = (...htlcs) => f.observe(approval, answer(preimage, 'SUCCEEDED', { htlcs }));
  assert.equal(parts(part('SUCCEEDED', 7_000), part('FAILED', 5_000)), 'payout-partly-paid');
  assert.equal(parts(), 'payout-partly-paid');
  // The routing fees did not reach the customer.
  assert.equal(parts(part('SUCCEEDED', 11_995), part('FAILED', 5)), 'payout-partly-paid');
  assert.deepEqual([f.owed(), f.paid(), f.journal.readCompensation(orderId).payoutReceiptId], ['12000', '0', null]);
  // The customer confirms what arrived. The rest is refunded with a new approval.
  const seen = answer(preimage, 'SUCCEEDED', { htlcs: [part('SUCCEEDED', 7_000)] });
  const { collectedMsat, receiptId, recordedMsat } = f.read(approval, seen);
  assert.deepEqual([collectedMsat, recordedMsat], [7_000, undefined]);
  f.journal.recordPartialPayout(orderId, { payoutId: approval.payoutId, receiptId, collectedMsat, decisionId: 'fixture-payout-decision' });
  assert.deepEqual([f.owed(), f.paid()], ['5000', '7000']);
  assert.equal(f.journal.readPayoutStatus(orderId, approval.payoutId).refundInvoice.paymentRequest, null);
  // From now on the operator's word counts, whatever LND says. Only a refund that is sent again is a conflict.
  f.failFirstIsKnown(approval, preimage);
  const { status: again, ...amounts } = f.read(approval, answer(preimage, 'SUCCEEDED'));
  assert.deepEqual([again, amounts.recordedMsat, amounts.collectedMsat], ['payout-partly-paid', 7_000, 12_000]);
  assert.deepEqual([f.owed(), f.paid()], ['5000', '7000']);
  assert.equal(f.observe(approval, answer(preimage, 'IN_FLIGHT')), 'payout-conflict');
  // That also holds if the operator learned that nothing arrived.
  const decide = (amount, decisionId) =>
    f.journal.recordPartialPayout(orderId, { payoutId: approval.payoutId, receiptId, collectedMsat: amount, decisionId });
  f.time(invoiceClosedAt - 1);
  assert.throws(() => decide(0, 'fixture-payout-nothing'), /can still be paid/);
  f.time(invoiceClosedAt);
  decide(0, 'fixture-payout-nothing');
  for (const [response, arrived] of [[seen, 7_000], [answer(preimage, 'SUCCEEDED'), 12_000]]) {
    const nothing = f.read(approval, response);
    assert.deepEqual([nothing.status, nothing.recordedMsat, nothing.collectedMsat, f.owed(), f.paid()], ['payout-partly-paid', 0, arrived, '12000', '0']);
  }
  assert.equal(f.observe(approval, answer(preimage, 'FAILED')), 'payout-failed-waiting');
  decide(7_000, 'fixture-payout-after-all');
  const second = 'fc'.repeat(32);
  const rest = f.approve(2, second, { amountMsat: 5_000 });
  const paid = { value_msat: '5000', htlcs: [part('FAILED', 5_000), part('SUCCEEDED', 2_000), part('SUCCEEDED', 3_000)] };
  assert.equal(f.observe(rest, answer(second, 'SUCCEEDED', paid)), 'payout-confirmed');
  assert.equal(f.observe(rest, answer(second, 'IN_FLIGHT', { value_msat: '5000' })), 'payout-in-flight');
  assert.deepEqual([f.owed(), f.paid()], ['0', '12000']);
});

test('a refund that arrived although it was recorded as failed can be recorded until another one is approved', (t) => {
  const f = claim(t, 'arrived');
  const [first, second] = ['fb'.repeat(32), 'fc'.repeat(32)];
  const refused = f.approve(1, first);
  f.failFirst(refused, first);
  assert.equal(f.observe(refused, answer(first, 'FAILED')), 'payout-failed');
  const partly = answer(first, 'SUCCEEDED', { htlcs: [part('SUCCEEDED', 7_000)] });
  assert.equal(f.observe(refused, partly), 'payout-partly-paid');
  f.journal.recordLaterPayment(orderId, { paymentId, network, receiver, collectedMsat: amountMsat + 1_000 });
  assert.equal(f.observe(refused, answer(first, 'SUCCEEDED')), 'payout-confirmed');
  // Recorded parts that add up to the whole refund are reported like any other paid refund.
  const again = f.approve(2, second, { reason: 'paid-again', amountMsat: 1_000 });
  const small = (status, amount) => answer(second, status, { value_msat: '1000', htlcs: [part(status, amount)] });
  for (const [collectedMsat, decisionId] of [[400, 'fixture-small'], [1_000, 'fixture-small-rest']]) {
    f.journal.recordPartialPayout(orderId, { payoutId: again.payoutId, receiptId: lndFixturePaymentId(second), collectedMsat, decisionId });
  }
  assert.deepEqual([f.observe(again, small('SUCCEEDED', 400)), f.owed(), f.paid()], ['payout-confirmed', '0', '13000']);
});

test('a refund of a later payment goes through the same reader', (t) => {
  const f = claim(t, 'again');
  const [first, second] = ['fb'.repeat(32), 'fc'.repeat(32)];
  const own = f.approve(1, first);
  f.journal.recordLaterPayment(orderId, { paymentId, network, receiver, collectedMsat: 2 * amountMsat });
  const again = f.approve(2, second, { reason: 'paid-again' });
  const open = () => f.openRefunds().map(({ payoutId }) => payoutId).sort();
  assert.deepEqual(open(), [own.payoutId, again.payoutId].sort());
  const text = (refund) => f.journal.readPayoutStatus(orderId, refund.payoutId).refundInvoice.paymentRequest;
  assert.equal(f.observe(again, answer(second, 'FAILED')), 'payout-failed-waiting');
  assert.deepEqual([own, again].map(text), ['lnbcrt1fixture1', null]);
  assert.equal(f.observe(own, answer(first, 'FAILED')), 'payout-failed-waiting');
  const kept = f.journal.readPayoutStatus(orderId, own.payoutId);
  assert.equal(f.observe(again, answer(second, 'IN_FLIGHT')), 'payout-in-flight');
  assert.equal(f.observe(again, answer(second, 'SUCCEEDED')), 'payout-confirmed');
  // The outcome of one refund changes nothing about the other one.
  assert.equal(kept.refundInvoice.failedSince, 11_500);
  assert.deepEqual(f.journal.readPayoutStatus(orderId, own.payoutId), kept);
  assert.deepEqual(open(), [own.payoutId]);
  assert.deepEqual([f.owed(), f.paid()], ['12000', '12000']);
  assert.equal(f.observe(own, answer(first, 'SUCCEEDED')), 'payout-confirmed');
  assert.deepEqual([f.owed(), f.paid()], ['0', '24000']);
});

test('a failed refund opens the claim only when its invoice can no longer be paid', (t) => {
  const f = claim(t, 'failed');
  const [first, second] = ['fb'.repeat(32), 'fc'.repeat(32)];
  const refused = f.approve(1, first);
  for (const now of [11_500, expiresAt, invoiceClosedAt - 1]) {
    f.time(now);
    assert.equal(f.observe(refused, answer(first, 'FAILED')), 'payout-failed-waiting');
    assert.throws(() => f.approve(2, second), /conflicts with the original payout/);
  }
  // The answer is from before the invoice closed, although it is handled later.
  assert.equal(f.observe(refused, () => { f.time(invoiceClosedAt); return answer(first, 'FAILED')(); }), 'payout-failed-waiting');
  // LND can report a failure before it lists the closed channel. So the failure has to stand for a minute, and from the
  // beginning if the refund was on its way again.
  const failsAt = (now, status) => { f.time(now); assert.equal(f.observe(refused, answer(first, 'FAILED')), status, String(now)); };
  assert.equal(f.observe(refused, answer(first, 'IN_FLIGHT')), 'payout-in-flight');
  failsAt(invoiceClosedAt, 'payout-failed-waiting');
  failsAt(invoiceClosedAt + 59_999, 'payout-failed-waiting');
  assert.equal(f.observe(refused, answer(first, 'IN_FLIGHT')), 'payout-in-flight');
  failsAt(invoiceClosedAt + 60_000, 'payout-failed-waiting');
  failsAt(invoiceClosedAt + 119_999, 'payout-failed-waiting');
  f.time(invoiceClosedAt + 120_000);
  for (const attempt of ['first', 'repeated']) assert.equal(f.observe(refused, answer(first, 'FAILED')), 'payout-failed', attempt);
  assert.equal(f.journal.readCompensation(orderId), null);
  // A refund that nobody approved is an error of the caller.
  const unapproved = { ...refused, payoutId: lndFixturePaymentId(sha256(second)) };
  for (const lookup of [answer(second, 'SUCCEEDED'), () => null]) assert.throws(() => f.observe(unapproved, lookup), /never approved/);
  // Somebody sent the failed refund again. The money is gone, so the claim is closed.
  assert.equal(f.observe(refused, answer(first, 'SUCCEEDED')), 'payout-confirmed');
  assert.throws(() => f.approve(2, second), /conflicts with the original payout/);
  assert.deepEqual([f.owed(), f.paid()], ['0', '12000']);
  // LND forgot that it was paid and now reports a failure.
  failsAt(invoiceClosedAt + 130_000, 'payout-failed-waiting');
  failsAt(invoiceClosedAt + 190_000, 'payout-conflict');
  assert.deepEqual([f.owed(), f.paid()], ['0', '12000']);
});

test('a restart loses nothing that an open refund needs', (t) => {
  const f = claim(t, 'restart');
  const [first, second] = ['fb'.repeat(32), 'fc'.repeat(32)];
  const refund = f.approve(1, first);
  const { refundInvoice, payoutId } = refund;
  const known = (id = payoutId) => f.journal.readPayoutStatus(orderId, id);
  f.restart();
  // The process stopped before it could send the refund. The journal names the refund and still has its invoice.
  assert.deepEqual(f.openRefunds(), [{ orderId, payoutId }]);
  const { paymentRequest, closedChannels } = refundInvoice;
  const { approvalId, refundInvoice: kept } = known();
  assert.deepEqual([approvalId, kept], [refund.approvalId, { paymentRequest, expiresAt, closedChannels, failedSince: null }]);
  for (const attempt of ['first', 'repeated']) assert.equal(f.observe(refund, () => null), 'payout-unknown', attempt);
  assert.equal(known().refundInvoice.paymentRequest, paymentRequest);
  // An approval that is repeated keeps the first invoice and the channels that were closed at its check.
  assert.equal(f.journal.beginCompensation({ ...refund, refundInvoice: { ...refundInvoice, closedChannels: ['old:0', 'new:1'] } }).executionAuthorized, false);
  assert.deepEqual(known().refundInvoice.closedChannels, ['old:0']);
  const repeat = (fields) => f.journal.beginCompensation({ ...refund, refundInvoice: { ...refundInvoice, ...fields } });
  for (const fields of [{ paymentRequest: 'lnbcrt1other' }, { expiresAt: expiresAt + 1 }]) assert.throws(() => repeat(fields), /another invoice/);
  // A new process for every look still gets further, because the journal keeps when the failure was first seen.
  const failsAt = (now, status) => { f.restart(); f.time(now); assert.equal(f.observe(refund, answer(first, 'FAILED')), status, String(now)); };
  failsAt(expiresAt + 30_000, 'payout-failed-waiting');
  failsAt(expiresAt + 89_999, 'payout-failed-waiting');
  // A clock that was far ahead must not hold the claim until then.
  assert.equal(f.observe(refund, answer(first, 'IN_FLIGHT')), 'payout-in-flight');
  assert.equal(known().refundInvoice.failedSince, null);
  for (const wrong of ['1', -1, 1.5]) assert.throws(() => f.journal.notePayoutSeen(payoutId, wrong), /failedAt/);
  assert.equal(f.journal.notePayoutSeen(payoutId, 9_000_000_000_000), 9_000_000_000_000);
  failsAt(100_000, 'payout-failed-waiting');
  assert.equal(f.journal.notePayoutSeen(payoutId, 100_001), 100_000);
  // The journal decides by its own clock, so a reader whose clock runs ahead has to wait for it.
  f.readerAhead(60_001);
  assert.equal(f.journal.notePayoutSeen(payoutId, 1), 1);
  failsAt(invoiceClosedAt - 1, 'payout-failed-waiting');
  f.readerAhead(0);
  f.journal.notePayoutSeen(payoutId);
  f.journal.notePayoutSeen(payoutId, 100_000);
  failsAt(159_999, 'payout-failed-waiting');
  failsAt(160_000, 'payout-failed');
  assert.deepEqual(f.openRefunds(), []);
  const next = f.approve(2, second);
  assert.equal(f.observe(next, answer(second, 'SUCCEEDED')), 'payout-confirmed');
  assert.deepEqual(f.openRefunds(), []);
  assert.equal(f.journal.beginCompensation(next).executionAuthorized, false);
  assert.deepEqual([f.owed(), f.paid()], ['0', '12000']);
});

test('nobody can send a refund again from the journal once LND knew it', (t) => {
  const preimage = 'fb'.repeat(32);
  const lost = answer(preimage, 'SUCCEEDED', { htlcs: [part('SUCCEEDED', 7_000)] });
  // As long as a real one, because SQLite overwrites the place of a short text by chance.
  const paymentRequest = `lnbcrt1${'fixture'.repeat(45)}`;
  for (const [name, seen, status] of [
    ['way', answer(preimage, 'IN_FLIGHT'), 'payout-in-flight'], ['failure', answer(preimage, 'FAILED'), 'payout-failed-waiting'],
    ['part', lost, 'payout-partly-paid'],
  ]) {
    const f = claim(t, `seen-${name}`);
    const payoutId = lndFixturePaymentId(sha256(preimage));
    const refund = f.approve(1, preimage, { refundInvoice: { payoutId, paymentRequest, amountMsat, expiresAt, closedChannels: ['old:0'] } });
    const text = () => f.journal.readPayoutStatus(orderId, refund.payoutId).refundInvoice.paymentRequest;
    const inFile = () => readFileSync(f.path, 'latin1').includes('fixturefixture');
    assert.deepEqual([f.observe(refund, answer(preimage, 'IN_FLIGHT', {}, { issuer: 'fixture-other-provider' })), text(), inFile()],
      ['invalid-observation', paymentRequest, true]);
    assert.deepEqual([f.observe(refund, seen), text(), inFile()], [status, null, false]);
    // LND lost the payment. Sent again it would fail, because the customer's node refuses a paid invoice. That must not open the claim.
    f.restart();
    f.time(invoiceClosedAt);
    assert.equal(f.observe(refund, () => null), 'payout-forgotten');
    assert.equal(f.journal.beginCompensation(refund).executionAuthorized, false);
    assert.deepEqual([text(), f.openRefunds().length, f.owed()], [null, 1, '12000']);
  }
  // One process asked LND before another one sent the refund and saw it there. That is not forgotten.
  const g = claim(t, 'seen-race');
  const sent = g.approve(1, preimage);
  assert.equal(g.observe(sent, () => {
    assert.equal(g.observe(sent, answer(preimage, 'IN_FLIGHT')), 'payout-in-flight');
    return null;
  }), 'payout-unknown');
  assert.equal(g.observe(sent, () => null), 'payout-forgotten');

  // An outcome that an operator records by hand removes the text of that refund alone.
  const f = claim(t, 'seen-never');
  const [never, later, last] = ['fb', 'fc', 'fd'].map((byte) => byte.repeat(32));
  const texts = (...refunds) => refunds.map(({ payoutId }) => f.journal.readPayoutStatus(orderId, payoutId).refundInvoice.paymentRequest);
  const own = f.approve(1, never);
  f.journal.recordLaterPayment(orderId, { paymentId, network, receiver, collectedMsat: 2 * amountMsat });
  const again = f.approve(2, later, { reason: 'paid-again' });
  // Without the journal's refusal an operator could approve another refund while this one can still be paid.
  f.time(invoiceClosedAt - 1);
  assert.throws(() => f.journal.observeCompensation(orderId, { ...own, state: 'failed' }), /can still be paid/);
  assert.deepEqual(texts(own), ['lnbcrt1fixture1']);
  f.time(invoiceClosedAt);
  f.journal.observeCompensation(orderId, { ...own, state: 'failed' });
  assert.deepEqual(texts(own, again), [null, 'lnbcrt1fixture2']);
  // It was never sent, so LND has not forgotten it.
  assert.equal(f.observe(own, () => null), 'payout-unknown');
  const next = f.approve(3, last);
  f.journal.observeCompensation(orderId, { ...next, state: 'confirmed', receiptId: lndFixturePaymentId(last) });
  assert.deepEqual(texts(next, again), [null, 'lnbcrt1fixture2']);
  f.journal.recordPartialPayout(orderId, {
    payoutId: again.payoutId, receiptId: lndFixturePaymentId(later), collectedMsat: 5_000, decisionId: 'fixture-seen-decision',
  });
  assert.deepEqual(texts(again), [null]);
});

test('an approval takes only an invoice that fits it, and an older one can get its invoice later', (t) => {
  const f = claim(t, 'invoice');
  const [first, second] = ['fb'.repeat(32), 'fc'.repeat(32)];
  const [payoutId, olderId] = [first, second].map((preimage) => lndFixturePaymentId(sha256(preimage)));
  const good = { payoutId, paymentRequest: 'lnbcrt1fixture', amountMsat, expiresAt, closedChannels: ['old:0'] };
  for (const [fields, message] of [
    // The reader would look for one payment while LND pays another one.
    [{ payoutId: olderId }, /belongs to another payout/], [{ payoutId: undefined }, /belongs to another payout/],
    // What is owed can change between the check of an invoice and its approval.
    [{ amountMsat: amountMsat + 1 }, /asks for another amount/], [{ amountMsat: undefined }, /asks for another amount/],
    ...[undefined, '20000', 20, 11_500].map((wrong) => [{ expiresAt: wrong }, /in milliseconds/]),
    [{ expiresAt: 11_501 + 90_000_000 }, /lives too long/],
    ...[undefined, 'old:0', [null]].map((wrong) => [{ closedChannels: wrong }, /closed before the refund/]),
    ...[undefined, '', 'LNBCRT1FIXTURE', 'lnbc1/../../channels', `lnbc${'1'.repeat(7_086)}`].map((wrong) => [{ paymentRequest: wrong }, /text of the refund invoice/]),
  ]) {
    assert.throws(() => f.approve(1, first, { refundInvoice: { ...good, ...fields } }), message, JSON.stringify(fields).slice(0, 80));
    assert.equal(f.journal.readCompensation(orderId), null);
  }
  // Without an invoice only a success can be recorded.
  const { refundInvoice: _, ...approval } = f.approve(1, first, { refundInvoice: { ...good, paymentRequest: `lnbc${'1'.repeat(7_085)}` } });
  f.time(invoiceClosedAt);
  f.journal.observeCompensation(orderId, { ...approval, state: 'failed' });
  const bare = { ...approval, approvalId: 'fixture-payout-approval-bare', payoutId: lndFixturePaymentId(sha256('fe'.repeat(32))) };
  f.journal.beginCompensation(bare);
  f.journal.observeCompensation(orderId, { ...bare, state: 'failed' });
  const older = { ...approval, approvalId: 'fixture-payout-approval-old', destination: 'fixture-payout-destination-old', payoutId: olderId };
  assert.equal(f.journal.beginCompensation(older).executionAuthorized, true);
  assert.equal(f.journal.readPayoutStatus(orderId, older.payoutId).refundInvoice, null);
  f.time(invoiceClosedAt);
  const failed = answer(second, 'FAILED');
  assert.equal(f.observe(older, failed), 'refund-invoice-missing');
  assert.equal(f.observe(older, answer(second, 'IN_FLIGHT')), 'payout-in-flight');
  // Without an invoice nobody noted that LND knew this refund.
  assert.equal(f.observe(older, () => null), 'payout-unknown');
  // Nobody knows any more which channels were closed before it was sent, so each of them counts.
  assert.throws(() => f.journal.beginCompensation({ ...older, refundInvoice: { ...good, payoutId: olderId } }), /must name no closed channels/);
  const decoded = { payment_hash: sha256(second), num_msat: '12000', timestamp: '10', expiry: '10', features: { 9: {} } };
  const read = (fields, paymentRequest = 'LNBCRT1OLDER') => readLndFixtureRefundInvoice({
    paymentRequest, readFixtureLookup: ({ path }) => {
      assert.equal(path, '/v1/payreq/lnbcrt1older');
      return fields && { network, issuer: receiver, decoded: { ...decoded, ...fields } };
    },
  });
  assert.deepEqual([read(null).status, read({ expiry: undefined }).status, read({}, 'lnbc1/..').status], ['refund-invoice-invalid', 'invalid-observation', 'refund-invoice-invalid']);
  // With an expiry of 0 the claim would open while the refund can still be paid.
  assert.equal(read({ expiry: '' }).status, 'invalid-observation');
  assert.equal(readLndFixtureRefundInvoice({ paymentRequest: 'lnbc1', readFixtureLookup: () => { throw new Error('refused'); } }).status, 'unavailable');
  // An invoice of another refund for the same amount is refused.
  assert.throws(() => f.journal.beginCompensation({ ...older, refundInvoice: read({ payment_hash: sha256(first) }).refundInvoice }), /belongs to another payout/);
  const { status, ...invoice } = read({});
  assert.deepEqual([status, invoice], ['refund-decoded', {
    payoutId: olderId, refundInvoice: { payoutId: olderId, paymentRequest: 'lnbcrt1older', amountMsat, expiresAt, closedChannels: [] },
  }]);
  assert.equal(f.journal.beginCompensation({ ...older, ...invoice }).executionAuthorized, false);
  assert.equal(f.observe(older, failed), 'payout-failed-waiting');
  f.time(invoiceClosedAt + 60_000);
  assert.equal(f.observe(older, failed), 'payout-failed-channel-closed');
  assert.equal(f.observe(older, failed, {}), 'payout-failed');
  // A refund that was paid needs no invoice any more.
  const paid = { ...older, approvalId: 'fixture-payout-approval-paid', payoutId: lndFixturePaymentId(sha256('fd'.repeat(32))) };
  f.journal.beginCompensation(paid);
  assert.equal(f.observe(paid, answer('fd'.repeat(32), 'SUCCEEDED')), 'payout-confirmed');
  assert.equal(f.journal.beginCompensation({ ...paid, refundInvoice: { ...good, payoutId: paid.payoutId } }).executionAuthorized, false);
  assert.equal(f.journal.readPayoutStatus(orderId, paid.payoutId).refundInvoice, null);
  // A refund with a known outcome needs none for its answer either.
  assert.equal(f.observe(paid, answer('fd'.repeat(32), 'FAILED')), 'payout-conflict');
  assert.equal(f.observe(bare, answer('fe'.repeat(32), 'FAILED')), 'payout-failed');
  assert.equal(Object.hasOwn(readReconciliation(f.path), 'openRefunds'), false);
});

test('a refund that was paid beside another one is reported as a conflict', (t) => {
  const f = claim(t, 'twice');
  const [first, second] = ['fb'.repeat(32), 'fc'.repeat(32)];
  const refused = f.approve(1, first);
  f.failFirst(refused, first);
  assert.equal(f.observe(refused, answer(first, 'FAILED')), 'payout-failed');
  assert.equal(f.observe(refused, answer(first, 'IN_FLIGHT')), 'payout-conflict');
  const next = f.approve(2, second);
  assert.equal(f.observe(refused, answer(first, 'IN_FLIGHT')), 'payout-conflict');
  // A part of the first refund is a conflict as well, because the second one was approved in full.
  const partly = { htlcs: [part('SUCCEEDED', 7_000)] };
  assert.equal(f.observe(refused, answer(first, 'SUCCEEDED', partly)), 'payout-conflict');
  for (const [refund, preimage, status] of [
    [refused, first, 'payout-conflict'], [next, second, 'payout-confirmed'], [refused, first, 'payout-conflict'],
  ]) assert.equal(f.observe(refund, answer(preimage, 'SUCCEEDED')), status);
  assert.equal(f.observe(refused, answer(first, 'SUCCEEDED', partly)), 'payout-conflict');
  // An operator confirmed the second one, although LND knows only a part of it.
  assert.equal(f.observe(next, answer(second, 'SUCCEEDED', partly)), 'payout-confirmed');
  assert.deepEqual([f.owed(), f.paid()], ['0', '12000']);
});

test('a failure is left to the operator when a channel closed after the check of the invoice', (t) => {
  const f = claim(t, 'channel');
  const preimage = 'fb'.repeat(32);
  const approval = f.approve(1, preimage);
  const failed = answer(preimage, 'FAILED');
  f.failFirst(approval, preimage);
  for (const channels of [{ waiting: ['new:1'] }, { forced: ['new:1'] }, { closed: ['old:0', 'new:1'] }, { waiting: ['old:0'], closed: ['new:0'] }]) {
    assert.equal(f.observe(approval, failed, channels), 'payout-failed-channel-closed');
  }
  const broken = (change) => (lookup) => {
    const response = withChannels(failed)(lookup);
    return lookup.path.startsWith('/v1/channels') ? change(response) : response;
  };
  for (const change of [() => null, ({ pending, closed }) => ({ pending, closed }), (response) => ({ ...response, pending: {} }),
    (response) => ({ ...response, closed: { channels: [{}] } })]) {
    assert.equal(f.observe(approval, null, broken(change)), 'invalid-observation');
  }
  assert.equal(f.observe(approval, null, broken(() => { throw new Error('refused'); })), 'unavailable');
  // The channel moves from the pending list to the closed one between the two lookups.
  let asked = 0;
  const moving = (lookup) => {
    if (!lookup.path.startsWith('/v1/channels')) return failed(lookup);
    asked += 1;
    return withChannels(failed, asked === 1 ? { waiting: ['new:1'] } : { closed: ['new:1'] })(lookup);
  };
  assert.equal(f.observe(approval, null, moving), 'payout-failed-channel-closed');
  assert.equal(f.journal.readCompensation(orderId).payoutId, approval.payoutId);
  // Without a new one the failure counts, wherever the old one is listed.
  assert.equal(f.observe(approval, failed, { forced: ['old:0'] }), 'payout-failed');
});

test('what an operator decides while the reader handles its answer stays', (t) => {
  const [preimage, second] = ['fb'.repeat(32), 'fc'.repeat(32)];
  const receipt = lndFixturePaymentId(preimage);
  for (const [name, status, amounts, expected, owed, { receiptId = receipt, approvesNext = false } = {}] of [
    ['part', 'SUCCEEDED', [7_000], ['payout-partly-paid', 7_000, amountMsat], '5000'],
    ['nothing', 'SUCCEEDED', [7_000, 0], ['payout-partly-paid', 0, amountMsat], '12000'],
    ['failure', 'FAILED', [7_000], ['payout-partly-paid', 7_000, 0], '5000'],
    // Another receipt than the one of LND does not stop the reader.
    ['all', 'SUCCEEDED', [7_000, amountMsat], ['payout-confirmed', amountMsat, amountMsat], '0', { receiptId: 'fixture-other-receipt' }],
    // The rest is already on its way with another refund, so the customer may be paid twice.
    ['next', 'SUCCEEDED', [7_000], ['payout-conflict', 7_000, amountMsat], '5000', { approvesNext: true }],
  ]) {
    const f = claim(t, `decided-${name}`);
    const refund = f.approve(1, preimage);
    f.failFirst(refund, preimage);
    // The operator writes over another connection, after this reader has looked at the refund and before it records its answer.
    const operator = reopenJournal(f.path, { clock: () => invoiceClosedAt });
    t.after(() => operator.close());
    let next;
    const decide = () => {
      for (const [number, collectedMsat] of amounts.entries()) {
        operator.recordPartialPayout(orderId, { payoutId: refund.payoutId, receiptId, collectedMsat, decisionId: `fixture-decision-${number}` });
      }
      if (approvesNext) next = f.approve(2, second, { amountMsat: 5_000 });
    };
    const journal = {
      readPayoutStatus: (...payout) => f.journal.readPayoutStatus(...payout),
      notePayoutSeen: (...seen) => f.journal.notePayoutSeen(...seen),
      observeCompensation(...observation) {
        decide();
        return f.journal.observeCompensation(...observation);
      },
    };
    const late = createLndFixturePayoutObserver({
      journal, clock: () => invoiceClosedAt, readFixtureLookup: withChannels(answer(preimage, status), { closed: ['old:0'] }),
    });
    const { status: told, recordedMsat, collectedMsat } = late.observePayout({ orderId, payoutId: refund.payoutId });
    assert.deepEqual([told, recordedMsat, collectedMsat, f.owed()], [...expected, owed], name);
    // The next look tells the same, also if the invoice asked for another amount than was approved.
    const again = (fields) => {
      const look = f.read(refund, answer(preimage, status, fields));
      return [look.status, look.recordedMsat, look.collectedMsat];
    };
    for (const fields of [{}, { value_msat: '11999' }]) assert.deepEqual(again(fields), expected, name);
    // The operator compares the two amounts. An answer without a clear one must not look like the same.
    for (const htlcs of [undefined, [{ status: 'SUCCEEDED', route: {} }]]) {
      assert.deepEqual(again({ htlcs }), ['invalid-observation', undefined, undefined], name);
    }
    if (next) {
      const paid = { value_msat: '5000', htlcs: [part('SUCCEEDED', 5_000)] };
      assert.equal(f.observe(next, answer(second, 'SUCCEEDED', paid)), 'payout-confirmed');
      assert.deepEqual(again({}), expected);
    }
    assert.equal(f.owed(), next ? '0' : owed, name);
  }
});

/** A reader on a ledger in memory that holds one approved refund. The changes replace what the ledger answers. */
function onSmallLedger(preimage, changes = {}) {
  const payout = {
    status: 'open', amountMsat, paymentId, destination: 'customer',
    refundInvoice: { paymentRequest: 'lnbcrt1fixture', expiresAt, closedChannels: ['old:0'], failedSince: null, ...changes.invoice },
  };
  const ledger = {
    readPayoutStatus: () => structuredClone(payout),
    notePayoutSeen(_, failedAt = null) {
      Object.assign(payout.refundInvoice, { paymentRequest: null, failedSince: failedAt });
      return failedAt;
    },
    observeCompensation(_, { payoutId, state, receiptId }) {
      if (payout.status === 'paid' && state === 'failed') throw new PayoutConflictError();
      payout.status = state === 'confirmed' ? 'paid' : 'failed';
      return { payoutId, payoutReceiptId: receiptId, failed: state === 'failed' };
    },
    ...changes.calls,
  };
  let [now, lookup] = [0];
  const reader = createLndFixturePayoutObserver({ journal: ledger, clock: () => now, readFixtureLookup: (request) => lookup(request) });
  return {
    payout,
    look(at, status, fields, channels = { closed: ['old:0'] }) {
      now = at;
      lookup = withChannels(status === null ? () => null : answer(preimage, status, fields), channels);
      return reader.observePayout({ orderId, payoutId: lndFixturePaymentId(sha256(preimage)) }).status;
    },
  };
}

test('the reader needs no journal, only a ledger that answers three calls', () => {
  const failed = onSmallLedger('fb'.repeat(32));
  for (const [at, status, expected, channels] of [
    [11_500, null, 'payout-unknown'], [11_500, 'IN_FLIGHT', 'payout-in-flight'], [11_500, null, 'payout-forgotten'],
    [11_500, 'FAILED', 'payout-failed-waiting'], [invoiceClosedAt - 1, 'FAILED', 'payout-failed-waiting'],
    // A new attempt starts the minute again.
    [invoiceClosedAt, 'IN_FLIGHT', 'payout-in-flight'], [invoiceClosedAt + 1, 'FAILED', 'payout-failed-waiting'],
    [invoiceClosedAt + 60_001, 'FAILED', 'payout-failed-channel-closed', { closed: ['old:0', 'new:0'] }],
    [invoiceClosedAt + 60_001, 'FAILED', 'payout-failed'],
  ]) assert.equal(failed.look(at, status, {}, channels), expected, `${at} ${status}`);
  assert.equal(failed.payout.status, 'failed');
  const paid = onSmallLedger('fc'.repeat(32));
  assert.deepEqual([paid.look(11_500, 'SUCCEEDED'), paid.look(expiresAt, 'FAILED'), paid.look(invoiceClosedAt, 'FAILED')],
    ['payout-confirmed', 'payout-failed-waiting', 'payout-conflict']);
  // A former refund paid more than can still be recorded, so a part of its claim was paid twice. A ledger that does not say how
  // much that is must not hide it.
  const former = (status, recorded, recordableMsat, htlcs) => {
    const { payout, look } = onSmallLedger('fd'.repeat(32));
    Object.assign(payout, { status, decided: recorded > 0, collectedMsat: recorded, recordableMsat });
    return look(invoiceClosedAt, 'SUCCEEDED', { htlcs });
  };
  for (const [recordableMsat, expected] of [[2_000, 'payout-partly-paid'], [1_999, 'payout-conflict'], [undefined, 'payout-conflict']]) {
    for (const [status, recorded] of [['failed', 0], ['partly-paid', 5_000]]) {
      assert.equal(former(status, recorded, recordableMsat, [part('SUCCEEDED', recorded + 2_000)]), expected, status);
    }
  }
  // The customer released the preimage, so this is no failure even if LND names no part that succeeded.
  assert.deepEqual([former('failed', 0, 0, []), former('failed', 0, 1, [])], ['payout-conflict', 'payout-partly-paid']);
  // Everything that somebody has to read beside the reader itself.
  const modules = new Set();
  const visit = (url) => {
    if (modules.has(url.href)) return;
    modules.add(url.href);
    for (const [, name] of readFileSync(url, 'utf8').matchAll(/ from '(.+?)';/g)) {
      if (name.startsWith('.')) visit(new URL(name, url));
      else assert.equal(name, 'node:crypto');
    }
  };
  visit(new URL('./lnd-payout.mjs', import.meta.url));
  assert.deepEqual([...modules].map((href) => href.split('/').at(-1)).sort(),
    ['fixture-profiles.mjs', 'lnd-payout.mjs', 'lnd-values.mjs', 'refund-rules.mjs']);
});

test('the reader stops at a ledger that would open or close a claim wrongly', () => {
  const preimage = 'fb'.repeat(32);
  const stops = (changes, steps, message) => {
    const { payout, look } = onSmallLedger(preimage, changes);
    for (const step of steps.slice(0, -1)) look(...step);
    assert.throws(() => look(...steps.at(-1)), message);
    assert.equal(payout.status, 'open');
  };
  // Without these times the claim would open while the refund can still be paid.
  stops({ calls: { notePayoutSeen() {} } }, [[11_500, 'FAILED']], /expiry and the first failure/);
  for (const time of [undefined, null, '20000', NaN]) stops({ invoice: { expiresAt: time } }, [[11_500, 'FAILED']], /expiry and the first failure/);
  // An older failure would make a new one count at once, before LND lists the channel that caused it.
  let first = null;
  const keepsFirst = { notePayoutSeen: (_, failedAt = null) => { first ??= failedAt; return first; } };
  stops({ calls: keepsFirst }, [[11_500, 'FAILED'], [invoiceClosedAt, 'IN_FLIGHT']], /drop an earlier failure/);
  // A ledger that empties or drops the text instead of setting it to null must not make a refund look like one that was never sent.
  for (const paymentRequest of ['', undefined]) {
    assert.equal(onSmallLedger(preimage, { invoice: { paymentRequest } }).look(11_500, null), 'payout-forgotten');
  }
  // An operator decides while the reader still handles its answer. Any other error of the ledger stays visible, also after that.
  for (const status of ['SUCCEEDED', 'FAILED']) {
    for (const [error, expected] of [[new PayoutDecidedError('decided'), 'payout-partly-paid'], [new Error('disk full'), null]]) {
      const { payout, look } = onSmallLedger(preimage, { calls: {
        observeCompensation() {
          Object.assign(payout, { status: 'partly-paid', decided: true, collectedMsat: 5_000, recordableMsat: 7_000 });
          throw error;
        },
      } });
      look(11_500, 'FAILED');
      if (expected === null) assert.throws(() => look(invoiceClosedAt, status), /disk full/);
      else assert.equal(look(invoiceClosedAt, status), expected);
    }
  }
  // This ledger does not compare the amount itself.
  for (const status of ['SUCCEEDED', 'FAILED']) {
    const { payout, look } = onSmallLedger(preimage);
    for (const amount of [5_000, amountMsat + 1]) {
      assert.equal(look(invoiceClosedAt, status, { value_msat: String(amount), htlcs: [part(status, amount)] }), 'invalid-observation');
    }
    assert.equal(payout.status, 'open');
  }
});

test('a refund invoice is checked before its approval', () => {
  const hash = sha256('fb'.repeat(32));
  const decoded = { payment_hash: hash, num_msat: '12000', timestamp: '10', expiry: '10', features: { 9: {} } };
  const check = ({ fields, payment = null, request = 'lnbcrt120n1fixture', now = 19_999, limits = { minLifetimeMs: 0 }, channels = { waiting: ['a:0'], forced: ['b:0'], closed: ['c:0'] }, envelope } = {}) =>
    checkLndFixtureRefundInvoice({
      paymentRequest: request, owedMsat: amountMsat, clock: () => now, ...limits,
      readFixtureLookup: withChannels(({ path }) => {
        if (path === `/v1/payreq/${request.toLowerCase()}`) return fields === null ? null : { network, issuer: receiver, decoded: { ...decoded, ...fields }, ...envelope };
        assert.match(path, /^\/v2\/router\/track\//);
        return payment;
      }, channels),
    });
  const ready = {
    status: 'refund-ready', payoutId: lndFixturePaymentId(hash),
    refundInvoice: { payoutId: lndFixturePaymentId(hash), paymentRequest: 'lnbcrt120n1fixture', amountMsat, expiresAt: 20_000, closedChannels: ['a:0', 'b:0', 'c:0'] },
  };
  assert.deepEqual(check(), ready);
  assert.deepEqual(check({ request: 'LNBCRT120N1FIXTURE' }), ready);
  for (const [options, status] of [
    [{ now: 20_000 }, 'refund-wrong-expiry'],
    // Without own limits an invoice has to live for five minutes to 25 hours. LND's default is one day.
    [{ limits: {}, now: 20_000, fields: { expiry: '309' } }, 'refund-wrong-expiry'],
    [{ limits: {}, now: 20_000, fields: { expiry: '310' } }, 'refund-ready'],
    [{ limits: {}, now: 9_000, fields: { expiry: '86400' } }, 'refund-ready'],
    [{ limits: {}, now: 20_000, fields: { expiry: '90010' } }, 'refund-ready'],
    [{ limits: {}, now: 20_000, fields: { expiry: '90011' } }, 'refund-wrong-expiry'],
    [{ fields: { num_msat: '12001' } }, 'refund-wrong-amount'],
    [{ fields: { num_msat: '0' } }, 'refund-wrong-amount'],
    [{ payment: answer('fb'.repeat(32), 'FAILED')() }, 'refund-already-known'],
    [{ fields: null }, 'refund-invoice-invalid'],
    [{ fields: { features: { 30: {} } } }, 'refund-invoice-invalid'],
    [{ fields: { features: { 31: {} } } }, 'refund-invoice-invalid'],
    [{ fields: { features: undefined } }, 'invalid-observation'],
    [{ fields: { payment_hash: 'short' } }, 'invalid-observation'],
    ...['num_msat', 'timestamp', 'expiry'].flatMap((name) => [undefined, null, '', '-1', 10].map((value) =>
      [{ fields: { [name]: value } }, 'invalid-observation'])),
    [{ fields: { timestamp: '9007199254740991' } }, 'invalid-observation'],
    [{ envelope: { network: 'fixture-other-network' } }, 'invalid-observation'],
    [{ envelope: { issuer: 'fixture-other-provider' } }, 'invalid-observation'],
    // The customer must not be able to turn the text into another request.
    ...['', 'lnbc1/../../channels', 'lnbc1?x=1', 'LnBc1', 'http', ['lnbc1'], 'lnbc'.padEnd(7_090, '1')].map((request) =>
      [{ request }, 'refund-invoice-invalid']),
    [{ request: 'lnbc'.padEnd(7_089, '1') }, 'refund-ready'],
  ]) assert.equal(check(options).status, status, JSON.stringify(options));
  assert.equal(checkLndFixtureRefundInvoice({
    paymentRequest: 'lnbc1', owedMsat: amountMsat, clock: () => 0, minLifetimeMs: 0,
    readFixtureLookup: ({ path }) => path.startsWith('/v1/payreq') ? { network, issuer: receiver, decoded } : null,
  }).status, 'invalid-observation');
  const refused = () => { throw new Error('refused'); };
  assert.equal(checkLndFixtureRefundInvoice({
    paymentRequest: 'lnbc1', owedMsat: amountMsat, clock: () => 0, readFixtureLookup: refused,
  }).status, 'unavailable');
});
