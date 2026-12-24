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

/** An order whose customer is owed the whole payment. */
function claim(t, name) {
  const path = join(scratch, `lnd-payout-${name}.sqlite`);
  const journal = createJournal(path, {
    clock: () => 11_500,
    policy: { inventoryUnits: 10, allocationUnits: 10, priceMsat: 5_000, quoteLifetimeMs: 500, maxUnpaidQuotes: 1, maxReservedUnits: 10 },
  });
  t.after(() => journal.close());
  journal.quote({ orderId, paymentId, beneficiary: 'fixture-payout-beneficiary' });
  journal.acceptSettlement({ paymentId, network, receiver, amountMsat, settledAt: 11_500 });
  return {
    journal,
    approve(number, preimage) {
      const approval = {
        orderId, paymentId, network, provider: receiver, amountMsat, reason: 'overpaid',
        approvalId: `fixture-payout-approval-${number}`, destination: `fixture-payout-destination-${number}`,
        payoutId: lndFixturePaymentId(sha256(preimage)),
      };
      assert.equal(journal.beginCompensation(approval).executionAuthorized, true);
      return approval;
    },
    observe: (approval, readFixtureLookup) => createLndFixturePayoutObserver({ journal, readFixtureLookup }).observePayout(approval).status,
    owed: () => readReconciliation(path).paymentLiabilities.amountMsat,
    paid: () => readReconciliation(path).compensationPaid.amountMsat,
  };
}

function answer(preimage, status, fields = {}, envelope = {}) {
  const payment = {
    payment_hash: sha256(preimage), value_msat: String(amountMsat), status, failure_reason: 'FAILURE_REASON_NONE',
    payment_preimage: status === 'SUCCEEDED' ? preimage : noPreimage, ...fields,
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
});

test('an answer that does not fit the approved refund changes nothing', (t) => {
  const f = claim(t, 'mismatch');
  const preimage = 'fb'.repeat(32);
  const approval = f.approve(1, preimage);
  for (const response of [
    answer(preimage, 'SUCCEEDED', { payment_hash: 'c3'.repeat(32) }),
    answer(preimage, 'SUCCEEDED', { value_msat: '11999' }),
    answer(preimage, 'SUCCEEDED', { value_msat: undefined }),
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

test('a failed refund opens the claim again and a late success still closes it', (t) => {
  const f = claim(t, 'failed');
  const [first, second] = ['fb'.repeat(32), 'fc'.repeat(32)];
  const refused = f.approve(1, first);
  for (const attempt of ['first', 'repeated']) assert.equal(f.observe(refused, answer(first, 'FAILED')), 'payout-failed', attempt);
  assert.equal(f.journal.readCompensation(orderId), null);
  // Somebody sent the failed refund again. The money is gone, so the claim is closed.
  assert.equal(f.observe(refused, answer(first, 'SUCCEEDED')), 'payout-confirmed');
  assert.throws(() => f.approve(2, second), /conflicts with the original payout/);
  assert.deepEqual([f.owed(), f.paid()], ['0', '12000']);
});
