import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createJournal, fixtureCancelFuseProfile, fixtureProfile, reopenJournal } from '../qsr-checkout-journal/journal.mjs';
import { createLndFixtureObserver, lndFixturePaymentId } from '../qsr-checkout-profiles/lnd-lookup.mjs';

const fixture = process.env.SPV_TASK_SCRATCH;
assert.ok(fixture, 'Replay requires owned fixture files');
const input = join(fixture, 'provider-vm.json');
const inputStat = lstatSync(input);
assert.ok(inputStat.isFile() && inputStat.nlink === 1 && inputStat.size > 0 && inputStat.size <= 32 * 1024);
const native = JSON.parse(readFileSync(input, 'utf8'));
const [fuse, cancel, receive] = native.operations;
const { owner, chainId, plasmaContract, qsrToken } = fixtureCancelFuseProfile;
const policy = {
  inventoryUnits: 60, allocationUnits: 10, priceMsat: 5_000, quoteLifetimeMs: 5_000,
  maxUnpaidQuotes: 5, maxReservedUnits: 50, serializeProviderAccount: true,
  requireFuseFrontier: true, requireCancelFrontier: true, requireReturnReceive: true, requireProviderPlasma: true,
};
const hash = (body) => createHash('sha256').update(body).digest('hex');
const quote = (label) => {
  const orderId = 'fixture-provider-vm-replay-' + label;
  return {
    orderId, beneficiary: 'fixture-native-beneficiary', paymentId: lndFixturePaymentId(hash(orderId)),
    minEligibleHeight: fuse.before.height + 3_600,
  };
};

function replayEnvelope(terms, providerPlasma) {
  // The VM verified the native signature. These bytes belong to the local replay's simulated signer.
  const payload = Buffer.from(JSON.stringify({ terms, providerPlasma }));
  return { ...terms, providerPlasma, payload, payloadSha256: hash(payload) };
}

function settle(journal, order) {
  const paymentHash = hash(order.orderId);
  const observer = createLndFixtureObserver({
    journal,
    readFixtureLookup({ path }) {
      assert.equal(path, '/v1/invoice/' + paymentHash);
      return {
        network: fixtureProfile.network, issuer: fixtureProfile.receiver,
        invoice: {
          r_hash: Buffer.from(paymentHash, 'hex').toString('base64'),
          state: 'SETTLED', value_msat: '5000', amt_paid_msat: '5000', settle_date: '11',
          htlcs: [{ state: 'SETTLED', amt_msat: '5000', resolve_time: '11' }],
        },
      };
    },
  });
  assert.deepEqual(observer.observeOrder(order.orderId),
    { status: 'job-recorded', orderId: order.orderId, job: 'ready' });
}

test('native provider observations gate the original paid work and expose an intervening receive frontier', (t) => {
  assert.equal(native.scenario, 'provider-native-plasma');
  assert.deepEqual(native.operations.map(({ operation }) => operation), ['Fuse', 'CancelFuse', 'Receive']);
  for (const stage of native.operations) {
    assert.equal(stage.rejectedAtBoundary, true);
    assert.equal(stage.signedAndConfirmed, true);
    assert.equal(stage.exhausted.availablePlasma, stage.resumed.requiredPlasma - 1);
  }
  const path = join(fixture, 'provider-vm-replay.sqlite');
  for (const file of [path, path + '-journal']) {
    const info = lstatSync(file);
    assert.ok(info.isFile() && info.nlink === 1 && info.size === 0);
  }
  let view = fuse.before;
  const options = {
    clock: () => 11_000,
    readFixtureAnchor: () => view,
    readFixtureAccountFrontier: () => view,
    readFixtureProviderPlasma: () => view,
  };
  const track = (journal) => {
    t.after(() => journal.close());
    return journal;
  };
  const journal = track(createJournal(path, { ...options, policy }));
  const first = journal.quote(quote('original'));
  assert.equal(journal.snapshot().availableUnits, 50);
  assert.throws(() => journal.quote(quote('other')), /provider Plasma budget exhausted/);
  view = fuse.exhausted;
  settle(journal, first);
  assert.equal(journal.beginFulfillment(first.orderId, native.fuseId, {
    requiresPreparedPayload: true, accountFrontier: view, plasmaPrice: view.nextFusionPrice,
  }).status, 'plasma-unavailable');
  assert.equal(journal.readOrder(first.orderId).job, 'ready');
  assert.equal(journal.readFusePreparation(first.orderId), null);
  journal.close();

  const writer = track(reopenJournal(path, options));
  view = fuse.resumed;
  const work = writer.beginFulfillment(first.orderId, native.fuseId, {
    requiresPreparedPayload: true, accountFrontier: view, plasmaPrice: view.nextFusionPrice,
  });
  assert.equal(work.executionAuthorized, true);
  assert.equal(writer.checkFuseSigningFrontier(first.orderId, native.fuseId, view), true);
  const terms = { chainId, owner, orderId: first.orderId, fuseId: native.fuseId, allocationUnits: first.allocationUnits };
  const fuseIntent = {
    ...terms, beneficiary: first.beneficiary, minEligibleHeight: first.minEligibleHeight,
    accountFrontier: writer.readFusePreparation(first.orderId).accountFrontier,
  };
  const fuseEnvelope = replayEnvelope(fuseIntent, writer.readFusePreparation(first.orderId).providerPlasma);
  assert.deepEqual(fuseEnvelope.providerPlasma, { price: fuse.resumed.nextFusionPrice, amount: fuse.signedPlasma });
  assert.equal(writer.authorizeFusePublication(first.orderId, fuseEnvelope, view).publicationAuthorized, true);
  view = cancel.before;
  const delivered = writer.observeDelivery({
    ...terms, receiver: owner, beneficiary: first.beneficiary, eligibleHeight: native.eligibility,
    payloadSha256: fuseEnvelope.payloadSha256, accountFrontier: fuseEnvelope.accountFrontier,
  });
  assert.equal(delivered.job, 'delivered');

  const authorizeCancel = () => writer.beginCancellation({
    ...terms, receiver: owner, cancelId: native.cancelId, height: view.height,
  }, {
    requiresPreparedPayload: true, accountFrontier: view, sourceObservation: view, plasmaPrice: view.nextFusionPrice,
  });
  view = cancel.exhausted;
  assert.equal(authorizeCancel().plasmaUnavailable, true);
  assert.equal(writer.readCancellation(first.orderId), null);
  view = cancel.resumed;
  assert.equal(authorizeCancel().executionAuthorized, true);
  assert.equal(writer.checkCancelSigningFrontier(first.orderId, native.cancelId, view), true);
  const cancelPreparation = writer.readCancelPreparation(first.orderId);
  const cancelEnvelope = replayEnvelope({
    ...terms, cancelId: native.cancelId, eligibleHeight: native.eligibility, plasmaContract, qsrToken,
    accountFrontier: cancelPreparation.accountFrontier,
  }, cancelPreparation.providerPlasma);
  assert.deepEqual(cancelEnvelope.providerPlasma, { price: cancel.resumed.nextFusionPrice, amount: cancel.signedPlasma });
  assert.equal(writer.authorizeCancelPublication(first.orderId, cancelEnvelope, view).publicationAuthorized, true);
  writer.close();

  const recovery = track(reopenJournal(path, options));
  assert.equal(receive.before.frontierId, native.cancelId);
  view = receive.resumed;
  assert.ok(view.availablePlasma >= receive.signedPlasma);
  assert.notEqual(view.frontierId, native.cancelId);
  const returnTerms = {
    ...terms, cancelId: native.cancelId, receiver: owner, returnId: native.returnId,
    receiveId: native.receiveId, cancelHeight: native.cancelExecution,
  };
  const evidence = {
    ...view, payloadSha256: cancelEnvelope.payloadSha256, accountFrontier: cancelEnvelope.accountFrontier,
  };
  assert.equal(recovery.beginReturnReceive(returnTerms, evidence, view).heightTaken, true);
  assert.equal(recovery.readReturnReceive(first.orderId), null);
  assert.equal(recovery.observeReclaim({
    ...returnTerms, ...evidence, kind: 'spendable-return', receiveHeight: native.spendableHeight,
  }).inventory, 'committed');
  assert.equal(recovery.snapshot().returns, 0);
  assert.equal(recovery.snapshot().committedUnits, 10);
  assert.equal(recovery.readCancellation(first.orderId), native.cancelId);
});
