import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { pinDiscoveryOffer, summarizeDiscovery } from './qsr-discovery-intake.mjs';

const offer = {
  profileId: 'fixture-discovery-profile',
  taskClass: 'fixture-discovery-task',
  termsSha256: 'a'.repeat(64),
  allocationAtoms: '10000000000',
  priceSats: '1200',
};
const offerPin = pinDiscoveryOffer(offer);
const alternatePin = pinDiscoveryOffer({ ...offer, priceSats: '1500' });
const unmetRoutes = {
  sponsorship: 'unavailable',
  deviceProofOfWork: 'inadequate',
  existingNative: 'inadequate',
};
const summaryFilter = { minimumCustomers: 3, minimumOperators: 2, countsMet: true };

function customer(id, fields = {}) {
  return {
    interviewId: `fixture-customer-${id}`, priorTask: 'present', routes: unmetRoutes,
    offerSha256: offerPin, choice: 'would-pay', fundingIntent: 'unknown', ...fields,
  };
}

function provider(id, fields = {}) {
  return {
    interviewId: `fixture-provider-${id}`, operatorAlias: `fixture-operator-${id}`,
    offerSha256: offerPin, terms: 'deliverable', availableAtoms: offer.allocationAtoms, ...fields,
  };
}

function cohort() {
  return {
    version: 1, source: 'synthetic', offer,
    customers: [
      customer('a', { fundingIntent: 'existing-btc' }),
      customer('b', { fundingIntent: 'fiat-conversion' }),
      customer('c'),
      customer('d', { routes: { ...unmetRoutes, sponsorship: 'adequate' } }),
      customer('e', { routes: { ...unmetRoutes, deviceProofOfWork: 'unknown' } }),
      customer('f', { offerSha256: alternatePin }),
      customer('g', { priorTask: 'absent' }),
      customer('h', { choice: 'declined' }),
      customer('i', { fundingIntent: 'incentive' }),
      customer('j', { routes: { ...unmetRoutes, existingNative: 'adequate' } }),
    ],
    providers: [provider('a'), provider('b', { operatorAlias: 'fixture-operator-a' }), provider('c')],
  };
}

test('discovery intake counts unmet needs at one price and preserves alternatives and funding intent', (t) => {
  const report = summarizeDiscovery(cohort());
  assert.deepEqual(report, {
    source: 'synthetic',
    customers: {
      interviews: 10, priorTask: 9, absentPriorTask: 1, unknownPriorTask: 0,
      adequateExistingRoute: 2, adequateFreeRoute: 1, unresolvedExistingRoutes: 1,
      exactOfferShown: 9, otherOfferShown: 1, offerNotShown: 0,
      declinedExactOffer: 1, undecidedExactOffer: 0, affirmativeExactOffer: 8,
      unknownTaskAmongAffirmative: 0, unresolvedAlternativesAmongAffirmative: 1, subsidizedUnmetIntent: 1, unmetNeedAtExactPrice: 3,
      unmetNeedFundingIntent: { 'existing-btc': 1, 'fiat-conversion': 1, unknown: 1 },
    },
    providers: {
      interviews: 3, exactOfferResponses: 3, otherOfferResponses: 0, offerNotShown: 0, declinedExactOffer: 0,
      unresolvedExactOffer: 0, insufficientInventory: 0, supportedProposals: 3, independenceUnresolved: 0,
      reportedIndependentOperatorsAtExactTerms: 2,
    },
    proposedDiscoveryFilter: summaryFilter,
  });
  t.diagnostic(`Discovery intake evidence ${JSON.stringify(report)}`);
});

test('discovery intake requires two distinct reported operators with enough stock at the exact terms', () => {
  const input = cohort();
  for (const [changes, supportedProposals, reason] of [
    [{ availableAtoms: '9999999999' }, 2, 'insufficientInventory'],
    [{ availableAtoms: null }, 2, 'unresolvedExactOffer'],
    [{ terms: 'unknown' }, 2, 'unresolvedExactOffer'],
    [{ terms: 'declined' }, 2, 'declinedExactOffer'],
    [{ operatorAlias: null }, 3, 'independenceUnresolved'],
    [{ offerSha256: alternatePin }, 2, 'otherOfferResponses'],
    [{ offerSha256: null, terms: 'unknown', availableAtoms: null }, 2, 'offerNotShown'],
  ]) {
    input.providers[2] = provider('c', changes);
    const { customers, providers, proposedDiscoveryFilter } = summarizeDiscovery(input);
    assert.equal(customers.unmetNeedAtExactPrice, 3);
    assert.equal(providers.supportedProposals, supportedProposals);
    for (const count of ['insufficientInventory', 'unresolvedExactOffer', 'declinedExactOffer', 'independenceUnresolved',
      'otherOfferResponses', 'offerNotShown']) assert.equal(providers[count], count === reason ? 1 : 0, count);
    assert.equal(providers.reportedIndependentOperatorsAtExactTerms, 1);
    assert.deepEqual(proposedDiscoveryFilter, { ...summaryFilter, countsMet: false });
  }
});

test('discovery intake binds offer exposure and refuses repeated aliases or excess interviews', () => {
  assert.equal(pinDiscoveryOffer(Object.fromEntries(Object.entries(offer).reverse())), offerPin);
  assert.notEqual(alternatePin, offerPin);
  assert.notEqual(pinDiscoveryOffer({ ...offer, termsSha256: 'b'.repeat(64) }), offerPin);
  assert.notEqual(pinDiscoveryOffer({ ...offer, allocationAtoms: '10000000001' }), offerPin);

  const input = cohort();
  const changed = summarizeDiscovery({ ...input, offer: { ...offer, priceSats: '1700' } });
  assert.equal(changed.customers.otherOfferShown, 10);
  assert.equal(changed.customers.unmetNeedAtExactPrice, 0);
  assert.equal(changed.providers.exactOfferResponses, 0);
  assert.equal(changed.proposedDiscoveryFilter.countsMet, false);

  const unshown = customer('unshown', {
    priorTask: 'unknown', routes: { sponsorship: 'unknown', deviceProofOfWork: 'unknown', existingNative: 'unknown' },
    offerSha256: null, choice: 'not-shown',
  });
  const absent = summarizeDiscovery({ ...input, customers: [unshown, customer('undecided', { choice: 'undecided' })], providers: [] });
  assert.deepEqual([absent.customers.interviews, absent.customers.exactOfferShown, absent.customers.offerNotShown], [2, 1, 1]);
  assert.deepEqual([absent.customers.unknownPriorTask, absent.customers.undecidedExactOffer], [1, 1]);
  assert.equal(absent.proposedDiscoveryFilter.countsMet, false);
  // Who would pay without a recorded task may still count. Who has no task, or a route that already works, does not.
  const affirmative = (priorTask, routes = unmetRoutes) => summarizeDiscovery({ ...input, customers: [customer('x', { priorTask, routes })] }).customers;
  for (const [fields, unknown, unmet] of [
    [['unknown'], 1, 0], [['absent'], 0, 0], [['present'], 0, 1], [['unknown', { ...unmetRoutes, sponsorship: 'adequate' }], 0, 0],
    [['unknown', { ...unmetRoutes, sponsorship: 'unknown' }], 1, 0],
  ]) {
    const { unknownTaskAmongAffirmative, unmetNeedAtExactPrice } = affirmative(...fields);
    assert.deepEqual([unknownTaskAmongAffirmative, unmetNeedAtExactPrice], [unknown, unmet], JSON.stringify(fields));
  }
  assert.throws(() => summarizeDiscovery({ ...input, customers: [{ ...unshown, choice: 'would-pay' }] }), /choice disagree/);
  assert.throws(() => summarizeDiscovery({ ...input, providers: [provider('a', { offerSha256: null })] }), /offer that was shown/);
  assert.throws(() => summarizeDiscovery({ ...input, customers: [unshown, unshown] }), /repeated interview alias/);
  assert.throws(() => summarizeDiscovery({ ...input, providers: [input.providers[0], input.providers[0]] }), /repeated interview alias/);
  assert.throws(() => summarizeDiscovery({ ...input, customers: [...input.customers, unshown] }), /interview limits/);
  assert.throws(() => summarizeDiscovery({ ...input, providers: [...input.providers, provider('d')] }), /interview limits/);
});

test('discovery intake CLI emits aggregates without exposing aliases or raw input', (t) => {
  const script = fileURLToPath(new URL('./qsr-discovery-intake.mjs', import.meta.url));
  const invoke = (input, ...args) => start(script, input, ...args);
  function start(path, input, ...args) {
    const result = spawnSync(process.execPath, [path, ...args], { input, encoding: 'utf8', timeout: 5_000 });
    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);
    return result;
  }
  const pin = invoke(JSON.stringify(offer), '--pin-offer');
  assert.equal(pin.status, 0);
  assert.equal(pin.stderr, '');
  assert.deepEqual(JSON.parse(pin.stdout), { offerSha256: offerPin });

  const input = cohort();
  const report = invoke(JSON.stringify({ ...input, source: 'interview-recorded' }));
  assert.equal(report.status, 0);
  assert.equal(report.stderr, '');
  assert.deepEqual(JSON.parse(report.stdout), summarizeDiscovery({ ...input, source: 'interview-recorded' }));
  assert.ok(!report.stdout.includes('fixture-') && !report.stdout.includes(offerPin));

  const marker = 'fixture-private-interview-detail';
  const raw = { ...input.customers[0], rawNote: marker };
  const unexpectedField = invoke(JSON.stringify({ ...input, customers: [raw] }));
  const malformedInput = invoke(`{${marker}`);
  for (const result of [unexpectedField, malformedInput]) {
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^Discovery intake refused\./);
    assert.ok(!result.stderr.includes(marker));
  }

  // A path through a symbolic link must not turn the command into a silent success.
  const directory = mkdtempSync(join(tmpdir(), 'qsr-intake-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const link = join(directory, 'intake.mjs');
  symlinkSync(script, link);
  assert.equal(start(link, JSON.stringify(offer), '--pin-offer').stdout, pin.stdout);
  assert.equal(start(link, 'not json').status, 1);
});
