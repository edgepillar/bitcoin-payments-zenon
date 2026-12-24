import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { createJournal, readReconciliation } from '../qsr-checkout-journal/journal.mjs';
import { fixtureProfile } from '../qsr-checkout-journal/fixture-profiles.mjs';
import { lndFixturePaymentId } from './lnd-lookup.mjs';
import { checkLndFixtureRefundInvoice, createLndFixturePayoutObserver } from './lnd-payout.mjs';

const scratch = process.env.SPV_TASK_SCRATCH;
assert.ok(scratch, 'The payout cases require registered scratch files');
const { network, receiver } = fixtureProfile;
const sha256 = (hex) => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
const orderId = 'fixture-payout-order';
const paymentId = lndFixturePaymentId('c3'.repeat(32));
const amountMsat = 12_000;
const noPreimage = '0'.repeat(64);
const invoiceExpiresAt = 20_000;
const invoiceClosedAt = invoiceExpiresAt + 60_000;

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
  const journal = createJournal(path, {
    clock: () => now,
    policy: { inventoryUnits: 10, allocationUnits: 10, priceMsat: 5_000, quoteLifetimeMs: 500, maxUnpaidQuotes: 1, maxReservedUnits: 10 },
  });
  t.after(() => journal.close());
  journal.quote({ orderId, paymentId, beneficiary: 'fixture-payout-beneficiary' });
  journal.acceptSettlement({ paymentId, network, receiver, amountMsat, settledAt: 11_500 });
  const createReader = () => createLndFixturePayoutObserver({ journal, clock: () => now, readFixtureLookup: (request) => lookup(request) });
  let reader = createReader();
  return {
    journal,
    time(value) { now = value; },
    restart() { reader = createReader(); },
    approve(number, preimage, fields = {}) {
      const approval = {
        orderId, paymentId, network, provider: receiver, amountMsat, reason: 'overpaid',
        approvalId: `fixture-payout-approval-${number}`, destination: `fixture-payout-destination-${number}`,
        payoutId: lndFixturePaymentId(sha256(preimage)), ...fields,
      };
      assert.equal(journal.beginCompensation(approval).executionAuthorized, true);
      return { ...approval, invoiceExpiresAt, closedChannels: ['old:0'] };
    },
    read(approval, other, channels = { closed: ['old:0'] }) {
      lookup = typeof channels === 'function' ? channels : withChannels(other, channels);
      return reader.observePayout(approval);
    },
    observe(...answers) { return this.read(...answers).status; },
    failFirstIsKnown(approval, preimage) {
      for (const time of [invoiceExpiresAt, invoiceClosedAt]) {
        now = time;
        assert.equal(this.observe(approval, answer(preimage, 'FAILED')), 'payout-partly-paid');
      }
    },
    /** Let the reader see the failure once, long enough before its invoice closes. */
    failFirst(approval, preimage) {
      now = invoiceExpiresAt;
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
  for (const wrong of [undefined, '20000', 20, 11_500]) {
    assert.throws(() => f.observe({ ...approval, invoiceExpiresAt: wrong }, () => null), /in milliseconds/);
  }
  assert.throws(() => f.observe({ ...approval, closedChannels: undefined }, () => null), /channels that were closed before/);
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
    answer(preimage, 'SUCCEEDED', { value_msat: undefined }),
    ...[undefined, [{ status: 'SUCCEEDED' }], [{ status: 'SUCCEEDED', route: { total_amt_msat: '12000' } }]].map((htlcs) =>
      answer(preimage, 'SUCCEEDED', { htlcs })),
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
  // From now on the operator's word counts, whatever LND says. Only a refund that is sent again is a conflict.
  f.failFirstIsKnown(approval, preimage);
  const { status: again, ...amounts } = f.read(approval, answer(preimage, 'SUCCEEDED'));
  assert.deepEqual([again, amounts.recordedMsat, amounts.collectedMsat], ['payout-partly-paid', 7_000, 12_000]);
  assert.deepEqual([f.owed(), f.paid()], ['5000', '7000']);
  assert.equal(f.observe(approval, answer(preimage, 'IN_FLIGHT')), 'payout-conflict');
  // That also holds if the operator learned that nothing arrived.
  const decide = (amount, decisionId) =>
    f.journal.recordPartialPayout(orderId, { payoutId: approval.payoutId, receiptId, collectedMsat: amount, decisionId });
  decide(0, 'fixture-payout-nothing');
  const { status: nothing, recordedMsat: none } = f.read(approval, answer(preimage, 'SUCCEEDED'));
  assert.deepEqual([nothing, none, f.owed(), f.paid()], ['payout-partly-paid', 0, '12000', '0']);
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
  assert.equal(f.observe({ ...refused, payoutId: lndFixturePaymentId(sha256(second)) }, answer(second, 'SUCCEEDED', { htlcs: [] })), 'payout-conflict');
  f.journal.recordLaterPayment(orderId, { paymentId, network, receiver, collectedMsat: amountMsat + 1_000 });
  assert.equal(f.observe(refused, answer(first, 'SUCCEEDED')), 'payout-confirmed');
  // Recorded parts that add up to the whole refund are reported like any other paid refund.
  const again = f.approve(2, second, { reason: 'paid-again', amountMsat: 1_000 });
  const small = (status, amount) => answer(second, status, { value_msat: '1000', htlcs: [part(status, amount)] });
  f.journal.recordPartialPayout(orderId, { payoutId: again.payoutId, receiptId: lndFixturePaymentId(second), collectedMsat: 400, decisionId: 'fixture-small' });
  f.journal.observeCompensation(orderId, { ...again, state: 'confirmed', receiptId: lndFixturePaymentId(second) });
  assert.deepEqual([f.observe(again, small('SUCCEEDED', 400)), f.owed(), f.paid()], ['payout-confirmed', '0', '13000']);
});

test('a refund of a later payment goes through the same reader', (t) => {
  const f = claim(t, 'again');
  const [first, second] = ['fb'.repeat(32), 'fc'.repeat(32)];
  const own = f.approve(1, first);
  f.journal.recordLaterPayment(orderId, { paymentId, network, receiver, collectedMsat: 2 * amountMsat });
  const again = f.approve(2, second, { reason: 'paid-again' });
  assert.equal(f.observe(again, answer(second, 'IN_FLIGHT')), 'payout-in-flight');
  assert.equal(f.observe(again, answer(second, 'SUCCEEDED')), 'payout-confirmed');
  assert.deepEqual([f.owed(), f.paid()], ['12000', '12000']);
  assert.equal(f.observe(own, answer(first, 'SUCCEEDED')), 'payout-confirmed');
  assert.deepEqual([f.owed(), f.paid()], ['0', '24000']);
});

test('a failed refund opens the claim only when its invoice can no longer be paid', (t) => {
  const f = claim(t, 'failed');
  const [first, second] = ['fb'.repeat(32), 'fc'.repeat(32)];
  const refused = f.approve(1, first);
  for (const now of [11_500, invoiceExpiresAt, invoiceClosedAt - 1]) {
    f.time(now);
    assert.equal(f.observe(refused, answer(first, 'FAILED')), 'payout-failed-waiting');
    assert.throws(() => f.approve(2, second), /conflicts with the original payout/);
  }
  // The answer is from before the invoice closed, although it is handled later.
  assert.equal(f.observe(refused, () => { f.time(invoiceClosedAt); return answer(first, 'FAILED')(); }), 'payout-failed-waiting');
  // LND can report a failure before it lists the closed channel. So the failure has to stand for a minute, also after a
  // restart, and from the beginning if the refund was on its way again.
  const failsAt = (now, status) => { f.time(now); assert.equal(f.observe(refused, answer(first, 'FAILED')), status, String(now)); };
  f.restart();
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
  assert.throws(() => f.observe(unapproved, answer(second, 'SUCCEEDED')), /no authorized compensation/);
  // Somebody sent the failed refund again. The money is gone, so the claim is closed.
  assert.equal(f.observe(refused, answer(first, 'SUCCEEDED')), 'payout-confirmed');
  assert.throws(() => f.approve(2, second), /conflicts with the original payout/);
  assert.deepEqual([f.owed(), f.paid()], ['0', '12000']);
  // LND forgot that it was paid and now reports a failure.
  failsAt(invoiceClosedAt + 130_000, 'payout-failed-waiting');
  failsAt(invoiceClosedAt + 190_000, 'payout-conflict');
  assert.deepEqual([f.owed(), f.paid()], ['0', '12000']);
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
  assert.deepEqual(check(), {
    status: 'refund-ready', payoutId: lndFixturePaymentId(hash), invoiceExpiresAt: 20_000, closedChannels: ['a:0', 'b:0', 'c:0'],
  });
  for (const [options, status] of [
    [{ request: 'LNBCRT120N1FIXTURE' }, 'refund-ready'],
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
    [{ fields: { expiry: undefined } }, 'invalid-observation'],
    [{ envelope: { network: 'fixture-other-network' } }, 'invalid-observation'],
    [{ envelope: { issuer: 'fixture-other-provider' } }, 'invalid-observation'],
    // The customer must not be able to turn the text into another request.
    ...['', 'lnbc1/../../channels', 'lnbc1?x=1', 'LnBc1', 'http', ['lnbc1']].map((request) => [{ request }, 'refund-invoice-invalid']),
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
