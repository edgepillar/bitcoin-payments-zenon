import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isFixtureId } from './fixture-profiles.mjs';

const clock = 'fixture-tick';
const scopeFields = ['profile', 'chainId', 'owner', 'token'];
const observationFields = [...scopeFields, 'kind', 'fuseId', 'units', 'at', 'observedAt'];
const operationIds = new Map([
  ['debit', []],
  ['unavailable', []],
  ['spendable', ['cancelId', 'returnId', 'receiveId']],
  ['journal-release', ['receiveId']],
]);

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function fixtureTick(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Summarize one fixture profile from normalized, already verified observations. */
export function summarizeExposure(trace, cutoffTick) {
  requireCondition(fixtureTick(cutoffTick), 'Expected a nonnegative integer cutoff tick');
  requireCondition(trace?.version === 1 && trace.clock === clock && Array.isArray(trace.observations) &&
    scopeFields.every((field) => isFixtureId(trace.scope?.[field])), 'Expected a version 1 fixture trace');

  const lots = new Map();
  const usedIds = new Set();
  let lastObservedAt = 0;

  function claimId(id) {
    requireCondition(!usedIds.has(id), 'An operation identifier is already in use');
    usedIds.add(id);
  }

  for (const event of trace.observations) {
    const ids = operationIds.get(event?.kind);
    requireCondition(ids && Object.keys(event).length === observationFields.length + ids.length &&
      observationFields.every((field) => Object.hasOwn(event, field)) &&
      [event.fuseId, ...ids.map((field) => event[field])].every(isFixtureId), 'Invalid observation fields');
    requireCondition(scopeFields.every((field) => event[field] === trace.scope[field]), 'Observation scope mismatch');
    const { fuseId, units, at, observedAt } = event;
    requireCondition(Number.isSafeInteger(units) && units > 0, 'Expected positive integer fixture units');
    requireCondition(fixtureTick(at) && fixtureTick(observedAt) && at <= observedAt && observedAt >= lastObservedAt,
      'Observation times are out of order');
    lastObservedAt = observedAt;

    if (event.kind === 'debit') {
      claimId(fuseId);
      lots.set(fuseId, { debit: event, lastUnavailableAt: -1, lowerBoundThrough: at });
      continue;
    }

    const lot = lots.get(fuseId);
    requireCondition(lot && units === lot.debit.units && at >= lot.debit.at, 'Observation does not match its original debit');
    switch (event.kind) {
      case 'unavailable':
        requireCondition(!lot.receipt && at >= lot.lastUnavailableAt, 'Unavailability observations are out of order');
        lot.lastUnavailableAt = at;
        if (observedAt <= cutoffTick) lot.lowerBoundThrough = at;
        break;
      case 'spendable':
        requireCondition(!lot.receipt && at > lot.lastUnavailableAt, 'Spendable receipt conflicts with earlier evidence');
        for (const field of ids) claimId(event[field]);
        lot.receipt = event;
        break;
      case 'journal-release':
        requireCondition(!lot.release && lot.receipt?.receiveId === event.receiveId && at >= lot.receipt.observedAt,
          'Journal release does not match a verified spendable receipt');
        lot.release = event;
        break;
    }
  }

  let debits = 0;
  let confirmedReturns = 0;
  let journalReleases = 0;
  let confirmedExposure = 0n;
  let unresolvedLowerBound = 0n;
  let releasedHold = 0n;
  for (const { debit, lowerBoundThrough, receipt, release } of lots.values()) {
    if (debit.observedAt > cutoffTick) continue;
    debits += 1;
    const units = BigInt(debit.units);
    if (receipt && receipt.observedAt <= cutoffTick) {
      confirmedReturns += 1;
      confirmedExposure += units * BigInt(receipt.at - debit.at);
      if (release && release.observedAt <= cutoffTick) {
        journalReleases += 1;
        releasedHold += units * BigInt(release.at - receipt.at);
      }
    } else {
      unresolvedLowerBound += units * BigInt(lowerBoundThrough - debit.at);
    }
  }

  return {
    clock, cutoffTick, debits, confirmedReturns, unresolvedReturns: debits - confirmedReturns, journalReleases,
    confirmedExposureUnitTicks: confirmedExposure.toString(),
    unresolvedLowerBoundUnitTicks: unresolvedLowerBound.toString(),
    exposureLowerBoundUnitTicks: (confirmedExposure + unresolvedLowerBound).toString(),
    releasedHoldUnitTicks: releasedHold.toString(),
  };
}

export async function readTrace() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.byteLength;
    requireCondition(bytes <= 1024 * 1024, 'Expected at most 1 MiB of trace JSON');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('Expected valid trace JSON');
  }
}

/** Tell whether a module was started from the command line, also when its path contains a symbolic link. */
export function startedDirectly(moduleUrl) {
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === moduleUrl;
  } catch {
    return false;
  }
}

if (startedDirectly(import.meta.url)) {
  try {
    const [cutoff, ...extra] = process.argv.slice(2);
    requireCondition(typeof cutoff === 'string' && /^(0|[1-9][0-9]*)$/.test(cutoff) &&
      fixtureTick(Number(cutoff)) && extra.length === 0, 'Usage: node qsr-exposure.mjs <cutoff-tick> < trace.json');
    const report = summarizeExposure(await readTrace(), Number(cutoff));
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`Exposure report refused. ${error.message}\n`);
    process.exitCode = 1;
  }
}
