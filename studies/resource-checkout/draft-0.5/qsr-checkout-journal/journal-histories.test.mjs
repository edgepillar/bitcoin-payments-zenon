import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixtureCancelFuseProfile, fixtureProfile } from './fixture-profiles.mjs';
import { createJournal, readReconciliation, reopenJournal } from './journal.mjs';
import { createSyntheticAgreementReader } from './synthetic-zenon-observations.mjs';

// Random histories interleave several orders with foreign account blocks, lost replies, clock jumps and reopens on two
// replicas of one journal. After every step the journal must agree with a small model of what really happened. At the
// end every history must wind down to an idle account with all of its stock back.
// Set JOURNAL_HISTORY_OFFSET to explore other seeds. A failure names its seed and last steps.
const scratch = process.env.SPV_TASK_SCRATCH;
assert.ok(scratch, 'The random histories require registered scratch files');
const offset = Number(process.env.JOURNAL_HISTORY_OFFSET ?? 0);
const steps = 55;
const historiesPerProfile = 4;
const lot = 12;
const depth = 30;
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
  'existing claim', 'missed delivery deadline', 'not eligible', 'invalid settlement time'].join('|'));
const weights = {
  quote: 4, settle: 4, begin: 5, sign: 5, broadcast: 5, observe: 5, timeout: 2, refund: 2, cancel: 3, collect: 4,
  supersede: 3, foreignBlock: 1, wait: 3, reopen: 1,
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
  let fault = rough ? 0.2 : 0.05;
  const usually = (probability) => fault === 0 || chance(probability);
  const orders = [];
  const blocks = new Map();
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
    blocks.set(chain.frontierHeight, { id: frontierId, accountHeight: chain.frontierHeight, momentumHeight: chain.height });
    return chain.height;
  };
  const options = {
    clock: () => now, readFixtureAnchor: view, readFixtureAccountFrontier: view, readFixtureProviderPlasma: view,
  };
  // Two replicas share the file, and every step may use either of them.
  const replicas = [createJournal(path, { ...options, policy: terms }), reopenJournal(path, options)];
  let journal = replicas[0];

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

  // The operation of an order that has not been applied yet, and the account height it needs.
  function unapplied(order) {
    const { orderId, fuseId, fuseSlot, eligibleHeight, cancelId, cancelSlot, cancelHeight, receiveId, receiveSlot } = order;
    if (cancelHeight) {
      if (order.recovered || (!receiveId && order.movedPast !== undefined)) return null;
      return { operation: 'Receive', operationId: receiveId ?? null, slot: receiveId ? receiveSlot : cancelSlot + 1 };
    }
    if (cancelId) return { operation: 'CancelFuse', operationId: cancelId, slot: cancelSlot };
    const { job, inventory } = journal.readOrder(orderId);
    return !eligibleHeight && job === 'unresolved' && inventory === 'committed' ?
      { operation: 'Fuse', operationId: fuseId, slot: fuseSlot } : null;
  }

  const verify = (order) => {
    const { beneficiary, eligibleHeight } = order;
    const before = journal.readOrder(order.orderId);
    const disagree = terms.observationReaders !== undefined && !usually(0.8);
    const after = journal.observeDelivery({ ...base(order), ...evidence(order.fuse), receiver, beneficiary, eligibleHeight },
      fusion(order, disagree));
    if (disagree) assert.deepEqual(after, before);
    if (after.job === 'delivered') order.verifiedAt ??= now;
  };
  const cancel = (order) => {
    const { earliestHeight } = journal.readReclaimTerms(order.orderId);
    if (usually(0.6)) chain.height = Math.max(chain.height, earliestHeight);
    const cancelId = id('cancel');
    const started = attempt(() => journal.beginCancellation({ ...base(order), receiver, cancelId, height: chain.height },
      { ...guarded(), sourceObservation: fusion(order) }));
    if (!started?.executionAuthorized) return;
    assert.ok(chain.height >= earliestHeight && chain.height >= (order.minEligibleHeight ?? 0));
    Object.assign(order, { cancelId, cancelSlot: chain.frontierHeight + 1, returnId: id('return') });
    order.cancelTerms = { ...base(order), cancelId, eligibleHeight: earliestHeight, plasmaContract, qsrToken };
    if (chance(fault)) return;
    order.cancel = publish('Cancel', order, order.cancelTerms);
    if (chance(fault)) return;
    order.cancelHeight = extend(cancelId);
    if (chance(2 * fault)) {
      // Another wallet on the same account may receive the refund by itself.
      const receiveId = id('foreign-receive');
      order.foreignReceive = { id: receiveId, height: extend(receiveId) };
    }
  };
  const reclaim = (order, { id: receiveId, height, signed }) => {
    const { returnId, cancelHeight } = order;
    const receive = {
      ...(signed ? evidence(signed) : {}), id: receiveId, returnId, owner, token: qsrToken, allocationUnits: lot, height,
      state: 'spendable',
    };
    return journal.observeReclaim({
      ...order.cancelTerms, ...evidence(order.cancel), receiver, returnId, receiveId, cancelHeight, kind: 'spendable-return',
      receiveHeight: height, receivePayloadSha256: signed?.payloadSha256, receiveAccountFrontier: signed?.accountFrontier,
    }, cancellation(order, receive)).inventory;
  };
  const collect = (order) => {
    const { foreignReceive, movedPast } = order;
    if (foreignReceive) {
      // The journal adopts the receive of another wallet only behind a recorded foreign block and without an own intent.
      const adopted = movedPast !== undefined && !order.receiveId;
      assert.equal(reclaim(order, foreignReceive), adopted ? 'recovered' : 'committed');
      if (adopted) order.recovered = true;
      if (adopted || !chance(0.3)) return;
    }
    const receiveId = id('receive');
    const fields = { ...order.cancelTerms, returnId: order.returnId, receiveId, cancelHeight: order.cancelHeight };
    const started = journal.beginReturnReceive({ ...fields, receiver }, cancellation(order), view());
    if (!started?.executionAuthorized) return;
    assert.ok(chain.frontierId === order.cancelId || chain.frontierHeight >= movedPast);
    Object.assign(order, { receiveId, receiveSlot: chain.frontierHeight + 1 });
    if (chance(fault)) return;
    const signed = publish('Receive', order, fields);
    // The node refuses to receive the same refund twice.
    if (foreignReceive || chance(fault)) return;
    assert.equal(reclaim(order, { id: receiveId, height: extend(receiveId), signed }), 'recovered');
    order.recovered = true;
  };
  const supersede = (order) => {
    const { operation, operationId, slot } = unapplied(order);
    const block = blocks.get(slot);
    if (!block) {
      // The operator takes the height with another block, so the lost operation can never use it.
      if (usually(0.5)) extend(id('replacement'));
      return;
    }
    if (usually(0.7)) chain.height = Math.max(chain.height, block.momentumHeight + depth);
    const proven = chain.height >= block.momentumHeight + depth;
    if (operation === 'Fuse' && usually(0.7)) attempt(() => journal.recordDeliveryTimeout(order.orderId));
    if (!unapplied(order)) return;
    const allowed = operation !== 'Fuse' || journal.readOrder(order.orderId).liability !== null;
    const record = attempt(() => journal.recordSupersededOperation({ orderId: order.orderId, operation },
      witness('AccountBlock', block.id, { block })));
    assert.equal(record !== null, proven && allowed);
    if (record === null) return;
    assert.deepEqual([record.operationId, record.blockId, record.accountHeight], [operationId, block.id, slot]);
    order.superseded.push(operation);
    if (operation === 'CancelFuse') order.cancelId = undefined;
    if (operation === 'Receive') Object.assign(order, { receiveId: undefined, movedPast: slot });
  };

  // An action returns false when it has nothing to do, and the step is drawn again.
  const act = (candidates, action) => {
    const order = pick(orders.filter(candidates));
    return order ? action(order) : false;
  };
  const actions = {
    quote() {
      const quoted = { orderId: id('order'), beneficiary: id('beneficiary'), paymentId: id('payment') };
      if (chance(0.6)) quoted.minEligibleHeight = chain.height + 3_600;
      const taskDeadlineAt = chance(0.3) ? now + pick([10_000, 60_000, 200_000]) : undefined;
      const accepted = attempt(() => journal.quote({ ...quoted, taskDeadlineAt }));
      if (accepted) orders.push({ ...quoted, createdAt: accepted.createdAt, superseded: [] });
    },
    settle: () => act(({ paid }) => !paid, (order) => {
      order.paid = pick([price, price, price, price + 1, 2 * price, 2 * price + 1]);
      // A lagging Lightning clock can date the payment before its order. Only an approval may record that.
      const lagging = chance(fault / 2);
      const settlement = {
        paymentId: order.paymentId, network, receiver, amountMsat: order.paid, settledAt: lagging ? order.createdAt - 1 : now,
      };
      if (lagging) assert.equal(attempt(() => journal.acceptSettlement(settlement)), null);
      const { job, expiresAt, deliveryDeadlineAt } = journal.acceptSettlement(settlement,
        lagging ? { timeApprovalId: id('time-approval') } : {});
      Object.assign(order, { deadline: deliveryDeadlineAt, lagging });
      assert.equal(job, !lagging && now < expiresAt && order.paid <= 2 * price ? 'ready' : null);
    }),
    begin: () => act(({ paid, fuseId, orderId }) =>
      paid && (!fuseId || chance(0.1)) && journal.readOrder(orderId).job !== null, (order) => {
      const fuseId = id('fuse');
      const { executionAuthorized, status } = journal.beginFulfillment(order.orderId, fuseId, guarded());
      if (status === 'account-held') assert.ok(uncertain() > 0, 'a free account refused work');
      if (!executionAuthorized) return;
      assert.ok(now < order.deadline && order.fuseId === undefined);
      Object.assign(order, { fuseId, fuseSlot: chain.frontierHeight + 1 });
    }),
    sign: () => act(({ fuseId, fuse }) => fuseId && !fuse, (order) => {
      if (!journal.checkFuseSigningFrontier(order.orderId, view())) return;
      if (terms.requireProviderPlasma) assert.ok(now < order.deadline && !order.granted);
      order.granted = true;
      const { beneficiary, minEligibleHeight } = order;
      if (!chance(fault)) order.fuse = sign('Fuse', order, { ...base(order), beneficiary, minEligibleHeight });
    }),
    broadcast: () => act(({ fuse, eligibleHeight }) => fuse && !eligibleHeight, (order) => {
      if (!journal.authorizeFusePublication(order.orderId, order.fuse, view()).publicationAuthorized) return;
      assert.equal(chain.frontierId, order.fuse.accountFrontier.frontierId, 'a Fuse was published on a moved frontier');
      if (!chance(fault)) order.eligibleHeight = extend(order.fuseId) + 3_600 - (chance(0.4) ? 50 : 0);
    }),
    observe: () => act(({ eligibleHeight, verifiedAt }) => eligibleHeight && (!verifiedAt || chance(0.1)), verify),
    timeout: () => act(({ paid, verifiedAt, receiptId }) => paid && !receiptId && (!verifiedAt || chance(0.1)), (order) => {
      attempt(() => journal.recordDeliveryTimeout(order.orderId));
    }),
    refund: () => act(({ paid, orderId }) => paid && journal.readOrder(orderId).liability !== null, (order) => {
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
    }),
    cancel: () => act(({ cancelId, orderId }) => !cancelId && journal.readReclaimTerms(orderId), cancel),
    collect: () => act(({ cancelHeight, recovered }) => cancelHeight && !recovered, collect),
    supersede: () => act((order) => unapplied(order) && chance(0.5), supersede),
    foreignBlock: () => (chance(2 * fault) ? void extend(id('block')) : false),
    wait() {
      now += pick(rough ? [1, 20_000, 60_000, 130_000] : [1, 1_000, 5_000, 20_000]);
      chain.height += pick([0, 1, 3]);
    },
    reopen() {
      const index = replicas.indexOf(journal);
      journal.close();
      replicas[index] = reopenJournal(path, options);
      journal = replicas[index];
    },
  };

  function check() {
    const totals = { committed: 0, reserved: 0, claims: 0, open: 0, closed: 0 };
    const unfinished = [];
    for (const order of orders) {
      const record = journal.readOrder(order.orderId);
      const { job, liability, inventory } = record;
      const started = order.granted || (order.fuseId && !terms.requireProviderPlasma);
      if (order.paid) assert.ok(job !== null || liability !== null, 'a payment has neither a job nor a claim');
      if (order.superseded.includes('Fuse')) {
        assert.equal(inventory, 'released', 'a superseded Fuse kept its lot');
      } else if (started && !order.recovered) {
        assert.equal(inventory, 'committed', 'a lot was freed although its Fuse may exist');
      }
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
      const paidOut = Boolean(journal.readCompensation(order.orderId)?.payoutReceiptId);
      if (inventory === 'committed' || (liability !== null && !paidOut)) {
        const idle = inventory === 'committed' && !order.cancelId ? journal.readReclaimTerms(order.orderId) : null;
        unfinished.push([order.orderId, idle?.earliestHeight]);
      }
      if (liability !== null) {
        const amount = owed(order, record);
        if (order.refunded !== undefined) assert.equal(order.refunded, amount, 'an approved refund changed its amount');
        totals.claims += 1;
        totals[paidOut ? 'closed' : 'open'] += amount;
      }
    }
    const { committed, reserved, claims, open, closed } = totals;
    assert.ok(uncertain() <= 1, 'two operations with unknown outcomes share the account');
    const { committedUnits, reservedUnits, availableUnits, liabilities } = journal.snapshot();
    assert.deepEqual([committedUnits, reservedUnits, liabilities], [committed, reserved, claims]);
    assert.ok(availableUnits >= 0);
    const report = readReconciliation(path, { includePending: true });
    assert.deepEqual(report.pending.map(({ orderId, reclaimHeight }) => [orderId, reclaimHeight]).sort(), unfinished.sort(),
      'the report does not list exactly the orders that still need a step');
    assert.equal(report.providerAccount.status, uncertain() === 0 ? 'idle' : 'held');
    assert.equal(report.stages.inconsistent, 0);
    assert.deepEqual([report.paymentLiabilities.amountMsat, report.compensationPaid.amountMsat], [String(open), String(closed)]);
  }

  // No history may leave a paid order without an outcome, a lot out of reach or the account held.
  function windDown() {
    fault = 0;
    now += 1_000_000;
    for (const { orderId, paid } of orders) {
      if (paid) attempt(() => journal.recordDeliveryTimeout(orderId));
      const { job, liability } = journal.readOrder(orderId);
      if (paid) assert.ok(job === 'delivered' || liability !== null, 'a paid order has no outcome after its deadline');
    }
    for (let round = 0; round < 8 && journal.snapshot().committedUnits > 0; round += 1) {
      for (const order of orders) {
        journal = pick(replicas);
        if (order.eligibleHeight && !order.verifiedAt) verify(order);
        if (!order.cancelId && journal.readReclaimTerms(order.orderId)) cancel(order);
        if (order.cancelHeight && !order.recovered) collect(order);
        if (unapplied(order)) supersede(order);
      }
    }
    assert.equal(journal.snapshot().committedUnits, 0, 'a lot can never be recovered');
    assert.equal(uncertain(), 0, 'the account can never be released');
  }

  return {
    close: () => replicas.forEach((replica) => replica.close()),
    run() {
      const taken = [];
      try {
        while (taken.length < steps) {
          const action = pick(plan);
          journal = pick(replicas);
          taken.push(action);
          if (actions[action]() === false) taken.pop();
          else check();
        }
        windDown();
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

test('the packaged histories reach every kind of claim, recovery and superseded operation', { skip: offset !== 0 }, () => {
  const delivered = reached.filter(({ verifiedAt }) => verifiedAt);
  assert.ok(delivered.some(({ verifiedAt, deadline }) => verifiedAt < deadline));
  assert.ok(delivered.some(({ verifiedAt, deadline }) => verifiedAt >= deadline));
  assert.ok(reached.some(({ eligibleHeight, minEligibleHeight }) => eligibleHeight < minEligibleHeight));
  assert.ok(reached.some(({ refunded, recovered }) => refunded && recovered));
  assert.deepEqual([...new Set(reached.flatMap(({ superseded }) => superseded))].sort(), ['CancelFuse', 'Fuse', 'Receive']);
  assert.ok(reached.some(({ foreignReceive, recovered }) => foreignReceive && recovered));
  assert.ok(reached.some(({ lagging, refunded }) => lagging && refunded));
});
