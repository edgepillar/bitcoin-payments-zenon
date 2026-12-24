import { fixtureProfile } from '../qsr-checkout-journal/fixture-profiles.mjs';
import { createSyntheticLightningObserver } from '../qsr-checkout-journal/synthetic-lightning-observer.mjs';

// Mirrors the journal's forward bound for an LND clock that runs behind the journal clock.
const lndBackwardSkewMs = 1_000;
const identity = /^fixture-lnd-([a-z0-9]{50})$/;
const states = new Map([
  ['OPEN', 'open'], ['ACCEPTED', 'held'], ['PENDING_SETTLE', 'held'], ['CANCELED', 'canceled'], ['SETTLED', 'settled'],
]);
const htlcStates = new Set(['ACCEPTED', 'PENDING_SETTLE', 'SETTLED', 'CANCELED', 'FAILED']);

/** Encode all 32 bytes of a synthetic payment hash as a journal fixture ID. */
export function lndFixturePaymentId(hash) {
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) {
    throw new TypeError('A 32-byte lowercase hexadecimal fixture hash is required');
  }
  return `fixture-lnd-${BigInt(`0x${hash}`).toString(36).padStart(50, '0')}`;
}

/** Decode such an ID. Anything else gives null. */
export function lookupHash(paymentId) {
  const match = identity.exec(paymentId);
  if (match === null) return null;
  let hash = 0n;
  for (const digit of match[1]) hash = 36n * hash + BigInt(parseInt(digit, 36));
  const hex = hash.toString(16);
  return hex.length <= 64 ? hex.padStart(64, '0') : null;
}

function positiveInt64(value) {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,15}$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

// LND's own total can include HTLCs that are still pending. A canceled invoice keeps whatever was collected before it
// failed. So only the HTLCs that LND reports as settled count as money received.
function collectedPayment({ htlcs }) {
  if (!Array.isArray(htlcs)) return null;
  let paidMsat = 0;
  let resolvedAt = 0;
  for (const htlc of htlcs) {
    if (!htlcStates.has(htlc?.state)) return null;
    if (htlc.state !== 'SETTLED') continue;
    const amount = positiveInt64(htlc.amt_msat);
    const seconds = positiveInt64(htlc.resolve_time);
    if (amount === null || seconds === null) return null;
    paidMsat += amount;
    resolvedAt = Math.max(resolvedAt, seconds);
  }
  return Number.isSafeInteger(paidMsat) ? { paidMsat, resolvedAt } : null;
}

function normalizeInvoice(response, hash, paymentId, createdAt) {
  if (response == null) return null;
  const { network, issuer, invoice } = response;
  if (network !== fixtureProfile.network || issuer !== fixtureProfile.receiver || !invoice) return false;
  if (invoice.r_hash !== Buffer.from(hash, 'hex').toString('base64') ||
      (invoice.is_amp !== undefined && invoice.is_amp !== false) ||
      (invoice.is_keysend !== undefined && invoice.is_keysend !== false)) return false;
  const state = states.get(invoice.state);
  const invoiceMsat = positiveInt64(invoice.value_msat);
  if (state === undefined || invoiceMsat === null) return false;
  const normalized = { paymentId, network, receiver: issuer, invoiceMsat, state };
  if (state === 'open' || state === 'held') return normalized;
  const collected = collectedPayment(invoice);
  if (collected === null) return false;
  const { paidMsat, resolvedAt } = collected;
  const partial = state === 'canceled';
  if (partial && paidMsat === 0) return normalized;
  const seconds = partial ? resolvedAt : positiveInt64(invoice.settle_date);
  if (seconds === null || !Number.isSafeInteger(seconds * 1_000)) return false;
  const secondStart = seconds * 1_000;
  // LND truncates to seconds and its clock may lag. Order creation bounds a settlement within that tolerance.
  const nearCreation = secondStart < createdAt && createdAt - secondStart < 1_000 + lndBackwardSkewMs;
  return { ...normalized, state: 'settled', partial, paidMsat, settledAt: nearCreation ? createdAt : secondStart };
}

/** Normalize LND REST-shaped fixtures into the existing journal observer. */
export function createLndFixtureObserver({ journal, readFixtureLookup }) {
  if (typeof readFixtureLookup !== 'function') throw new TypeError('A fixture lookup is required');
  return createSyntheticLightningObserver({
    journal,
    lndSecondPrecision: true,
    readFixtureInvoice(paymentId, createdAt) {
      const hash = lookupHash(paymentId);
      if (hash === null) return false;
      const lookup = { method: 'GET', path: `/v1/invoice/${hash}` };
      return normalizeInvoice(readFixtureLookup(lookup), hash, paymentId, createdAt);
    },
  });
}
