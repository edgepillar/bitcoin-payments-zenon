import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { createJournal, readReconciliation, reopenJournal } from '../qsr-checkout-journal/journal.mjs';
import { fixtureProfile } from '../qsr-checkout-journal/fixture-profiles.mjs';
import { createSyntheticLightningObserver } from '../qsr-checkout-journal/synthetic-lightning-observer.mjs';
import { createLndFixtureObserver, lndFixturePaymentId } from './lnd-lookup.mjs';

const scratch = process.env.SPV_TASK_SCRATCH;
assert.ok(scratch, 'The replay requires registered scratch files');
const policy = {
  inventoryUnits: 20, allocationUnits: 10, priceMsat: 5_000, quoteLifetimeMs: 500,
  maxUnpaidQuotes: 2, maxReservedUnits: 20,
};
const hash = 'a1'.repeat(32);
const paymentId = lndFixturePaymentId(hash);
const orderId = 'fixture-lnd-timing-order';

function createOrder(t, fixtureName) {
  let now = 11_500;
  const path = join(scratch, fixtureName + '.sqlite');
  const options = { clock: () => now, policy };
  const open = (connect) => {
    const journal = connect(path, options);
    t.after(() => journal.close());
    return journal;
  };
  const journal = open(createJournal);
  const order = journal.quote({ orderId, paymentId, beneficiary: 'fixture-lnd-beneficiary' });
  return {
    path, order, journal, reopen: () => open(reopenJournal), setTime: (time) => { now = time; },
  };
}

const htlc = (state, amount, seconds = '11') => ({ state, amt_msat: amount, resolve_time: seconds });

function observer(journal, settleDate, fields = {}) {
  return createLndFixtureObserver({
    journal,
    readFixtureLookup(lookup) {
      assert.deepEqual(lookup, { method: 'GET', path: '/v1/invoice/' + hash });
      return {
        network: fixtureProfile.network, issuer: fixtureProfile.receiver,
        invoice: {
          r_hash: Buffer.from(hash, 'hex').toString('base64'),
          value_msat: '5000', amt_paid_msat: '5000', state: 'SETTLED', settle_date: settleDate,
          htlcs: [htlc('SETTLED', '5000', settleDate)], ...fields,
        },
      };
    },
  });
}

test('LND accepts the creation second and preserves one ready job across SQLite reopen', (t) => {
  const { order, journal, reopen, setTime } = createOrder(t, 'lnd-same-second');
  setTime(11_800);
  assert.equal(observer(journal, '9').observeOrder(orderId).status, 'invalid-observation');
  assert.equal(journal.readOrder(orderId).settledAt, null);
  assert.equal(journal.snapshot().reservedUnits, 10);

  assert.throws(() => journal.acceptSettlement({
    paymentId, network: fixtureProfile.network, receiver: fixtureProfile.receiver,
    amountMsat: 5_000, settledAt: 11_000,
  }), /invalid settlement time/);

  const expected = { status: 'job-recorded', orderId, job: 'ready' };
  assert.deepEqual(observer(journal, '11').observeOrder(orderId), expected);
  assert.equal(journal.readOrder(orderId).settledAt, order.createdAt);
  journal.close();

  const reopened = reopen();
  assert.deepEqual(observer(reopened, '11').observeOrder(orderId), expected);
  assert.equal(reopened.snapshot().committedUnits, 10);
  assert.equal(reopened.snapshot().jobs, 1);
  assert.equal(reopened.snapshot().settlements, 1);
});

test('LND settlement first observed at quote expiry records a liability in the creation second', (t) => {
  const { order, journal, setTime } = createOrder(t, 'lnd-same-second-expiry');
  setTime(order.expiresAt);
  assert.deepEqual(observer(journal, '11').observeOrder(orderId), {
    status: 'liability-recorded', orderId, reason: 'quote-expired',
  });
  const recorded = journal.readOrder(orderId);
  assert.equal(recorded.settledAt, order.createdAt);
  assert.equal(recorded.inventory, 'released');
  assert.equal(recorded.job, null);
  assert.equal(journal.snapshot().committedUnits, 0);
});

test('an unpaid invoice is never recorded as settled and stays listed until it is canceled', (t) => {
  const { path, order, journal, setTime } = createOrder(t, 'lnd-unpaid');
  setTime(order.expiresAt);
  const openInvoices = () => readReconciliation(path, { includePending: true }).openInvoices;
  const look = (fields) => observer(journal, '0', { amt_paid_msat: '0', htlcs: [], ...fields }).observeOrder(orderId);
  for (const [invoiceState, fields] of [
    ['open', { state: 'OPEN' }],
    ['held', { state: 'ACCEPTED', amt_paid_msat: '5000', htlcs: [htlc('ACCEPTED', '5000', '0')] }],
    ['held', { state: 'PENDING_SETTLE', amt_paid_msat: '5000', htlcs: [htlc('PENDING_SETTLE', '5000', '0')] }],
  ]) assert.deepEqual(look(fields), { status: 'not-settled', orderId, invoiceState });
  for (const fields of [
    { state: 'SETTLED', settle_date: '11', amt_paid_msat: '5000', htlcs: [htlc('ACCEPTED', '5000', '0')] },
    { state: 'SETTLED', settle_date: '11', amt_paid_msat: '5000', htlcs: undefined },
    { state: 'SETTLED', settle_date: '11', amt_paid_msat: '5000', htlcs: [htlc('SETTLED', '5000'), htlc('LATER_STATE', '1')] },
    { state: 'CANCELED', htlcs: [htlc('SETTLED', '-1')] },
    { state: 'CANCELED', htlcs: [htlc('SETTLED', '2500', '0')] },
    { state: 'LATER_STATE' },
  ]) assert.equal(look(fields).status, 'invalid-observation');
  // The quote expires, but the invoice can still be paid.
  journal.expireQuote(orderId);
  assert.deepEqual([journal.snapshot().settlements, openInvoices()], [0, [orderId]]);
  // A cancellation that was recorded by mistake is taken back when LND still shows the invoice.
  for (const state of ['OPEN', 'ACCEPTED']) {
    journal.recordCanceledInvoice(orderId);
    assert.deepEqual(openInvoices(), []);
    look({ state });
    assert.deepEqual(openInvoices(), [orderId]);
  }
  // LND can leave the total of a canceled hold invoice in place although every HTLC was returned.
  const returned = { state: 'CANCELED', amt_paid_msat: '5000', htlcs: [htlc('CANCELED', '5000'), htlc('FAILED', '5000')] };
  for (const attempt of ['first', 'repeated']) {
    assert.deepEqual(look(returned), { status: 'not-settled', orderId, invoiceState: 'canceled' }, attempt);
    assert.deepEqual(openInvoices(), []);
  }
});

test('a canceled invoice frees its reservation and a settled one cannot be canceled', (t) => {
  const { path, journal, setTime } = createOrder(t, 'lnd-canceled');
  setTime(11_800);
  assert.deepEqual(readReconciliation(path, { includePending: true }).openInvoices, [orderId]);
  assert.equal(journal.recordCanceledInvoice(orderId).inventory, 'released');
  assert.equal(journal.snapshot().availableUnits, 20);
  // Money that still arrives is never ignored.
  assert.equal(observer(journal, '11').observeOrder(orderId).reason, 'quote-expired');
  assert.deepEqual(readReconciliation(path, { includePending: true }).openInvoices, []);
  assert.throws(() => journal.recordCanceledInvoice(orderId), /settled invoice/);
});

test('only collected HTLCs count, even when LND reports a higher total', (t) => {
  const { journal, setTime } = createOrder(t, 'lnd-pending-duplicate');
  setTime(11_800);
  assert.equal(observer(journal, '11', {
    amt_paid_msat: '17000', htlcs: [htlc('SETTLED', '2000'), htlc('SETTLED', '3000'), htlc('ACCEPTED', '12000', '0')],
  }).observeOrder(orderId).status, 'job-recorded');
  assert.equal(journal.readOrder(orderId).paidMsat, 5_000);
});

test('a canceled invoice that kept part of a payment becomes a refund claim', (t) => {
  const { path, journal, reopen, setTime } = createOrder(t, 'lnd-retained');
  setTime(11_800);
  const parts = { state: 'CANCELED', amt_paid_msat: '2500', htlcs: [htlc('SETTLED', '2500'), htlc('FAILED', '2500', '12')] };
  const { network, receiver } = fixtureProfile;
  const small = { paymentId, network, receiver, settledAt: 11_500 };
  assert.throws(() => journal.acceptSettlement({ ...small, amountMsat: 2_500 }), /below the order amount/);
  // A reader has to say that a payment was partial. Otherwise a small amount is a wrong observation.
  assert.equal(createSyntheticLightningObserver({
    journal, readFixtureInvoice: () => ({ ...small, state: 'settled', invoiceMsat: 5_000, paidMsat: 2_500 }),
  }).observeOrder(orderId).status, 'invalid-observation');
  const outcome = { status: 'liability-recorded', orderId, reason: 'underpaid' };
  assert.deepEqual(observer(journal, '0', parts).observeOrder(orderId), outcome);
  journal.close();
  const reopened = reopen();
  assert.deepEqual(observer(reopened, '0', parts).observeOrder(orderId), outcome);
  const { job, inventory, paidMsat } = reopened.readOrder(orderId);
  assert.deepEqual([job, inventory, paidMsat], [null, 'released', 2_500]);
  assert.deepEqual(readReconciliation(path).paymentLiabilities, { count: 1, amountMsat: '2500' });
  const refund = (amountMsat) => reopened.beginCompensation({
    orderId, paymentId, amountMsat, network, provider: receiver, reason: 'underpaid', approvalId: 'fixture-lnd-approval',
    payoutId: 'fixture-lnd-payout', destination: 'fixture-lnd-destination',
  });
  assert.throws(() => refund(5_000), /does not match/);
  assert.equal(refund(2_500).executionAuthorized, true);
});

test('a canceled invoice that still collected the price is delivered', (t) => {
  const { journal, setTime } = createOrder(t, 'lnd-collected');
  setTime(11_800);
  assert.deepEqual(observer(journal, '0', {
    state: 'CANCELED', amt_paid_msat: '7500', htlcs: [htlc('SETTLED', '7500'), htlc('FAILED', '2500')],
  }).observeOrder(orderId), { status: 'job-recorded', orderId, job: 'ready' });
  assert.equal(journal.readOrder(orderId).paidMsat, 7_500);
});

test('a payment that LND collects after the settlement is reported', (t) => {
  // The comparison is with what was recorded, not with the price.
  for (const [name, state, first] of [['lnd-later-excess', 'SETTLED', '7500'], ['lnd-later-kept', 'CANCELED', '2500']]) {
    const f = createOrder(t, name);
    f.setTime(11_800);
    const look = (...amounts) => observer(f.journal, '11', { state, htlcs: amounts.map((amount) => htlc('SETTLED', amount)) });
    assert.notEqual(look(first).observeOrder(orderId).status, 'invalid-observation');
    assert.equal(look(first).findLaterPayment(orderId).status, 'nothing-later');
    assert.equal(look(first, '5000').findLaterPayment(orderId).extraMsat, 5_000);
  }
  const { journal, setTime } = createOrder(t, 'lnd-later');
  setTime(11_800);
  const look = (fields) => observer(journal, '11', fields).findLaterPayment(orderId);
  assert.deepEqual(look(), { status: 'not-settled', orderId });
  assert.equal(observer(journal, '11').observeOrder(orderId).status, 'job-recorded');
  assert.deepEqual(look(), { status: 'nothing-later', orderId });
  const twice = { amt_paid_msat: '10000', htlcs: [htlc('SETTLED', '5000'), htlc('SETTLED', '5000', '13')] };
  assert.deepEqual(look(twice), { status: 'collected-later', orderId, extraMsat: 5_000 });
  // Once it is recorded as owed, only what comes after it is new.
  const later = (fields) => observer(journal, '11', fields);
  assert.deepEqual(later(twice).recordLaterPayment(orderId), { status: 'recorded-later', orderId, extraMsat: 5_000 });
  assert.equal(look(twice).status, 'nothing-later');
  const claim = {
    orderId, paymentId, amountMsat: 5_000, network: fixtureProfile.network, provider: fixtureProfile.receiver, reason: 'paid-again',
    approvalId: 'fixture-lnd-approval', payoutId: 'fixture-lnd-payout', destination: 'fixture-lnd-destination',
  };
  assert.equal(journal.beginCompensation(claim).executionAuthorized, true);
  const thrice = { amt_paid_msat: '11000', htlcs: [...twice.htlcs, htlc('SETTLED', '1000', '14')] };
  for (const step of ['findLaterPayment', 'recordLaterPayment']) assert.equal(later(thrice)[step](orderId).extraMsat, 1_000);
  assert.equal(later(thrice).recordLaterPayment(orderId).status, 'waits-for-refund');
  journal.observeCompensation(orderId, { ...claim, state: 'confirmed', receiptId: 'fixture-lnd-receipt' });
  assert.equal(later(thrice).recordLaterPayment(orderId).status, 'recorded-later');
  assert.deepEqual(journal.readLaterPayments(orderId).map(({ amountMsat }) => amountMsat), [5_000, 1_000]);
  assert.equal(look(twice).status, 'invalid-observation');
  // The journal keeps the first payment, and an observation still reports only that one.
  assert.equal(observer(journal, '11', twice).observeOrder(orderId).status, 'job-recorded');
  assert.equal(journal.readOrder(orderId).paidMsat, 5_000);
  for (const fields of [{ state: 'OPEN' }, { r_hash: 'other' }, { state: 'CANCELED', htlcs: [htlc('SETTLED', '2500')] }]) {
    assert.equal(look(fields).status, 'invalid-observation');
  }
  assert.equal(createLndFixtureObserver({ journal, readFixtureLookup: () => null }).findLaterPayment(orderId).status, 'unobserved');
  // Every reader has to answer for this invoice of this provider.
  const answer = { paymentId, ...fixtureProfile, invoiceMsat: 5_000, state: 'settled', paidMsat: 12_000 };
  const read = (readFixtureInvoice) => createSyntheticLightningObserver({ journal, readFixtureInvoice }).findLaterPayment(orderId).status;
  assert.equal(read(() => answer), 'collected-later');
  for (const wrong of [{ paymentId: 'fixture-other' }, { network: 'fixture-other' }, { receiver: 'fixture-other' }, { invoiceMsat: 1 }]) {
    assert.equal(read(() => ({ ...answer, ...wrong })), 'invalid-observation');
  }
  assert.equal(read(() => { throw new Error('refused'); }), 'unavailable');
  assert.equal(observer(journal, '11').findLaterPayment('fixture-lnd-other-order').status, 'unknown-order');
});
