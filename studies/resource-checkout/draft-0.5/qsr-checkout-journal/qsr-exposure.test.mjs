import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { summarizeExposure } from './qsr-exposure.mjs';

const scope = { profile: 'fixture-exposure', chainId: 'fixture-chain', owner: 'fixture-owner', token: 'fixture-token' };
const event = (kind, at, observedAt, fields = {}) => ({
  ...scope, kind, at, observedAt, fuseId: 'fixture-fuse', units: 12, ...fields,
});
const trace = (...observations) => ({ version: 1, clock: 'fixture-tick', scope, observations });
const debit = event('debit', 5, 6);
const unavailable = event('unavailable', 9, 10);
const spendable = event('spendable', 12, 13, {
  cancelId: 'fixture-cancel', returnId: 'fixture-return', receiveId: 'fixture-receive',
});
const release = event('journal-release', 15, 16, { receiveId: spendable.receiveId });

test('verified spendability closes resource exposure at the receipt time', () => {
  const report = summarizeExposure(trace(debit, unavailable, spendable), 13);
  assert.equal(report.confirmedExposureUnitTicks, '84');
  assert.equal(report.confirmedReturns, 1);
  assert.equal(report.unresolvedReturns, 0);
  assert.equal(report.journalReleases, 0);
});

test('unresolved exposure is bounded by the last available observation at the cutoff', () => {
  const report = summarizeExposure(trace(debit, unavailable, spendable), 12);
  assert.equal(report.unresolvedLowerBoundUnitTicks, '48');
  assert.equal(report.exposureLowerBoundUnitTicks, '48');
  assert.equal(report.unresolvedReturns, 1);
  assert.equal(summarizeExposure(trace(debit, unavailable), 100).unresolvedLowerBoundUnitTicks, '48');
  assert.deepEqual([5, 6].map((cutoff) => summarizeExposure(trace(debit), cutoff).debits), [0, 1]);
});

test('journal release measures the separate hold after spendability', () => {
  const observations = trace(debit, unavailable, spendable, release);
  assert.equal(summarizeExposure(observations, 15).journalReleases, 0);
  assert.equal(summarizeExposure(observations, 16).journalReleases, 1);
  assert.equal(summarizeExposure(observations, 16).releasedHoldUnitTicks, '36');
  assert.throws(() => summarizeExposure(trace(debit, release), 16), /verified spendable receipt/);
});

test('scope, ordering and identity mismatches refuse exposure reporting', () => {
  assert.throws(() => summarizeExposure(trace(debit, { ...unavailable, owner: 'fixture-other-owner' }), 12), /scope mismatch/);
  assert.throws(() => summarizeExposure(trace(debit, spendable, unavailable), 15), /times are out of order/);
  assert.throws(() => summarizeExposure(trace(debit, { ...spendable, receiveId: debit.fuseId }), 15), /already in use/);
});

test('CLI failure has a nonzero exit, empty stdout and a refusal on stderr', () => {
  const cli = fileURLToPath(new URL('./qsr-exposure.mjs', import.meta.url));
  const result = spawnSync(process.execPath, ['--no-experimental-sqlite', cli, '16'], {
    encoding: 'utf8', input: JSON.stringify(trace(debit, release)), timeout: 5_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^Exposure report refused\. Journal release does not match a verified spendable receipt\n$/);
});
