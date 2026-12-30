import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixtureCancelFuseProfile, fixtureProfile } from './fixture-profiles.mjs';
import { createJournal, PayoutConflictError, readReconciliation, reopenJournal } from './journal.mjs';
import { PayoutDecidedError } from './refund-rules.mjs';
import { createSyntheticAgreementReader } from './synthetic-zenon-observations.mjs';

// Random histories interleave several orders with foreign account blocks, chain rollbacks, Plasma price moves, lost
// replies, failed and partial payouts, refunds that arrive after all, second payments, clock jumps and reopens on two
// replicas of one journal. After every step the journal must agree with a small model of what really happened. At the end every history must wind down to an idle
// account with all of its stock back. Set JOURNAL_HISTORY_OFFSET to explore other seeds. A failure names its seed and last
// steps. The packaged seeds were picked from 384 histories, so that at least two reach every kind of outcome. A change to
// the model may need other ones.
const scratch = process.env.SPV_TASK_SCRATCH;
assert.ok(scratch, 'The random histories require registered scratch files');
const packagedSeeds = [4001, 4130, 4051, 4196, 4037, 4310, 4327, 4312, 4041, 4138, 4251, 4012, 4301, 4014, 4063, 4016];
const offset = process.env.JOURNAL_HISTORY_OFFSET;
const seedOf = (number) => (offset === undefined ? packagedSeeds[number - 1] : Number(offset) + number);
const steps = 90;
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
// Without receive authority any wallet on the account receives the refund, and the journal only records it.
const unattended = { requireReturnReceive: false, compensateDeliveryShortfall: false };
const refusals = new RegExp(['account held', 'admission refused', 'no time for delivery', 'not been established or reached',
  'existing claim', 'missed delivery deadline', 'not eligible', 'invalid settlement time', 'can no longer be rolled back',
  'out of date'].join('|'));
const weights = {
  quote: 4, settle: 4, cancelInvoice: 1, begin: 5, replace: 2, sign: 5, broadcast: 5, observe: 5, confirmFuse: 2, timeout: 2, refund: 2, cancel: 3,
  collect: 4, payAgain: 2, refundAgain: 3, arrive: 2, correct: 2, supersede: 3, foreignBlock: 1, rollback: 6, wait: 3, reopen: 1,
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
  // An operator with a single observer may cancel without checking the Fuse again. Only the last rounds rule that out.
  let careless = true;
  const usually = (probability) => fault === 0 || chance(probability);
  const orders = [];
  const blocks = new Map();
  const root = { frontierId: 'fixture-frontier', frontierHeight: 5 };
  const chain = { branch: 0, height: 100, ...root };
  // Signed bytes acknowledge a momentum. The node never accepts them again once a rollback has removed it.
  const invalid = new WeakSet();
  let now = 10_000;
  let plasmaPrice = 1_000;
  let count = 0;
  const id = (kind) => {
    count += 1;
    return `fixture-${kind}-${seed}-${count}`;
  };
  const view = () => ({
    ...chain, chainId, owner, anchorId: `fixture-anchor-${chain.branch}-${chain.height}`, momentumVersion: 2,
    nextFusionPrice: plasmaPrice, availablePlasma: 5_000_000,
  });
  // What a confirmed block means for its order. A cancellation creates a new refund block each time it is confirmed.
  // The contract rejects one that is not due yet or whose entry is gone.
  const outcomes = {
    Fuse: (order, height) => { order.eligibleHeight = height && height + (order.short ? 3_550 : 3_600); },
    CancelFuse: (order, height) => {
      const applied = height !== undefined && order.eligibleHeight <= height;
      Object.assign(order, {
        cancelHeight: applied ? height : undefined, returnId: applied ? id('return') : undefined, rejected: Boolean(height) && !applied,
      });
    },
    Receive: (order, height) => { order.receiveHeight = height; },
    ForeignReceive: (order, height, blockId) => { order.foreignReceive = height && { id: blockId, height }; },
  };
  const confirm = (block) => {
    chain.height += 1;
    Object.assign(chain, { frontierId: block.id, frontierHeight: chain.frontierHeight + 1 });
    Object.assign(block, { accountHeight: chain.frontierHeight, momentumHeight: chain.height });
    blocks.set(block.accountHeight, block);
    outcomes[block.operation]?.(block.order, chain.height, block.id);
  };
  const extend = (blockId, operation, order, signed) => confirm({
    id: blockId, operation, order, signed, ...(operation?.endsWith('Receive') ? { refund: order.returnId } : {}),
  });
  // A longer branch replaces up to 30 momentums. It confirms some of the removed blocks again, in their old sequence.
  function rollBack() {
    const { height } = chain;
    const recent = [...blocks.values()].filter(({ momentumHeight }) => momentumHeight > height - depth);
    if (recent.length === 0) return false;
    const fork = Math.max(height - depth, pick(recent).momentumHeight - pick([1, 1, 2]));
    const removed = recent.filter(({ momentumHeight }) => momentumHeight > fork);
    for (const { fuse, cancel, receive } of orders) {
      for (const signed of [fuse, cancel, receive]) if (signed?.acknowledged > fork) invalid.add(signed);
    }
    for (const { accountHeight, operation, order } of removed) {
      blocks.delete(accountHeight);
      outcomes[operation]?.(order, undefined);
    }
    const last = [...blocks.values()].at(-1);
    Object.assign(chain, last ? { frontierId: last.id, frontierHeight: last.accountHeight } : root,
      { branch: chain.branch + 1, height: fork });
    let again = Math.floor(random() * (removed.length + 1));
    for (const block of removed) {
      // A receive depends on the exact refund block, and every later block depends on this one.
      if (invalid.has(block.signed) || (block.refund !== undefined && block.refund !== block.order.returnId)) again = 0;
      if (again > 0) {
        // The other branch may confirm it earlier or later than before.
        chain.height += pick([0, 0, 3, 8]);
        confirm(block);
      }
      again -= 1;
    }
    chain.height = Math.max(chain.height, height + 1);
  }
  const options = {
    clock: () => now, readFixtureAnchor: view, readFixtureAccountFrontier: view, readFixtureProviderPlasma: view,
  };
  // Two replicas share the file, and every step may use either of them.
  const replicas = [createJournal(path, { ...options, policy: terms }), reopenJournal(path, options)];
  let journal = replicas[0];

  // The caller builds each block for the current account frontier and Plasma price.
  const guarded = () => ({ requiresPreparedPayload: true, accountFrontier: view(), plasmaPrice });
  // Operations whose outcome on the provider account is not known yet.
  const uncertain = () => orders.filter(({ orderId, cancelId, returned }) => {
    const { job, liability, inventory } = journal.readOrder(orderId);
    return inventory === 'committed' &&
      ((cancelId && !returned) || (job === 'unresolved' && liability !== 'delivery-shortfall'));
  }).length;
  // The highest account height of a recorded block. A rollback may have removed it, but it could still be sent again.
  const recordedSlot = () => Math.max(0, ...orders.flatMap((order) => [
    ...order.lostSlots, order.recordedHeight ? order.fuseSlot : 0, order.returned ? order.cancelSlot : 0,
    order.returned && order.receiveId ? order.receiveSlot : 0,
  ]));
  // New work waits for the lost block to return, unless the operator takes its account height with another block.
  const refusedFrontier = () => {
    assert.ok(chain.frontierHeight < recordedSlot(), 'a current account frontier was refused');
    if (usually(0.5)) while (chain.frontierHeight < recordedSlot()) extend(id('replacement'));
  };
  // Each account height may be granted to one operation only.
  const grants = new Map();
  const grant = (operationId, { frontierHeight }) => {
    assert.equal(grants.get(frontierHeight) ?? operationId, operationId, 'two operations may use one account height');
    grants.set(frontierHeight, operationId);
  };
  const attempt = (action) => {
    try {
      return action();
    } catch (error) {
      if (!refusals.test(error.message)) throw error;
      if (error.message.includes('account held')) assert.ok(uncertain() > 0, 'a free account refused work');
      if (error.message.includes('out of date')) refusedFrontier();
      return null;
    }
  };
  function sign(operation, order, fields) {
    const { accountFrontier, providerPlasma } = journal[`read${operation}Preparation`](order.orderId);
    const payload = Buffer.from(JSON.stringify({ operation, ...fields }));
    const payloadSha256 = createHash('sha256').update(payload).digest('hex');
    return { ...fields, accountFrontier, providerPlasma, payload, payloadSha256, acknowledged: chain.height };
  }
  function publish(operation, order, fields) {
    const operationId = fields.receiveId ?? fields.cancelId ?? fields.fuseId;
    assert.equal(journal[`check${operation}SigningFrontier`](order.orderId, operationId, view()), true);
    grant(operationId, chain);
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
    entry: order.eligibleHeight ? {
      id: order.fuseId, owner, beneficiary: order.beneficiary, allocationUnits: lot, eligibleHeight: order.eligibleHeight,
    } : null,
  }, disagree);
  const cancellation = ({ fuseId, cancelId, cancel, cancelHeight, returnId }, receive) => witness('CancelFuse', cancelId, {
    ...evidence(cancel), ...(receive ? { receive } : {}),
    contract: { method: 'CancelFuse', state: 'applied', id: cancelId, fuseId, owner, height: cancelHeight },
    returnSend: { id: returnId, cancelId, source: plasmaContract, recipient: owner, token: qsrToken, allocationUnits: lot },
  });
  // An overpaid order that was delivered in time owes the excess. Every other claim owes the whole payment.
  // What the customer collected of a partial refund is no longer owed.
  const owed = (order, { job, liability }) =>
    (liability === 'overpaid' && job === 'delivered' ? order.paid - price : order.paid) - (order.returnedMsat ?? 0);

  // The Lightning node gives up on a payout, or the customer collects only a part of it. Either way only a new approval may
  // pay what is left. Returns what was collected, or null if neither happened.
  const closed = ({ refundInvoice: { expiresAt } }) => now >= expiresAt + 60_000;
  function loseReply(claim) {
    if (chance(fault)) {
      const fail = () => journal.observeCompensation(claim.orderId, { ...claim, state: 'failed' });
      if (!closed(claim)) {
        assert.throws(fail, /can still be paid/);
        return null;
      }
      assert.equal(fail().failed, true);
      return 0;
    }
    if (claim.amountMsat === 1 || !chance(2 * fault)) return null;
    const collectedMsat = 1 + Math.floor(random() * (claim.amountMsat - 1));
    const part = { payoutId: claim.payoutId, receiptId: id('receipt'), collectedMsat, decisionId: id('decision') };
    keep(orders.find(({ orderId }) => orderId === claim.orderId), claim, part);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      journal = pick(replicas);
      assert.equal(journal.recordPartialPayout(claim.orderId, part).collectedMsat, collectedMsat);
    }
    return collectedMsat;
  }

  // A recorded part, with every decision about it.
  const keep = (order, claim, part) => { order.parts = [...(order.parts ?? []), { claim, ...part, decisions: part.decisionId ? [part] : [] }]; };
  // An operator learns that another amount arrived, or nothing.
  function correct(order) {
    const part = pick(order.parts);
    const { claim, receiptId, collectedMsat: before } = part;
    const again = claim.reason === 'paid-again';
    const owes = again ? order.again.owed : owed(order, journal.readOrder(order.orderId));
    const collectedMsat = pick([0, before, claim.amountMsat, Math.floor(random() * (claim.amountMsat + 1))]);
    const decision = { payoutId: claim.payoutId, receiptId, collectedMsat, decisionId: id('decision') };
    const tell = () => journal.recordPartialPayout(order.orderId, decision);
    // A program that still holds an older answer of the Lightning node changes nothing.
    for (const state of before === claim.amountMsat ? ['failed'] : ['failed', 'confirmed']) overrule(order, { ...claim, state, receiptId });
    if (collectedMsat === 0 && !closed(claim)) {
      assert.throws(tell, /can still be paid/);
      return;
    }
    const mayRecord = recordable(order, claim);
    assert.equal(mayRecord, (again ? order.again : order).approval === undefined ? owes : 0);
    if (collectedMsat - before > mayRecord || (again ? order.again : order).approval !== undefined) {
      assert.throws(tell, (error) => error instanceof PayoutConflictError);
      return;
    }
    assert.equal(tell().collectedMsat, collectedMsat);
    // The replies to older decisions were lost, so somebody repeats one.
    if (part.decisions.length > 0) assert.throws(() => journal.recordPartialPayout(order.orderId, pick(part.decisions)), /was replaced/);
    order.corrected = true;
    if (again) Object.assign(order.again, { owed: owes + before - collectedMsat, closed: order.again.closed + collectedMsat - before });
    else order.returnedMsat += collectedMsat - before;
    order.parts = order.parts.filter((other) => other !== part);
    if (collectedMsat === 0) lose(order, { ...claim, decided: true });
    else order.parts.push({ ...part, collectedMsat, decisions: [...part.decisions, decision] });
  }

  const overrule = (order, observation) => assert.throws(() => journal.observeCompensation(order.orderId, observation),
    (error) => error instanceof PayoutDecidedError);
  // The refund reader calls everything above this amount a conflict.
  const recordable = (order, { payoutId }) => journal.readPayoutStatus(order.orderId, payoutId).recordableMsat;
  // A refund that was recorded as failed can still turn out to have arrived.
  const lose = (order, claim) => { order.lost = [...(order.lost ?? []), claim]; };
  function arrive(order) {
    const claim = pick(order.lost);
    const again = claim.reason === 'paid-again';
    const record = journal.readOrder(order.orderId);
    const owes = again ? order.again.owed : owed(order, record);
    const approved = (again ? order.again : order).approval !== undefined;
    const all = chance(0.5) || claim.amountMsat === 1;
    const collectedMsat = all ? claim.amountMsat : 1 + Math.floor(random() * (claim.amountMsat - 1));
    const receiptId = id('receipt');
    // If an operator decided that nothing arrived, it takes another decision.
    const confirms = all && !claim.decided;
    if (claim.decided) overrule(order, { ...claim, state: 'confirmed', receiptId });
    const part = { payoutId: claim.payoutId, receiptId, collectedMsat, ...(confirms ? {} : { decisionId: id('decision') }) };
    const tell = () => (confirms
      ? journal.observeCompensation(order.orderId, { ...claim, state: 'confirmed', receiptId })
      : journal.recordPartialPayout(order.orderId, part));
    assert.equal(recordable(order, claim), approved ? 0 : owes);
    if (approved || collectedMsat > owes) {
      assert.throws(tell, (error) => error instanceof PayoutConflictError);
      return;
    }
    assert.equal(tell().payoutReceiptId, receiptId);
    order.lost = order.lost.filter((other) => other !== claim);
    order.arrived = true;
    // A refund that pays its claim exactly is the approved one again. Any other one is recorded as a part.
    if (!confirms || collectedMsat !== owes) keep(order, claim, part);
    if (again) Object.assign(order.again, { owed: owes - collectedMsat, closed: order.again.closed + collectedMsat });
    else if (confirms && collectedMsat === owes) {
      const { approvalId, payoutId, destination } = claim;
      Object.assign(order, { approval: { approvalId, payoutId, destination }, refunded: owes, receiptId });
    } else order.returnedMsat = (order.returnedMsat ?? 0) + collectedMsat;
  }

  // The latest operation of an order that is not on the chain, and the account height it needs.
  function unapplied(order) {
    const { orderId, fuseId, fuseSlot, eligibleHeight, cancelId, cancelSlot, cancelHeight, receiveId, receiveSlot } = order;
    if (receiveId) return order.receiveHeight ? null : { operation: 'Receive', operationId: receiveId, slot: receiveSlot };
    if (cancelHeight) {
      return !terms.requireReturnReceive || order.recovered || order.movedPast !== undefined ? null :
        { operation: 'Receive', operationId: null, slot: cancelSlot + 1 };
    }
    if (cancelId) return { operation: 'CancelFuse', operationId: cancelId, slot: cancelSlot };
    return fuseId && !eligibleHeight && journal.readOrder(orderId).inventory === 'committed' ?
      { operation: 'Fuse', operationId: fuseId, slot: fuseSlot } : null;
  }

  // The latest operation of an order that was never cleared for signing. Only a provider journal records that, so only it
  // may replace the block.
  const unsigned = (order) => {
    if (order.receiveId) return !order.receive && order.cancelHeight ? 'Receive' : null;
    if (order.cancelId) return order.cancel?.cancelId === order.cancelId ? null : 'CancelFuse';
    return order.fuseId && !order.granted && journal.readOrder(order.orderId).job === 'unresolved' ? 'Fuse' : null;
  };

  const verify = (order) => {
    const { beneficiary, eligibleHeight, recordedHeight } = order;
    const before = journal.readOrder(order.orderId);
    const disagree = terms.observationReaders !== undefined && !usually(0.8);
    const observe = () => journal.observeDelivery({ ...base(order), ...evidence(order.fuse), receiver, beneficiary, eligibleHeight },
      fusion(order, disagree));
    const moved = recordedHeight !== undefined && recordedHeight !== eligibleHeight;
    // A cancellation is bound to the recorded height. It has to be closed before that height can move.
    if (moved && (disagree || order.cancelId)) {
      assert.throws(observe, /conflicts with the stored observation/);
      return;
    }
    const after = observe();
    if (disagree) {
      assert.deepEqual(after, before);
      return;
    }
    if (journal.readReclaimTerms(order.orderId) === null) {
      assert.ok(!terms.compensateDeliveryShortfall && now < order.deadline && eligibleHeight < order.minEligibleHeight,
        'only a short Fuse waits for its deadline');
      return;
    }
    if (moved) assert.deepEqual([after.job, after.liability], [before.job, before.liability]);
    if (after.job === 'delivered') order.verifiedAt ??= now;
    order.recordedHeight = eligibleHeight;
    order.firstHeight ??= eligibleHeight;
    order.moved ||= moved;
  };
  const cancel = (order) => {
    const stale = order.recordedHeight !== order.eligibleHeight;
    // A single observer may vouch for the entry. Then it has to notice by itself that a rollback moved or removed the Fuse.
    const vouched = !terms.observationReaders && chance(0.5);
    if (stale && vouched && !(careless && chance(0.8))) return order.eligibleHeight ? verify(order) : false;
    const { earliestHeight } = journal.readReclaimTerms(order.orderId);
    if (usually(0.6)) chain.height = Math.max(chain.height, earliestHeight);
    const cancelId = id('cancel');
    const started = attempt(() => journal.beginCancellation({ ...base(order), receiver, cancelId, height: chain.height },
      { ...guarded(), sourceObservation: vouched ? view() : fusion(order), replaces: order.cancelId }));
    if (started?.frontierUnobserved) refusedFrontier();
    if (!started?.executionAuthorized) {
      // A refused replacement still gives up the block that was never signed.
      if (order.cancelId && journal.readCancellation(order.orderId) === null) {
        assert.ok(terms.requireProviderPlasma && unsigned(order), 'a signed cancellation was given up');
        order.cancelId = undefined;
      }
      return undefined;
    }
    if (order.cancelId) assert.ok(terms.requireProviderPlasma && unsigned(order), 'a signed cancellation was replaced');
    assert.ok(chain.height >= earliestHeight && chain.height >= (order.minEligibleHeight ?? 0));
    assert.ok(!stale || vouched, 'proven facts let a cancellation through that the contract rejects');
    assert.ok(chain.frontierHeight >= recordedSlot(), 'a cancellation took the account height of a recorded block');
    Object.assign(order, { cancelId, cancelSlot: chain.frontierHeight + 1, movedPast: undefined });
    order.cancelTerms = { ...base(order), cancelId, eligibleHeight: earliestHeight, plasmaContract, qsrToken };
    if (chance(fault)) return undefined;
    order.cancel = publish('Cancel', order, order.cancelTerms);
    if (chance(fault)) return undefined;
    extend(cancelId, 'CancelFuse', order, order.cancel);
    // Another wallet on the same account may receive the refund by itself.
    if (order.cancelHeight && chance(rough ? 0.3 : 0.1)) extend(id('foreign-receive'), 'ForeignReceive', order);
    return undefined;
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
  // The first sight of a return frees the account. The lot stays committed until the receive is 30 momentums deep.
  const recordReturn = (order, receive, accepted = true) => {
    if (!careless || chance(0.3)) chain.height = Math.max(chain.height, receive.height + depth);
    const final = chain.height >= receive.height + depth;
    assert.equal(reclaim(order, receive), accepted && final ? 'recovered' : 'committed');
    if (accepted) Object.assign(order, { returned: receive.height, recovered: final });
  };
  const collect = (order) => {
    const { foreignReceive, movedPast } = order;
    if (order.receiveHeight) {
      recordReturn(order, { id: order.receiveId, height: order.receiveHeight, signed: order.receive });
      return;
    }
    if (foreignReceive) {
      // With receive authority the journal adopts the receive of another wallet only behind a recorded foreign block and
      // without an own intent.
      const adopted = !terms.requireReturnReceive || (movedPast !== undefined && !order.receiveId);
      recordReturn(order, foreignReceive, adopted);
      if (adopted || !chance(0.3)) return;
    }
    if (!terms.requireReturnReceive) {
      extend(id('foreign-receive'), 'ForeignReceive', order);
      return;
    }
    const receiveId = id('receive');
    const fields = { ...order.cancelTerms, returnId: order.returnId, receiveId, cancelHeight: order.cancelHeight };
    const started = journal.beginReturnReceive({ ...fields, receiver }, cancellation(order), view(),
      { plasmaPrice, replaces: order.receiveId });
    // Every refusal names the reason that the model sees as well.
    if (started.frontierUnobserved) refusedFrontier();
    if (started.heightTaken) assert.ok(movedPast === undefined && blocks.has(order.cancelSlot + 1), 'the height behind a cancellation is free');
    if (started.accountHeld) assert.ok(uncertain() > 0, 'a free account refused work');
    if (started.refundReplaced) assert.ok(order.receiveId, 'no receive of an older refund is recorded');
    assert.ok(!started.plasmaUnavailable && !started.observationUnverified, 'a current observation was refused');
    const given = order.receiveId !== undefined && journal.readReturnReceive(order.orderId)?.receiveId !== order.receiveId;
    if (given) {
      assert.ok(terms.requireProviderPlasma && unsigned(order), 'a signed receive was given up');
      order.receiveId = undefined;
    }
    if (!started.executionAuthorized) return;
    assert.ok(chain.frontierId === order.cancelId || chain.frontierHeight >= movedPast);
    // An own receive replaces the receive of another wallet that a rollback removed.
    Object.assign(order, { receiveId, receiveSlot: chain.frontierHeight + 1, receive: undefined, returned: undefined });
    assert.ok(chain.frontierHeight >= recordedSlot(), 'a receive took the account height of a recorded block');
    if (chance(fault)) return;
    order.receive = publish('Receive', order, fields);
    // The node refuses to receive the same refund twice.
    if (foreignReceive || chance(fault)) return;
    extend(receiveId, 'Receive', order, order.receive);
    if (!chance(fault)) collect(order);
  };
  const facts = ({ id: blockId, accountHeight, momentumHeight, operation, order }) => ({
    block: { id: blockId, accountHeight, momentumHeight, rejected: operation === 'CancelFuse' && order.rejected },
  });
  const supersede = (order) => {
    const { operation, operationId, slot } = unapplied(order);
    // The operator takes the height with another block, so the lost operation can never use it.
    while (!blocks.has(slot)) {
      if (!usually(0.7)) return;
      extend(id('replacement'));
    }
    const block = blocks.get(slot);
    if (usually(0.7)) chain.height = Math.max(chain.height, block.momentumHeight + depth);
    const proven = chain.height >= block.momentumHeight + depth;
    if (operation === 'Fuse' && chance(0.5)) attempt(() => journal.recordDeliveryTimeout(order.orderId));
    if (!unapplied(order)) return;
    const { liability } = journal.readOrder(order.orderId);
    const allowed = operation === 'Fuse' ? now >= order.deadline || !(liability === null || liability === 'overpaid') :
      !order.returned || uncertain() === 0;
    const record = attempt(() => journal.recordSupersededOperation({ orderId: order.orderId, operation },
      witness('AccountBlock', block.id, facts(block))));
    assert.equal(record !== null, proven && allowed);
    if (record === null) return;
    assert.deepEqual([record.operationId, record.blockId, record.accountHeight], [operationId, block.id, slot]);
    assert.equal(record.removed !== undefined, Boolean(operation === 'Fuse' ? order.verifiedAt : order.returned));
    order.superseded.push(operation);
    order.lostSlots.push(slot);
    order.contractRejected ||= operation === 'CancelFuse' && order.rejected;
    if (operation === 'Fuse') return;
    if (order.returned) order.undone = [...(order.undone ?? []), operation];
    Object.assign(order, { returned: undefined }, operation === 'Receive' ? { receiveId: undefined, movedPast: slot } :
      { cancelId: undefined, rejected: false });
  };
  // Signed bytes that were never applied, or that a rollback removed, may be sent again.
  const unsent = (order) => {
    if (order.receive && order.receiveId && !order.receiveHeight) return ['Receive', order.receive, order.receiveId];
    if (order.cancel?.cancelId === order.cancelId && order.cancelId && !order.cancelHeight && !order.rejected) {
      return ['Cancel', order.cancel, order.cancelId];
    }
    return order.fuse && !order.eligibleHeight ? ['Fuse', order.fuse, order.fuseId] : null;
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
      if (accepted && terms.requireProviderPlasma) {
        assert.ok(chain.frontierHeight >= recordedSlot(), 'a quote was sold while no Fuse could start');
      }
      if (accepted) orders.push({ ...quoted, createdAt: accepted.createdAt, superseded: [], lostSlots: [] });
    },
    settle: () => act(({ paid, invoiceCanceled }) => !paid && !invoiceCanceled, (order) => {
      order.paid = pick([price - 1, price, price, price, price, price, price + 1, price + 1, 2 * price, 2 * price + 1]);
      // A lagging Lightning clock can date the payment before its order. Only an approval may record that.
      const lagging = chance(fault / 2);
      const settlement = {
        paymentId: order.paymentId, network, receiver, amountMsat: order.paid, settledAt: lagging ? order.createdAt - 1 : now,
        partial: order.paid < price,
      };
      if (lagging) assert.equal(attempt(() => journal.acceptSettlement(settlement)), null);
      const { job, expiresAt, deliveryDeadlineAt } = journal.acceptSettlement(settlement,
        lagging ? { timeApprovalId: id('time-approval') } : {});
      Object.assign(order, { deadline: deliveryDeadlineAt, lagging });
      assert.equal(job, !lagging && now < expiresAt && order.paid >= price && order.paid <= 2 * price ? 'ready' : null);
    }),
    cancelInvoice: () => act(({ paid, invoiceCanceled }) => !paid && !invoiceCanceled && chance(0.3), (order) => {
      assert.equal(journal.recordCanceledInvoice(order.orderId).inventory, 'released');
      order.invoiceCanceled = true;
    }),
    begin: () => act(({ paid, fuseId, orderId }) =>
      paid && (!fuseId || chance(0.1)) && journal.readOrder(orderId).job !== null, (order) => {
      const fuseId = id('fuse');
      const { executionAuthorized, status } = journal.beginFulfillment(order.orderId, fuseId, guarded());
      if (status === 'account-held') assert.ok(uncertain() > 0, 'a free account refused work');
      if (status === 'frontier-unobserved') refusedFrontier();
      if (!executionAuthorized) return;
      assert.ok(now < order.deadline && order.fuseId === undefined);
      assert.ok(chain.frontierHeight >= recordedSlot(), 'a Fuse took the account height of a recorded block');
      Object.assign(order, { fuseId, fuseSlot: chain.frontierHeight + 1, plannedPrice: plasmaPrice });
    }),
    replace: () => act(unsigned, (order) => {
      const operation = unsigned(order);
      if (operation === 'Receive') return collect(order);
      if (operation === 'CancelFuse') return cancel(order);
      const fuseId = id('fuse');
      const { executionAuthorized } = journal.beginFulfillment(order.orderId, fuseId, { ...guarded(), replaces: order.fuseId });
      const given = Boolean(terms.requireProviderPlasma) && now < order.deadline;
      assert.equal(executionAuthorized, given && chain.frontierHeight >= recordedSlot());
      if (executionAuthorized) {
        Object.assign(order, { fuseId, fuseSlot: chain.frontierHeight + 1, plannedPrice: plasmaPrice, replaced: true });
      } else if (given) {
        order.fuseId = undefined;
      }
      return undefined;
    }),
    sign: () => act(({ fuseId, fuse }) => fuseId && !fuse, (order) => {
      if (!journal.checkFuseSigningFrontier(order.orderId, order.fuseId, view())) return;
      if (terms.requireProviderPlasma) {
        assert.ok(now < order.deadline && !order.granted);
        // The block was built for the planned price, and the node only accepts it while that covers the current one.
        assert.equal(journal.readFusePreparation(order.orderId).providerPlasma.price, order.plannedPrice);
        assert.ok(order.plannedPrice >= plasmaPrice, 'a block with too little Plasma was signed');
      }
      order.granted = true;
      grant(order.fuseId, chain);
      const { beneficiary, minEligibleHeight } = order;
      if (!chance(fault)) order.fuse = sign('Fuse', order, { ...base(order), beneficiary, minEligibleHeight });
    }),
    broadcast: () => act(unsent, (order) => {
      const [operation, signed, operationId] = unsent(order);
      if (!journal[`authorize${operation}Publication`](order.orderId, signed, view())?.publicationAuthorized) return;
      assert.equal(chain.frontierId, signed.accountFrontier.frontierId, 'an operation was published on a moved frontier');
      grant(operationId, chain);
      const taken = operation === 'Receive' && (order.foreignReceive || signed.returnId !== order.returnId);
      if (taken || invalid.has(signed) || chance(fault)) return;
      if (operation === 'Fuse') order.short ??= chance(0.4);
      extend(operationId, operation === 'Cancel' ? 'CancelFuse' : operation, order, signed);
    }),
    observe: () => act(({ eligibleHeight, recordedHeight }) =>
      eligibleHeight && (recordedHeight !== eligibleHeight || chance(0.1)), verify),
    confirmFuse: () => act(({ orderId, recordedHeight, cancelId }) => recordedHeight && !cancelId &&
      journal.readOrder(orderId).inventory === 'committed' && journal.readReclaimTerms(orderId), (order) => {
      const block = blocks.get(order.fuseSlot);
      if (block?.id !== order.fuseId) return false;
      if (usually(0.5)) chain.height = Math.max(chain.height, block.momentumHeight + depth);
      const record = () => journal.recordFinalFuse(order.orderId, { block: witness('AccountBlock', order.fuseId, facts(block)), fusion: fusion(order) });
      const deep = chain.height >= block.momentumHeight + depth;
      if (deep && order.recordedHeight !== order.eligibleHeight) return void assert.throws(record, /observe its delivery again/);
      assert.equal(record(), deep ? block.momentumHeight : null);
      if (deep) order.finalFuse = block.momentumHeight;
      return undefined;
    }),
    timeout: () => act(({ paid, verifiedAt, receiptId }) => paid && !receiptId && (!verifiedAt || chance(0.1)), (order) => {
      attempt(() => journal.recordDeliveryTimeout(order.orderId));
    }),
    refund: () => act((order) => {
      const record = order.paid && journal.readOrder(order.orderId);
      return record && record.liability !== null && owed(order, record) > 0;
    }, (order) => {
      const record = journal.readOrder(order.orderId);
      order.approval ??= { approvalId: id('approval'), payoutId: id('payout'), destination: id('destination') };
      const claim = {
        ...order.approval, orderId: order.orderId, paymentId: order.paymentId, amountMsat: owed(order, record), network,
        provider: receiver, reason: record.liability, fuseId: record.fuseId ?? undefined,
        shortfallHeight: record.shortfallHeight, minEligibleHeight: record.minEligibleHeight,
      };
      claim.refundInvoice = refundInvoice(claim, order);
      // An excess waits until its Fuse is final. Every other claim is already owed in full.
      const block = blocks.get(order.fuseSlot);
      const excess = record.liability === 'overpaid' && record.job === 'delivered';
      if (excess && block && usually(0.7)) chain.height = Math.max(chain.height, block.momentumHeight + depth);
      const final = block !== undefined && block.id === order.fuseId && chain.height >= block.momentumHeight + depth;
      const approved = attempt(() => journal.beginCompensation(claim,
        excess && block ? witness('AccountBlock', order.fuseId, facts(block)) : undefined));
      assert.equal(approved !== null, !excess || final || order.refunded !== undefined);
      if (approved === null) return;
      assert.equal(approved.executionAuthorized, order.refunded === undefined);
      order.refunded ??= claim.amountMsat;
      const collected = journal.readCompensation(order.orderId).payoutReceiptId ? null : loseReply(claim);
      if (collected !== null) {
        assert.throws(() => journal.beginCompensation({ ...claim, amountMsat: claim.amountMsat - collected, refundInvoice: undefined },
          excess ? witness('AccountBlock', order.fuseId, facts(block)) : undefined), /already in use/);
        if (collected === 0) {
          order.failedPayouts = [...(order.failedPayouts ?? []), claim.payoutId];
          lose(order, claim);
        } else order.returnedMsat = (order.returnedMsat ?? 0) + collected;
        Object.assign(order, { approval: undefined, refunded: undefined, receiptId: undefined });
        return;
      }
      order.receiptId ??= id('receipt');
      if (chance(0.7)) journal.observeCompensation(order.orderId, { ...claim, state: 'confirmed', receiptId: order.receiptId });
    }),
    // Somebody pays the settled invoice once more. The journal takes the total that the invoice collected.
    payAgain: () => act(({ paid }) => paid && chance(0.3), (order) => {
      const again = order.again ??= { collected: 0, owed: 0, closed: 0 };
      if (chance(0.8)) again.collected += 1 + Math.floor(random() * price);
      const missing = again.collected - again.owed - again.closed;
      const waits = again.approval !== undefined && missing > 0;
      const { waitingMsat } = journal.recordLaterPayment(order.orderId, {
        paymentId: order.paymentId, network, receiver, collectedMsat: order.paid + again.collected,
      });
      assert.equal(waitingMsat, waits ? missing : 0, 'an approved refund of a later payment changed its amount');
      if (!waits) again.owed += missing;
    }),
    arrive: () => act(({ lost }) => lost?.length > 0, arrive),
    correct: () => act(({ parts }) => parts?.length > 0, correct),
    refundAgain: () => act(({ again }) => again?.owed > 0, (order) => {
      const { again } = order;
      const started = again.approval !== undefined;
      again.approval ??= { approvalId: id('approval'), payoutId: id('payout'), destination: id('destination') };
      const claim = {
        ...again.approval, orderId: order.orderId, paymentId: order.paymentId, amountMsat: again.owed, network, provider: receiver,
        reason: 'paid-again',
      };
      claim.refundInvoice = refundInvoice(claim, order);
      assert.equal(journal.beginCompensation(claim).executionAuthorized, !started);
      const collected = loseReply(claim);
      if (collected === null && !chance(0.7)) return;
      if (collected === null) journal.observeCompensation(order.orderId, { ...claim, state: 'confirmed', receiptId: id('receipt') });
      else assert.throws(() => journal.beginCompensation({ ...claim, amountMsat: claim.amountMsat - collected, refundInvoice: undefined }), /already in use/);
      const paid = collected ?? claim.amountMsat;
      if (paid === 0) lose(order, claim);
      Object.assign(again, { approval: undefined, owed: again.owed - paid, closed: again.closed + paid, partial: again.partial || paid < claim.amountMsat && paid > 0 });
    }),
    cancel: () => act(({ cancelId, orderId, recovered }) => !cancelId && !recovered && journal.readReclaimTerms(orderId), cancel),
    collect: () => act(({ cancelHeight, recovered }) => cancelHeight && !recovered, collect),
    supersede: () => act((order) => unapplied(order) && chance(0.5), supersede),
    foreignBlock: () => (chance(2 * fault) ? void extend(id('block')) : false),
    rollback: () => (chance(4 * fault) ? rollBack() : false),
    wait() {
      now += pick(rough ? [1, 20_000, 60_000, 130_000] : [1, 1_000, 5_000, 20_000]);
      chain.height += pick([0, 1, 3]);
      if (terms.requireProviderPlasma) plasmaPrice = pick([1_000, 1_000, 1_050, 1_200]);
    },
    reopen() {
      const index = replicas.indexOf(journal);
      journal.close();
      replicas[index] = reopenJournal(path, options);
      journal = replicas[index];
    },
  };

  // The text names the payout, so that a mix-up is noticed.
  const refundText = (payoutId) => `lnbcrt1${payoutId.replaceAll('-', '')}`;
  const refundInvoice = ({ payoutId, amountMsat }, { createdAt }) =>
    ({ payoutId, paymentRequest: refundText(payoutId), amountMsat, expiresAt: createdAt + 30_000, closedChannels: [] });

  function check() {
    const openRefunds = [];
    const totals = { committed: 0, reserved: 0, claims: 0, open: 0, closed: 0 };
    const unfinished = [];
    const paidAgain = [];
    let kept = 0;
    for (const order of orders) {
      const record = journal.readOrder(order.orderId);
      const { job, liability, inventory } = record;
      const started = order.granted || (order.fuseId && !terms.requireProviderPlasma);
      if (order.paid) assert.ok(job !== null || liability !== null, 'a payment has neither a job nor a claim');
      assert.equal(journal.readFinalFuse(order.orderId), order.finalFuse ?? null);
      if (order.finalFuse) assert.equal(order.recordedHeight, order.eligibleHeight, 'a rollback changed a final Fuse');
      if (order.superseded.includes('Fuse')) {
        assert.equal(inventory, 'released', 'a superseded Fuse kept its lot');
      } else if (started && !order.recovered) {
        assert.equal(inventory, 'committed', 'a lot was freed although its Fuse may exist');
      }
      if (liability === 'overpaid' && job === 'delivered') {
        assert.ok(order.paid - price >= (terms.minRefundMsat ?? 0), 'an excess below the smallest refund has a claim');
      }
      if (liability === 'delivery-timeout') {
        assert.ok(now >= order.deadline, 'a claim was recorded before its deadline');
        assert.ok(!(order.verifiedAt < order.deadline) || order.superseded.includes('Fuse'), 'a delivery in time has a full claim');
        if (!started) assert.equal(inventory, 'released', 'a lot stayed committed although no Fuse can exist');
      }
      if (job === 'delivered' && liability === null) {
        assert.ok(order.verifiedAt < order.deadline, 'a late delivery has no claim');
        assert.ok(order.firstHeight >= (order.minEligibleHeight ?? 0), 'a short delivery has no claim');
        assert.ok(order.paid === price || order.paid - price < (terms.minRefundMsat ?? 0), 'an overpaid delivery has no claim');
        kept += order.paid - price;
      }
      assert.equal(record.receiveHeight ?? undefined, order.returned, 'the newest return is not recorded');
      if (inventory in totals) totals[inventory] += lot;
      const own = journal.readCompensation(order.orderId);
      const open = [own?.payoutReceiptId === null ? own : undefined, order.again?.approval].filter(Boolean);
      openRefunds.push(...open.map(({ payoutId }) => [order.orderId, payoutId]));
      for (const { payoutId } of open) {
        assert.equal(journal.readPayoutStatus(order.orderId, payoutId).refundInvoice.paymentRequest, refundText(payoutId));
      }
      for (const payoutId of [own?.payoutReceiptId && own.payoutId, ...(order.failedPayouts ?? [])].filter(Boolean)) {
        assert.equal(journal.readPayoutStatus(order.orderId, payoutId).refundInvoice.paymentRequest, null, 'a closed refund could be sent again');
      }
      const paidOut = Boolean(journal.readCompensation(order.orderId)?.payoutReceiptId) || (liability !== null && owed(order, record) === 0);
      if (inventory === 'committed' || (liability !== null && !paidOut)) {
        const idle = inventory === 'committed' && !order.cancelId ? journal.readReclaimTerms(order.orderId) : null;
        const finalHeight = idle && !order.finalFuse ? order.recordedHeight - 3_600 + depth :
          inventory === 'committed' && order.returned ? order.returned + depth : undefined;
        unfinished.push([order.orderId, idle?.earliestHeight, finalHeight]);
      }
      if (liability !== null) {
        const amount = owed(order, record);
        if (order.refunded !== undefined) assert.equal(order.refunded, amount, 'an approved refund changed its amount');
        totals.claims += 1;
        totals[paidOut ? 'closed' : 'open'] += amount;
      }
      totals.closed += (order.returnedMsat ?? 0) + (order.again?.closed ?? 0);
      totals.open += order.again?.owed ?? 0;
      if (order.again?.owed > 0) {
        paidAgain.push([order.orderId, order.again.approval ? 'compensation-unresolved' : 'payment-liability', order.again.owed]);
      }
      if (order.paid) {
        assert.equal(journal.recordedMsat(order.orderId), order.paid + (order.again ? order.again.owed + order.again.closed : 0));
      }
    }
    const { committed, reserved, claims, open, closed } = totals;
    assert.ok(uncertain() <= 1, 'two operations with unknown outcomes share the account');
    const { committedUnits, reservedUnits, availableUnits, liabilities } = journal.snapshot();
    assert.deepEqual([committedUnits, reservedUnits, liabilities], [committed, reserved, claims]);
    assert.ok(availableUnits >= 0, 'a lot was sold twice');
    const report = readReconciliation(path, { includePending: true });
    assert.deepEqual(report.pending.map(({ orderId, reclaimHeight, finalHeight }) => [orderId, reclaimHeight, finalHeight]).sort(),
      unfinished.sort(), 'the report does not list exactly the orders that still need a step');
    assert.deepEqual(report.openInvoices, orders.filter(({ paid, invoiceCanceled }) => !paid && !invoiceCanceled)
      .map(({ orderId }) => orderId).sort(), 'the report does not list exactly the invoices that can still be paid');
    assert.deepEqual(report.openRefunds.map(({ orderId, payoutId }) => [orderId, payoutId]).sort(), openRefunds.sort(), 'an open refund is not listed');
    assert.deepEqual(report.laterPayments.map((claim) => [claim.orderId, claim.stage, claim.amountMsat]).sort(), paidAgain.sort(),
      'the report does not list exactly the later payments that are still owed');
    assert.equal(report.providerAccount.status, uncertain() === 0 ? 'idle' : 'held');
    assert.equal(report.stages.inconsistent, 0);
    if (terms.minRefundMsat) assert.equal(report.keptExcess.amountMsat, String(kept));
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
    for (let round = 0; round < 12 && (journal.snapshot().committedUnits > 0 || orders.some(unapplied)); round += 1) {
      careless = round < 3;
      for (const order of orders) {
        journal = pick(replicas);
        if (order.eligibleHeight && order.recordedHeight !== order.eligibleHeight && !(careless && order.verifiedAt)) verify(order);
        if (journal.readReclaimTerms(order.orderId) && !order.cancelId && !order.recovered) cancel(order);
        if (order.cancelHeight && !order.recovered) collect(order);
        if (unapplied(order)) supersede(order);
        // Most returns happen now, so the first rounds still see rollbacks.
        if (careless && chance(0.2)) rollBack();
        check();
      }
    }
    assert.equal(journal.snapshot().committedUnits, 0, 'a lot can never be recovered');
    assert.equal(uncertain(), 0, 'the account can never be released');
    for (const { eligibleHeight, receiveHeight, foreignReceive } of orders) {
      assert.ok(!eligibleHeight || receiveHeight || foreignReceive, 'a recovered lot is not back on the chain');
    }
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
        const [reason] = error.message.split('\n');
        throw new Error(`Seed ${seed} failed at step ${taken.length} after ${taken.slice(-6).join(', ')}: ${reason}`, { cause: error });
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
      // The last two histories of each ordinary profile run without receive authority.
      const receives = extra.requireProviderPlasma || number % historiesPerProfile === 1 || number % historiesPerProfile === 2;
      const history = createHistory(join(scratch, `history-${number}.sqlite`), seedOf(number),
        { ...policy, ...extra, ...(receives ? {} : unattended), ...(number % 2 ? { minRefundMsat: price / 2 } : {}) });
      t.after(() => history.close());
      reached.push(...history.run());
    }
  });
}

test('the packaged histories reach every kind of claim, recovery and superseded operation', { skip: offset !== undefined }, () => {
  const delivered = reached.filter(({ verifiedAt }) => verifiedAt);
  assert.ok(delivered.some(({ verifiedAt, deadline }) => verifiedAt < deadline));
  assert.ok(delivered.some(({ verifiedAt, deadline }) => verifiedAt >= deadline));
  assert.ok(reached.some(({ eligibleHeight, minEligibleHeight }) => eligibleHeight < minEligibleHeight));
  assert.ok(reached.some(({ refunded, recovered }) => refunded && recovered));
  assert.deepEqual([...new Set(reached.flatMap(({ superseded }) => superseded))].sort(), ['CancelFuse', 'Fuse', 'Receive']);
  assert.ok(reached.some(({ foreignReceive, recovered }) => foreignReceive && recovered));
  assert.ok(reached.some(({ lagging, refunded }) => lagging && refunded));
  assert.ok(reached.some(({ failedPayouts, refunded }) => failedPayouts && refunded));
  assert.ok(reached.some(({ returnedMsat, refunded }) => returnedMsat && refunded), 'no rest of a partial refund was approved');
  assert.ok(reached.some(({ again }) => again?.partial && again.owed === 0), 'no refund of a later payment was completed in parts');
  assert.ok(reached.some(({ arrived }) => arrived), 'no refund that was recorded as failed arrived after all');
  assert.ok(reached.some(({ corrected }) => corrected), 'no recorded part was corrected');
  // Rollbacks moved a recorded Fuse, removed a delivered one and undid a recorded return, alone or with its cancellation.
  assert.ok(reached.some(({ moved }) => moved));
  assert.ok(delivered.some(({ superseded }) => superseded.includes('Fuse')));
  for (const operation of ['Receive', 'CancelFuse']) assert.ok(reached.some(({ undone }) => undone?.includes(operation)));
  assert.ok(reached.some(({ contractRejected }) => contractRejected), 'the contract rejected no cancellation');
  assert.ok(delivered.some(({ replaced }) => replaced), 'no replaced Fuse block was delivered');
  assert.ok(delivered.some(({ finalFuse, recovered }) => finalFuse && recovered), 'no final Fuse was canceled later');
});
