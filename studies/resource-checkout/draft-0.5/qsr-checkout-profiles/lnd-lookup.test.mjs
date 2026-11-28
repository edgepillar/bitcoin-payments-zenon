import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { createJournal, reopenJournal } from '../qsr-checkout-journal/journal.mjs';
import { fixtureProfile } from '../qsr-checkout-journal/fixture-profiles.mjs';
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
    order, journal, reopen: () => open(reopenJournal), setTime: (time) => { now = time; },
  };
}

function observer(journal, settleDate) {
  return createLndFixtureObserver({
    journal,
    readFixtureLookup(lookup) {
      assert.deepEqual(lookup, { method: 'GET', path: '/v1/invoice/' + hash });
      return {
        network: fixtureProfile.network, issuer: fixtureProfile.receiver,
        invoice: {
          r_hash: Buffer.from(hash, 'hex').toString('base64'),
          value_msat: '5000', amt_paid_msat: '5000', state: 'SETTLED', settle_date: settleDate,
        },
      };
    },
  });
}

test('LND accepts the creation second and preserves one ready job across SQLite reopen', (t) => {
  const { order, journal, reopen, setTime } = createOrder(t, 'lnd-same-second');
  setTime(11_800);
  assert.equal(observer(journal, '10').observeOrder(orderId).status, 'invalid-observation');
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
