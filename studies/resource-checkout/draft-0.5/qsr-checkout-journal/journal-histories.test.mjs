import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixtureCancelFuseProfile, fixtureProfile } from './fixture-profiles.mjs';
import { createJournal, readReconciliation, reopenJournal } from './journal.mjs';
import { createSyntheticAgreementReader } from './synthetic-zenon-observations.mjs';

// Random histories interleave several orders with foreign account blocks, lost replies, clock jumps and reopens.
// After every step the journal must agree with a small model of what really happened.
// Set JOURNAL_HISTORY_OFFSET to explore other seeds. A failure names its seed and last steps.
const scratch = process.env.SPV_TASK_SCRATCH;
assert.ok(scratch, 'The random histories require registered scratch files');
const offset = Number(process.env.JOURNAL_HISTORY_OFFSET ?? 0);
const steps = 55;
const historiesPerProfile = 4;
const lot = 12;
const price = 5_000;
const { chainId, owner, plasmaContract, qsrToken } = fixtureCancelFuseProfile;
const { network, receiver } = fixtureProfile;
const observerIds = ['fixture-observer-a', 'fixture-observer-b'];
const policy = {
  inventoryUnits: 4 * lot, allocationUnits: lot, priceMsat: price, quoteLifetimeMs: 60_000, minDeliveryMs: 20_000,
  maxUnpaidQuotes: 3, maxReservedUnits: 4 * lot, serializeProviderAccount: true, requireFuseFrontier: true,
  requireCancelFrontier: true, requireReturnReceive: true, compensateDeliveryShortfall: true,
};
const refusals = new RegExp(['account held', 'admission refused', 'no time for delivery', 'not been established or reached',
  'existing claim', 'not eligible'].join('|'));
const weights = {
  quote: 4, settle: 4, begin: 5, sign: 5, broadcast: 5, observe: 5, timeout: 2, refund: 2, cancel: 3, collect: 4,
  foreignBlock: 1, wait: 3, reopen: 1,
};
const plan = Object.entries(weights).flatMap(([name, weight]) => Array(weight).fill(name));

function randomSource(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 2 ** 32;
  };
}

function createHistory(path, seed, terms) {
  const random = randomSource(seed);
  const chance = (probability) => random() < probability;
  const pick = (items) => items[Math.floor(random() * items.length)];
  // Odd seeds mostly finish their orders. Even seeds lose replies, move the account and miss deadlines.
  const rough = seed % 2 === 0;
  const fault = rough ? 0.2 : 0.02;
  const orders = [];
  const chain = { height: 100, frontierId: 'fixture-frontier', frontierHeight: 5 };
  let now = 10_000;
  let count = 0;
  const id = (kind) => {
    count += 1;
    return `fixture-${kind}-${seed}-${count}`;
  };
  const view = () => ({
    ...chain, chainId, owner, anchorId: `fixture-anchor-${chain.height}`, momentumVersion: 2,
    nextFusionPrice: 1_000, availablePlasma: 5_000_000,
  });
  const extend = (frontierId) => {
    chain.height += 1;
    chain.frontierHeight += 1;
    chain.frontierId = frontierId;
    return chain.height;
  };
  const options = {
    clock: () => now, readFixtureAnchor: view, readFixtureAccountFrontier: view, readFixtureProviderPlasma: view,
  };
  let journal = createJournal(path, { ...options, policy: terms });

  const guarded = () => ({ requiresPreparedPayload: true, accountFrontier: view() });
  // Operations whose outcome on the provider account is not known yet.
  const uncertain = () => orders.filter(({ orderId, cancelId }) => {
    const { job, liability, inventory } = journal.readOrder(orderId);
    return inventory === 'committed' && (cancelId || (job === 'unresolved' && liability !== 'delivery-shortfall'));
  }).length;
  const attempt = (action) => {
    try {
      return action();
    } catch (error) {
      if (!refusals.test(error.message)) throw error;
      if (error.message.includes('account held')) assert.ok(uncertain() > 0, 'a free account refused work');
      return null;
    }
  };
  function sign(operation, order, fields) {
    const { accountFrontier, providerPlasma } = journal[`read${operation}Preparation`](order.orderId);
    const payload = Buffer.from(JSON.stringify({ operation, ...fields }));
    const payloadSha256 = createHash('sha256').update(payload).digest('hex');
    return { ...fields, accountFrontier, providerPlasma, payload, payloadSha256 };
  }
  function publish(operation, order, fields) {
    assert.equal(journal[`check${operation}SigningFrontier`](order.orderId, view()), true);
    const signed = sign(operation, order, fields);
    assert.equal(journal[`authorize${operation}Publication`](order.orderId, signed, view()).publicationAuthorized, true);
    return signed;
  }
  function witness(operation, operationId, facts, disagree = false) {
    const read = (error) => ({ ...view(), ...facts, ...(error ? { payloadSha256: '0'.repeat(64) } : {}) });
    if (!terms.observationReaders) return read(false);
    return createSyntheticAgreementReader({
      operation, readFixtureAnchor: view,
      readers: observerIds.map((observer, index) => ({ id: observer, read: () => read(disagree && index === 1) })),
    })(operationId);
  }
  const base = (order) => ({ orderId: order.orderId, fuseId: order.fuseId, chainId, owner, allocationUnits: lot });
  const evidence = ({ payloadSha256, accountFrontier }) => ({ payloadSha256, accountFrontier });
  const fusion = (order, disagree) => witness('Fuse', order.fuseId, {
    ...evidence(order.fuse), contract: { method: 'Fuse', state: 'applied', fuseId: order.fuseId },
    entry: {
      id: order.fuseId, owner, beneficiary: order.beneficiary, allocationUnits: lot, eligibleHeight: order.eligibleHeight,
    },
  }, disagree);
  const cancellation = ({ fuseId, cancelId, cancel, cancelHeight, returnId }, receive) => witness('CancelFuse', cancelId, {
    ...evidence(cancel), ...(receive ? { receive } : {}),
    contract: { method: 'CancelFuse', state: 'applied', id: cancelId, fuseId, owner, height: cancelHeight },
    returnSend: { id: returnId, cancelId, source: plasmaContract, recipient: owner, token: qsrToken, allocationUnits: lot },
  });
  // An overpaid order that was delivered in time owes the excess. Every other claim owes the whole payment.
  const owed = (order, { job, liability }) => (liability === 'overpaid' && job === 'delivered' ? order.paid - price : order.paid);

  // An action returns false when it has nothing to do, and the step is drawn again.
  const actions = {
    quote() {
      const order = { orderId: id('order'), beneficiary: id('beneficiary'), paymentId: id('payment') };
      if (chance(0.6)) order.minEligibleHeight = chain.height + 3_600;
      const taskDeadlineAt = chance(0.3) ? now + pick([10_000, 60_000, 200_000]) : undefined;
      if (attempt(() => journal.quote({ ...order, taskDeadlineAt }))) orders.push(order);
    },
    settle() {
      const order = pick(orders.filter(({ paid }) => !paid));
      if (!order) return false;
      order.paid = pick([price, price, price, price + 1, 2 * price, 2 * price + 1]);
      const { job, expiresAt, deliveryDeadlineAt } = journal.acceptSettlement({
        paymentId: order.paymentId, network, receiver, amountMsat: order.paid, settledAt: now,
      });
      order.deadline = deliveryDeadlineAt;
      assert.equal(job, now < expiresAt && order.paid <= 2 * price ? 'ready' : null);
    },
    begin() {
      const order = pick(orders.filter(({ paid, fuseId, orderId }) =>
        paid && (!fuseId || chance(0.1)) && journal.readOrder(orderId).job !== null));
      const fuseId = id('fuse');
      if (!order) return false;
      const { executionAuthorized, status } = journal.beginFulfillment(order.orderId, fuseId, guarded());
      if (status === 'account-held') assert.ok(uncertain() > 0, 'a free account refused work');
      if (!executionAuthorized) return;
      assert.ok(now < order.deadline && order.fuseId === undefined);
      order.fuseId = fuseId;
    },
    sign() {
      const order = pick(orders.filter(({ fuseId, fuse }) => fuseId && !fuse));
      if (!order) return false;
      if (!journal.checkFuseSigningFrontier(order.orderId, view())) return;
      if (terms.requireProviderPlasma) assert.ok(now < order.deadline && !order.granted);
      order.granted = true;
      const { beneficiary, minEligibleHeight } = order;
      if (!chance(fault)) order.fuse = sign('Fuse', order, { ...base(order), beneficiary, minEligibleHeight });
    },
    broadcast() {
      const order = pick(orders.filter(({ fuse, eligibleHeight }) => fuse && !eligibleHeight));
      if (!order) return false;
      if (!journal.authorizeFusePublication(order.orderId, order.fuse, view()).publicationAuthorized) return;
      assert.equal(chain.frontierId, order.fuse.accountFrontier.frontierId, 'a Fuse was published on a moved frontier');
      if (!chance(fault)) order.eligibleHeight = extend(order.fuseId) + 3_600 - (chance(0.4) ? 50 : 0);
    },
    observe() {
      const order = pick(orders.filter(({ eligibleHeight, verifiedAt }) => eligibleHeight && (!verifiedAt || chance(0.1))));
      if (!order) return false;
      const { beneficiary, eligibleHeight } = order;
      const before = journal.readOrder(order.orderId);
      const disagree = terms.observationReaders !== undefined && chance(0.2);
      const after = journal.observeDelivery({ ...base(order), ...evidence(order.fuse), receiver, beneficiary, eligibleHeight },
        fusion(order, disagree));
      if (disagree) assert.deepEqual(after, before);
      if (after.job === 'delivered') order.verifiedAt ??= now;
    },
    timeout() {
      const order = pick(orders.filter(({ paid, verifiedAt, receiptId }) => paid && !receiptId && (!verifiedAt || chance(0.1))));
      if (!order) return false;
      attempt(() => journal.recordDeliveryTimeout(order.orderId));
    },
    refund() {
      const order = pick(orders.filter(({ paid, orderId }) => paid && journal.readOrder(orderId).liability !== null));
      if (!order) return false;
      const record = journal.readOrder(order.orderId);
      order.approval ??= { approvalId: id('approval'), payoutId: id('payout'), destination: id('destination') };
      const claim = {
        ...order.approval, orderId: order.orderId, paymentId: order.paymentId, amountMsat: owed(order, record), network,
        provider: receiver, reason: record.liability, fuseId: record.fuseId ?? undefined,
        shortfallHeight: record.shortfallHeight, minEligibleHeight: record.minEligibleHeight,
      };
      const { executionAuthorized } = journal.beginCompensation(claim);
      assert.equal(executionAuthorized, order.refunded === undefined);
      order.refunded ??= claim.amountMsat;
      order.receiptId ??= id('receipt');
      if (chance(0.7)) journal.observeCompensation(order.orderId, { ...claim, state: 'confirmed', receiptId: order.receiptId });
    },
    cancel() {
      const order = pick(orders.filter(({ cancelId, orderId }) => !cancelId && journal.readReclaimTerms(orderId)));
      if (!order) return false;
      const { earliestHeight } = journal.readReclaimTerms(order.orderId);
      if (chance(0.6)) chain.height = Math.max(chain.height, earliestHeight);
      const cancelId = id('cancel');
      const started = attempt(() => journal.beginCancellation({ ...base(order), receiver, cancelId, height: chain.height },
        { ...guarded(), sourceObservation: fusion(order) }));
      if (!started?.executionAuthorized) return;
      assert.ok(chain.height >= earliestHeight && chain.height >= (order.minEligibleHeight ?? 0));
      Object.assign(order, { cancelId, returnId: id('return'), receiveId: id('receive') });
      order.cancelTerms = { ...base(order), cancelId, eligibleHeight: earliestHeight, plasmaContract, qsrToken };
      order.cancel = publish('Cancel', order, order.cancelTerms);
      order.cancelHeight = extend(cancelId);
    },
    collect() {
      const order = pick(orders.filter(({ cancelHeight, recovered }) => cancelHeight && !recovered));
      if (!order) return false;
      const { returnId, receiveId, cancelHeight } = order;
      const fields = { ...order.cancelTerms, returnId, receiveId, cancelHeight };
      const started = journal.beginReturnReceive({ ...fields, receiver }, cancellation(order), view());
      if (!started?.executionAuthorized) return;
      const signed = publish('Receive', order, fields);
      const height = extend(receiveId);
      const receive = {
        ...evidence(signed), id: receiveId, returnId, owner, token: qsrToken, allocationUnits: lot, height, state: 'spendable',
      };
      const { inventory } = journal.observeReclaim({
        ...fields, ...evidence(order.cancel), receiver, kind: 'spendable-return', receiveHeight: height,
        receivePayloadSha256: signed.payloadSha256, receiveAccountFrontier: signed.accountFrontier,
      }, cancellation(order, receive));
      assert.equal(inventory, 'recovered');
      order.recovered = true;
    },
    foreignBlock() {
      if (!chance(2 * fault)) return false;
      extend(id('block'));
    },
    wait() {
      now += pick(rough ? [1, 20_000, 60_000, 130_000] : [1, 1_000, 5_000, 20_000]);
      chain.height += pick([0, 1, 3]);
    },
    reopen() {
      journal.close();
      journal = reopenJournal(path, options);
    },
  };

  function check() {
    const totals = { committed: 0, reserved: 0, claims: 0, open: 0, closed: 0 };
    for (const order of orders) {
      const record = journal.readOrder(order.orderId);
      const { job, liability, inventory } = record;
      const started = order.granted || (order.fuseId && !terms.requireProviderPlasma);
      if (order.paid) assert.ok(job !== null || liability !== null, 'a payment has neither a job nor a claim');
      if (started && !order.recovered) assert.equal(inventory, 'committed', 'a lot was freed although its Fuse may exist');
      if (liability === 'delivery-timeout') {
        assert.ok(now >= order.deadline && !(order.verifiedAt < order.deadline), 'a claim was recorded before its deadline');
        if (!started) assert.equal(inventory, 'released', 'a lot stayed committed although no Fuse can exist');
      }
      if (job === 'delivered' && liability === null) {
        assert.ok(order.verifiedAt < order.deadline, 'a late delivery has no claim');
        assert.ok(order.eligibleHeight >= (order.minEligibleHeight ?? 0), 'a short delivery has no claim');
        assert.equal(order.paid, price, 'an overpaid delivery has no claim');
      }
      if (inventory in totals) totals[inventory] += lot;
      if (liability !== null) {
        const amount = owed(order, record);
        if (order.refunded !== undefined) assert.equal(order.refunded, amount, 'an approved refund changed its amount');
        totals.claims += 1;
        totals[journal.readCompensation(order.orderId)?.payoutReceiptId ? 'closed' : 'open'] += amount;
      }
    }
    const { committed, reserved, claims, open, closed } = totals;
    assert.ok(uncertain() <= 1, 'two operations with unknown outcomes share the account');
    const { committedUnits, reservedUnits, availableUnits, liabilities } = journal.snapshot();
    assert.deepEqual([committedUnits, reservedUnits, liabilities], [committed, reserved, claims]);
    assert.ok(availableUnits >= 0);
    const report = readReconciliation(path);
    assert.equal(report.providerAccount.status, uncertain() === 0 ? 'idle' : 'held');
    assert.equal(report.stages.inconsistent, 0);
    assert.deepEqual([report.paymentLiabilities.amountMsat, report.compensationPaid.amountMsat], [String(open), String(closed)]);
  }

  return {
    close: () => journal.close(),
    run() {
      const taken = [];
      try {
        while (taken.length < steps) {
          const action = pick(plan);
          taken.push(action);
          if (actions[action]() === false) taken.pop();
          else check();
        }
        now += 1_000_000;
        for (const { orderId, paid } of orders) {
          if (paid) attempt(() => journal.recordDeliveryTimeout(orderId));
          const { job, liability } = journal.readOrder(orderId);
          if (paid) assert.ok(job === 'delivered' || liability !== null, 'a paid order has no outcome after its deadline');
        }
        check();
      } catch (error) {
        throw new Error(`Seed ${seed} failed at step ${taken.length}: ${taken.slice(-6).join(', ')}`, { cause: error });
      }
      return orders;
    },
  };
}

const profiles = [
  ['ordinary journals', {}],
  ['ordinary journals with paired observers', { observationReaders: observerIds }],
  ['provider Plasma journals', { requireProviderPlasma: true }],
  ['provider Plasma journals with paired observers', { requireProviderPlasma: true, observationReaders: observerIds }],
];
const reached = [];
for (const [index, [name, extra]] of profiles.entries()) {
  test(`random histories of ${name} keep every payment, lot and account hold accounted for`, (t) => {
    for (let number = index * historiesPerProfile + 1; number <= (index + 1) * historiesPerProfile; number += 1) {
      const history = createHistory(join(scratch, `history-${number}.sqlite`), offset + number, { ...policy, ...extra });
      t.after(() => history.close());
      reached.push(...history.run());
    }
  });
}

test('the packaged histories reach late, short, refunded and reclaimed deliveries', { skip: offset !== 0 }, () => {
  const delivered = reached.filter(({ verifiedAt }) => verifiedAt);
  assert.ok(delivered.some(({ verifiedAt, deadline }) => verifiedAt < deadline));
  assert.ok(delivered.some(({ verifiedAt, deadline }) => verifiedAt >= deadline));
  assert.ok(reached.some(({ eligibleHeight, minEligibleHeight }) => eligibleHeight < minEligibleHeight));
  assert.ok(reached.some(({ refunded, recovered }) => refunded && recovered));
});
