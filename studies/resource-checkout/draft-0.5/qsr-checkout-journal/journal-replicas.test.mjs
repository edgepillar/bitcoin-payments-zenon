import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { fixtureFuseProfile, fixtureProfile } from './fixture-profiles.mjs';
import { createJournal, readReconciliation, reopenJournal } from './journal.mjs';

// Three worker threads open one journal file and request the same transition at the same moment.
const replicas = 3;
const rounds = 4;
const lot = 12;
const { chainId, owner } = fixtureFuseProfile;
const { network, receiver } = fixtureProfile;
const [arrivals, clock, height, frontierHeight] = [0, 1, 2, 3];

function options(shared) {
  const view = () => ({
    chainId, owner, anchorId: `fixture-anchor-${shared[height]}`, height: shared[height], momentumVersion: 2,
    nextFusionPrice: 1_000, availablePlasma: 5_000_000, frontierId: `fixture-block-${shared[frontierHeight]}`,
    frontierHeight: shared[frontierHeight],
  });
  return {
    clock: () => shared[clock], readFixtureAnchor: view, readFixtureAccountFrontier: view, readFixtureProviderPlasma: view,
  };
}

function runReplica({ path, shared }) {
  let journal;
  const answer = (turn, action) => {
    // Wait until every replica has arrived, then start together.
    Atomics.add(shared, arrivals, 1);
    Atomics.notify(shared, arrivals);
    for (let seen = Atomics.load(shared, arrivals); seen < turn * replicas; seen = Atomics.load(shared, arrivals)) {
      Atomics.wait(shared, arrivals, seen);
    }
    try {
      parentPort.postMessage({ value: action() });
    } catch (error) {
      parentPort.postMessage({ error: error.message });
    }
  };
  parentPort.on('message', ({ turn, method, args }) => answer(turn, () => journal[method](...args)));
  answer(1, () => {
    journal = reopenJournal(path, options(shared));
    return 'open';
  });
}

if (!isMainThread) {
  runReplica(workerData);
} else {
  test('three concurrent replicas never both receive an authority', { timeout: 120_000 }, async (t) => {
    const scratch = process.env.SPV_TASK_SCRATCH;
    assert.ok(scratch, 'The replica case requires registered scratch files');
    const path = join(scratch, 'replicas.sqlite');
    const shared = new Int32Array(new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT));
    shared.set([0, 10_000, 10, 5]);
    createJournal(path, {
      ...options(shared), policy: {
        inventoryUnits: rounds * lot, allocationUnits: lot, priceMsat: 5_000, quoteLifetimeMs: 60_000, maxUnpaidQuotes: 1,
        maxReservedUnits: lot, serializeProviderAccount: true, requireFuseFrontier: true, requireCancelFrontier: true,
        requireReturnReceive: true, requireProviderPlasma: true,
      },
    }).close();
    // The replicas open a journal that an earlier version wrote, while another writer holds it.
    const writer = new DatabaseSync(path);
    writer.exec(`PRAGMA busy_timeout = 5000; DROP TABLE settlement_approvals; DROP TABLE canceled_invoices;
      DROP TABLE failed_payouts;
      DROP TABLE partial_payouts;
      DROP TABLE payout_decisions;
      DROP TABLE later_payments;
      DROP TABLE refund_invoices;
      DROP TABLE final_fuses;
      ALTER TABLE fuse_frontiers DROP COLUMN planned_price;
      ALTER TABLE cancel_frontiers DROP COLUMN planned_price;
      ALTER TABLE receive_frontiers DROP COLUMN planned_price;
      PRAGMA user_version = 17; BEGIN EXCLUSIVE;`);

    const threads = Array.from({ length: replicas }, () => new Worker(new URL(import.meta.url), { workerData: { path, shared } }));
    t.after(() => Promise.all(threads.map((thread) => thread.terminate())));
    const answers = () => Promise.all(threads.map(async (thread) => (await once(thread, 'message'))[0]));
    let turn = 1;
    const opened = answers();
    while (Atomics.load(shared, arrivals) < replicas) await delay(5);
    // First nobody can read. Then everybody reads the old version, but nobody can write the upgrade yet.
    await delay(100);
    writer.exec('COMMIT; BEGIN IMMEDIATE;');
    await delay(300);
    writer.exec('COMMIT;');
    writer.close();
    assert.deepEqual(await opened, Array(replicas).fill({ value: 'open' }));
    assert.equal(readReconciliation(path).schemaVersion, 33);
    const race = (request) => {
      turn += 1;
      const replies = answers();
      for (const [index, thread] of threads.entries()) {
        const [method, ...args] = request(index);
        thread.postMessage({ turn, method, args });
      }
      return replies;
    };
    // Exactly one replica may win. Every other answer must match the expected refusal.
    const single = (results, wins, refusal) => {
      const winners = results.filter(({ value }) => value && wins(value));
      assert.equal(winners.length, 1, JSON.stringify(results));
      for (const result of results) if (result !== winners[0]) refusal(result);
      return winners[0].value;
    };

    for (let round = 1; round <= rounds; round += 1) {
      const name = (kind, index) => `fixture-${kind}-${round}-${index}`;
      const order = single(await race((index) => ['quote', {
        orderId: name('order', index), beneficiary: name('beneficiary', index), paymentId: name('payment', index),
      }]), () => true, ({ error }) => assert.match(error, /admission refused/));
      const { orderId, beneficiary, paymentId, amountMsat } = order;

      const settlement = { paymentId, network, receiver, amountMsat, settledAt: shared[clock] };
      const settled = await race(() => ['acceptSettlement', settlement]);
      for (const { value } of settled) assert.deepEqual(value, settled[0].value);
      assert.equal(settled[0].value.job, 'ready');

      const view = options(shared).readFixtureAccountFrontier();
      const guarded = { requiresPreparedPayload: true, accountFrontier: view, plasmaPrice: 1_000 };
      const { fuseId: first } = single(await race((index) => ['beginFulfillment', orderId, name('fuse', index), guarded]),
        ({ executionAuthorized }) => executionAuthorized, ({ value }) => assert.equal(value.status, 'unresolved'));
      // One replica asks for the signature while the others replace the block. No block may be both signed and given up.
      const [grant, ...others] = await race((index) => (index === 0 ? ['checkFuseSigningFrontier', orderId, first, view] :
        ['beginFulfillment', orderId, name('replacement', index), { ...guarded, replaces: first }]));
      const replacements = others.filter(({ value }) => value.executionAuthorized);
      assert.equal(replacements.length, grant.value ? 0 : 1, JSON.stringify([grant, others]));
      const fuseId = grant.value ? first : replacements[0].value.fuseId;
      if (!grant.value) {
        single(await race(() => ['checkFuseSigningFrontier', orderId, fuseId, view]), (granted) => granted === true,
          ({ value }) => assert.equal(value, false));
      }

      const terms = { orderId, fuseId, chainId, owner, allocationUnits: lot };
      const accountFrontier = { chainId, owner, frontierId: view.frontierId, frontierHeight: view.frontierHeight };
      const signed = (index) => {
        const payload = Buffer.from(`${fuseId} signed by replica ${index}`);
        return {
          ...terms, beneficiary, accountFrontier, providerPlasma: { price: 1_000, amount: 52_500 }, payload,
          payloadSha256: createHash('sha256').update(payload).digest('hex'),
        };
      };
      const { payloadSha256 } = single(await race((index) => ['authorizeFusePublication', orderId, signed(index), view]),
        ({ publicationAuthorized }) => publicationAuthorized, ({ value }) => assert.equal(value, null));

      // The Fuse lands, but nobody verifies it before the deadline. A timeout and the late observation then race.
      shared[height] += 1;
      shared[frontierHeight] += 1;
      shared[clock] = settled[0].value.deliveryDeadlineAt;
      const delivery = { ...terms, receiver, beneficiary, eligibleHeight: 3_600 + round, payloadSha256, accountFrontier };
      for (const { error } of await race((index) => (index === 0 ? ['observeDelivery', delivery] : ['recordDeliveryTimeout', orderId]))) {
        assert.equal(error, undefined);
      }
      const approval = (index) => ({
        orderId, paymentId, amountMsat, network, provider: receiver, reason: 'delivery-timeout', fuseId,
        approvalId: name('approval', index), payoutId: name('payout', index), destination: name('destination', index),
      });
      const conflict = ({ error }) => assert.match(error, /conflicts with the original payout/);
      const { approvalId, payoutId, destination } = single(await race((index) => ['beginCompensation', approval(index)]),
        ({ executionAuthorized }) => executionAuthorized, conflict);
      // The payout fails while two replicas already ask for another one. At most one of them may get it.
      const failed = { ...approval(0), approvalId, payoutId, destination, state: 'failed' };
      const [, ...retries] = await race((index) => (index === 0 ? ['observeCompensation', orderId, failed] :
        ['beginCompensation', approval(10 + index)]));
      const winners = retries.filter(({ value }) => value?.executionAuthorized);
      assert.ok(winners.length <= 1, JSON.stringify(retries));
      for (const retry of retries) if (!winners.includes(retry)) conflict(retry);
      if (winners.length === 0) {
        single(await race((index) => ['beginCompensation', approval(20 + index)]), ({ executionAuthorized }) => executionAuthorized, conflict);
      }

      const report = readReconciliation(path, { orderId });
      assert.deepEqual([report.order.job, report.order.liability, report.order.inventory], ['delivered', 'delivery-timeout', 'committed']);
      assert.deepEqual(report.paymentLiabilities, { count: round, amountMsat: String(round * amountMsat) });
      assert.deepEqual(report.providerAccount, { status: 'idle' });
      assert.equal(report.inventory.committedUnits, round * lot);
    }
  });
}
