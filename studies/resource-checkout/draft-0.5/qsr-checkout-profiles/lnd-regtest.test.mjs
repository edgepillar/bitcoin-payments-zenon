// Replays the answers that real LND nodes gave on a private test network. See ../draft-0.5-lnd-regtest.md.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createJournal, readReconciliation } from '../qsr-checkout-journal/journal.mjs';
import { fixtureProfile } from '../qsr-checkout-journal/fixture-profiles.mjs';
import { createLndFixtureObserver, lndFixturePaymentId } from './lnd-lookup.mjs';
import { createLndFixturePayoutObserver } from './lnd-payout.mjs';

const scratch = process.env.SPV_TASK_SCRATCH;
assert.ok(scratch, 'The replay requires registered scratch files');
const recorded = JSON.parse(readFileSync(new URL('../fixtures/lnd-regtest.json', import.meta.url), 'utf8'));
const { priceMsat, cases, refunds } = recorded;
const { network, receiver } = fixtureProfile;
const orderId = 'fixture-regtest-order';

function replay(t, name) {
  const { paymentHash, quoteLifetimeMs, createdAt, observations, payouts = [] } = cases[name];
  let now = createdAt;
  const path = join(scratch, `lnd-regtest-${name}.sqlite`);
  const journal = createJournal(path, {
    clock: () => now,
    policy: { inventoryUnits: 10, allocationUnits: 10, priceMsat, quoteLifetimeMs, maxUnpaidQuotes: 1, maxReservedUnits: 10 },
  });
  t.after(() => journal.close());
  const paymentId = lndFixturePaymentId(paymentHash);
  journal.quote({ orderId, paymentId, beneficiary: 'fixture-regtest-beneficiary' });
  const outcomes = observations.map(({ at, invoice }) => {
    now = at;
    const { orderId: _, ...outcome } = createLndFixtureObserver({
      journal, readFixtureLookup: () => invoice && { network, issuer: receiver, invoice },
    }).observeOrder(orderId);
    return outcome;
  });
  assert.deepEqual(outcomes, observations.map(({ outcome }) => outcome), 'The replay differs from the live run');
  const { paidMsat, inventory } = journal.readOrder(orderId);
  const owed = [];
  const refunded = payouts.map((payout, index) => {
    owed.push(readReconciliation(path).paymentLiabilities.amountMsat);
    const approval = {
      orderId, paymentId, network, provider: receiver, amountMsat: payout.amountMsat, reason: payout.reason,
      approvalId: `fixture-approval-${index}`, destination: `fixture-destination-${index}`, payoutId: lndFixturePaymentId(payout.paymentHash),
      // The text of the invoice is not in the record.
      refundInvoice: {
        payoutId: lndFixturePaymentId(payout.paymentHash), paymentRequest: 'lnbcrt1fixture', amountMsat: payout.amountMsat,
        expiresAt: payout.invoiceExpiresAt, closedChannels: payout.closedChannels,
      },
    };
    assert.equal(journal.beginCompensation(approval).executionAuthorized, true);
    let current;
    const reader = createLndFixturePayoutObserver({
      journal, clock: () => now,
      readFixtureLookup: ({ path }) => current.channels[path] ?? (current.payment && { network, issuer: receiver, payment: current.payment }),
    });
    return payout.observations.map((observation) => {
      current = observation;
      now = observation.at;
      const { status, receiptId } = reader.observePayout(approval);
      if (status === 'payout-partly-paid') {
        // The customer's own node said what arrived, so the operator can record it.
        const { collectedMsat } = payout.customer;
        journal.recordPartialPayout(orderId, { payoutId: approval.payoutId, receiptId, collectedMsat, decisionId: 'fixture-decision' });
      }
      return status;
    });
  });
  assert.deepEqual(refunded, payouts.map((payout) => payout.observations.map(({ outcome }) => outcome)), 'A refund differs from the live run');
  owed.push(readReconciliation(path).paymentLiabilities.amountMsat);
  // The one invoice that somebody paid again after the journal had recorded it.
  if (name === 'exact') {
    const { invoice } = cases.exact.paidAgain.check;
    const observer = createLndFixtureObserver({ journal, readFixtureLookup: () => ({ network, issuer: receiver, invoice }) });
    assert.deepEqual(observer.findLaterPayment(orderId), { status: 'collected-later', orderId, extraMsat: 500_000 });
    assert.equal(observer.recordLaterPayment(orderId).status, 'recorded-later');
    assert.equal(observer.findLaterPayment(orderId).status, 'nothing-later');
    owed.push(readReconciliation(path).paymentLiabilities.amountMsat);
  }
  return {
    refunded, owed,
    states: observations.map(({ invoice }) => invoice?.state ?? null), last: outcomes.at(-1), paidMsat: paidMsat ?? null, inventory,
    listed: readReconciliation(path, { includePending: true }).openInvoices.length === 1,
  };
}

const job = { status: 'job-recorded', job: 'ready' };
const claim = (reason) => ({ status: 'liability-recorded', reason });
const unpaid = (invoiceState) => ({ status: 'not-settled', invoiceState });

// What became of each approved refund, and what the customer was owed before each approval and at the end.
const settled = {
  // The second payment of this invoice is owed back once it is recorded.
  exact: { refunded: [], owed: ['0', '500000'] },
  'above-double': {
    refunded: [['payout-unknown', 'payout-failed-waiting', 'payout-failed'], ['payout-in-flight', 'payout-confirmed']],
    owed: ['1500000', '1500000', '0'],
  },
  'part-lost': {
    refunded: [['payout-in-flight', 'payout-failed-waiting', 'payout-failed-channel-closed']], owed: ['300000', '300000'],
  },
  'after-quote-expiry': { refunded: [['payout-in-flight', 'payout-partly-paid']], owed: ['500000', '200000'] },
  'part-lost-price-kept': { refunded: [['payout-confirmed']], owed: ['500000', '0'] },
  'claimed-on-chain': { refunded: [], owed: ['500000'] },
};

// Name, last outcome, recorded amount, inventory, and whether the order still waits for its invoice.
const expected = [
  ['no-invoice', { status: 'unobserved' }, null, 'reserved', true],
  ['exact', job, 500_000, 'committed', false],
  ['two-parts', job, 500_000, 'committed', false],
  ['below-price', unpaid('open'), null, 'reserved', true],
  ['excess', job, 750_000, 'committed', false],
  ['above-double', claim('overpaid'), 1_500_000, 'released', false],
  ['after-quote-expiry', claim('quote-expired'), 500_000, 'released', false],
  ['unpaid', unpaid('canceled'), null, 'released', false],
  ['one-part-missing', unpaid('canceled'), null, 'released', false],
  ['hold-canceled', unpaid('canceled'), null, 'released', false],
  ['part-lost', claim('underpaid'), 300_000, 'released', false],
  ['part-lost-price-kept', claim('quote-expired'), 500_000, 'released', false],
  ['all-lost', unpaid('canceled'), null, 'released', false],
  ['claimed-on-chain', claim('quote-expired'), 500_000, 'released', false],
];
for (const [name, last, paidMsat, inventory, listed] of expected) {
  test(`recorded LND answers: ${name}`, (t) => {
    const result = replay(t, name);
    const { refunded, owed } = settled[name] ?? { refunded: [], owed: ['0'] };
    assert.deepEqual({ ...result, states: undefined }, { states: undefined, refunded, owed, last, paidMsat, inventory, listed });
    // Money counts only once LND reports a final state.
    const firstPaid = cases[name].observations.findIndex(({ outcome }) => ['job-recorded', 'liability-recorded'].includes(outcome.status));
    assert.ok(firstPaid === -1 || ['SETTLED', 'CANCELED'].includes(result.states[firstPaid]));
  });
}

test('the record shows the traps that the page describes', () => {
  assert.deepEqual(expected.map(([name]) => name).sort(), Object.keys(cases).sort());
  // LND hides PENDING_SETTLE unless an option is set. Only preimage_released tells the two kinds of ACCEPTED apart.
  const released = cases['part-lost'].observations.map(({ invoice }) => [invoice.state, invoice.preimage_released]);
  assert.deepEqual(released.filter((entry, index) => String(entry) !== String(released[index - 1])), [
    ['OPEN', false], ['ACCEPTED', false], ['ACCEPTED', true], ['PENDING_SETTLE', true], ['ACCEPTED', true], ['CANCELED', true],
  ]);
  const allLost = cases['all-lost'].observations.at(-1).invoice;
  assert.deepEqual([allLost.state, allLost.preimage_released, allLost.amt_paid_msat], ['CANCELED', true, '0']);
  // A returned payment stays in the total of a canceled invoice.
  assert.equal(cases['hold-canceled'].observations.at(-1).invoice.amt_paid_msat, '500000');
  // A refund that ran into its time limit can still succeed, and LND then adds the reason of a failure.
  const late = refunds['timeout-then-settle'];
  assert.deepEqual([late.afterTimeout.status, late.sendAgain.http, late.later.status, late.later.failureReason],
    ['IN_FLIGHT', 409, 'SUCCEEDED', 'FAILURE_REASON_TIMEOUT']);
  // The journal closed the claim of such a refund.
  const { payment, outcome } = cases['above-double'].payouts[1].observations.at(-1);
  assert.deepEqual([payment.status, payment.failure_reason, outcome], ['SUCCEEDED', 'FAILURE_REASON_TIMEOUT', 'payout-confirmed']);
  // LND calls a refund a success although the customer collected only a part, and a failure although it collected all of it.
  const [[partly], [lost]] = ['after-quote-expiry', 'part-lost'].map((name) => cases[name].payouts);
  assert.deepEqual([partly.observations.at(-1).payment.status, partly.customer], ['SUCCEEDED', { state: 'CANCELED', collectedMsat: 300_000 }]);
  assert.deepEqual([lost.observations.at(-1).payment.status, lost.customer], ['FAILED', { state: 'SETTLED', collectedMsat: 300_000 }]);
  // Deleting a paid refund makes it look like one that was never sent.
  assert.equal(refunds.paid.after.status, 'SUCCEEDED');
  assert.deepEqual(refunds.paid.afterDelete, refunds.paid.before);
  // LND refuses an ordinary second payment, but collects one that carries the preimage.
  const { check, recorded: owed, ...paidAgain } = cases.exact.paidAgain;
  assert.deepEqual([check.outcome.status, owed], ['collected-later', { status: 'recorded-later', extraMsat: 500_000 }]);
  assert.deepEqual(paidAgain, {
    ordinary: { result: 'INCORRECT_OR_UNKNOWN_PAYMENT_DETAILS', state: 'SETTLED', amt_paid_msat: '500000' },
    withPreimage: { result: 'SUCCEEDED', state: 'SETTLED', amt_paid_msat: '1000000' },
  });
  assert.deepEqual(recorded.refundInvoices, {
    fitting: 'refund-ready', asksForMore: 'refund-wrong-amount', asksForNoAmount: 'refund-wrong-amount', expired: 'refund-wrong-expiry',
    livesForAYear: 'refund-wrong-expiry', paidBefore: 'refund-already-known', reusableAmp: 'refund-invoice-invalid',
  });
  // An unknown path looks like a missing invoice, except for its message.
  const { http, code, message } = recorded.credential.unknownPath;
  assert.deepEqual([http, code, message], [404, 5, 'Not Found']);
  const restarted = refunds['provider-restarted'];
  assert.deepEqual([restarted.afterRestart.status, restarted.sendAgain.http, restarted.later.status], ['IN_FLIGHT', 409, 'SUCCEEDED']);
  assert.deepEqual([refunds['failed-then-paid'].after.status, refunds['failed-then-paid'].afterSecond.status], ['FAILED', 'SUCCEEDED']);
  // Cleaning up canceled invoices removes unpaid ones and keeps every one that collected money.
  for (const name of ['unpaid', 'canceled-later']) assert.equal(recorded.afterCleanUp[name].http, 404);
  assert.equal(recorded.afterCleanUp['part-lost'].amt_paid_msat, '300000');
});
