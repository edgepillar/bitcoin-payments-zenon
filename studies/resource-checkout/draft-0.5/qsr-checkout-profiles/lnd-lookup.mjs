import { fixtureProfile } from '../qsr-checkout-journal/fixture-profiles.mjs';
import { createSyntheticLightningObserver } from '../qsr-checkout-journal/synthetic-lightning-observer.mjs';
import { lndFixturePaymentId, lookupHash, positiveInt64 } from './lnd-values.mjs';

export { lndFixturePaymentId };

// Mirrors the journal's forward bound for an LND clock that runs behind the journal clock.
const lndBackwardSkewMs = 1_000;
const states = new Map([
  ['OPEN', 'open'], ['ACCEPTED', 'held'], ['PENDING_SETTLE', 'held'], ['CANCELED', 'canceled'], ['SETTLED', 'settled'],
]);
const htlcStates = new Set(['ACCEPTED', 'PENDING_SETTLE', 'SETTLED', 'CANCELED', 'FAILED']);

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
