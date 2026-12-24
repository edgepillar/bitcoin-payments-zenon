import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { createJournal, readReconciliation } from '../qsr-checkout-journal/journal.mjs';
import { fixtureProfile } from '../qsr-checkout-journal/fixture-profiles.mjs';
import { lndFixturePaymentId } from './lnd-lookup.mjs';
import { createLndFixturePayoutObserver } from './lnd-payout.mjs';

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

/** An order whose customer is owed the whole payment. */
function claim(t, name) {
  const path = join(scratch, `lnd-payout-${name}.sqlite`);
  let now = 11_500;
  const journal = createJournal(path, {
    clock: () => now,
    policy: { inventoryUnits: 10, allocationUnits: 10, priceMsat: 5_000, quoteLifetimeMs: 500, maxUnpaidQuotes: 1, maxReservedUnits: 10 },
  });
  t.after(() => journal.close());
  journal.quote({ orderId, paymentId, beneficiary: 'fixture-payout-beneficiary' });
  journal.acceptSettlement({ paymentId, network, receiver, amountMsat, settledAt: 11_500 });
  return {
    journal,
    time(value) { now = value; },
    approve(number, preimage) {
      const approval = {
        orderId, paymentId, network, provider: receiver, amountMsat, reason: 'overpaid',
        approvalId: `fixture-payout-approval-${number}`, destination: `fixture-payout-destination-${number}`,
        payoutId: lndFixturePaymentId(sha256(preimage)),
      };
      assert.equal(journal.beginCompensation(approval).executionAuthorized, true);
      return { ...approval, invoiceExpiresAt };
    },
    observe: (approval, readFixtureLookup) =>
      createLndFixturePayoutObserver({ journal, readFixtureLookup, clock: () => now }).observePayout(approval).status,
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
  // Not even after the invoice expired, because a paid refund that was deleted from LND looks the same.
  f.time(invoiceClosedAt);
  assert.equal(f.observe(approval, () => null), 'payout-unknown');
  assert.equal(f.journal.readCompensation(orderId).payoutId, approval.payoutId);
});

test('an answer that does not fit the approved refund changes nothing', (t) => {
  const f = claim(t, 'mismatch');
  const preimage = 'fb'.repeat(32);
  const approval = f.approve(1, preimage);
  f.time(invoiceClosedAt);
  for (const response of [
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
    answer(preimage, 'FAILED', { value_msat: '11999' }),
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
  assert.equal(parts(part('FAILED', 5_000), part('SUCCEEDED', 7_000), part('SUCCEEDED', 5_000)), 'payout-confirmed');
});

test('a failed refund opens the claim only when its invoice can no longer be paid', (t) => {
  const f = claim(t, 'failed');
  const [first, second] = ['fb'.repeat(32), 'fc'.repeat(32)];
  const refused = f.approve(1, first);
  for (const now of [11_500, invoiceExpiresAt, invoiceClosedAt - 1]) {
    f.time(now);
    assert.equal(f.observe(refused, answer(first, 'FAILED')), 'payout-failed-invoice-open');
    assert.throws(() => f.approve(2, second), /conflicts with the original payout/);
  }
  // The answer is from before the invoice closed, although it is handled later.
  assert.equal(f.observe(refused, () => { f.time(invoiceClosedAt); return answer(first, 'FAILED')(); }), 'payout-failed-invoice-open');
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
  assert.equal(f.observe(refused, answer(first, 'FAILED')), 'payout-conflict');
  assert.deepEqual([f.owed(), f.paid()], ['0', '12000']);
});

test('a refund that was paid beside another one is reported as a conflict', (t) => {
  const f = claim(t, 'twice');
  const [first, second] = ['fb'.repeat(32), 'fc'.repeat(32)];
  const refused = f.approve(1, first);
  f.time(invoiceClosedAt);
  assert.equal(f.observe(refused, answer(first, 'FAILED')), 'payout-failed');
  assert.equal(f.observe(refused, answer(first, 'IN_FLIGHT')), 'payout-conflict');
  const next = f.approve(2, second);
  assert.equal(f.observe(refused, answer(first, 'IN_FLIGHT')), 'payout-conflict');
  for (const [refund, preimage, status] of [
    [refused, first, 'payout-conflict'], [next, second, 'payout-confirmed'], [refused, first, 'payout-conflict'],
  ]) assert.equal(f.observe(refund, answer(preimage, 'SUCCEEDED')), status);
  assert.deepEqual([f.owed(), f.paid()], ['0', '12000']);
});
