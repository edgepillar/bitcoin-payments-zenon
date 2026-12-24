import { createHash } from 'node:crypto';
import { fixtureProfile } from '../qsr-checkout-journal/fixture-profiles.mjs';
import { PayoutConflictError } from '../qsr-checkout-journal/journal.mjs';
import { lndFixturePaymentId, lookupHash } from './lnd-lookup.mjs';

// LND refuses an expired invoice by its own clock, which may run behind this one. It also reports a failure a moment before
// it lists the channel that caused it. So a failure has to stand for this long, counted from both.
const failureMarginMs = 60_000;
const hex32 = /^[a-f0-9]{64}$/;
const outcomes = new Map([
  ['INITIATED', 'in-flight'], ['IN_FLIGHT', 'in-flight'], ['SUCCEEDED', 'confirmed'], ['FAILED', 'failed'],
]);

/** LND wants the hash in URL-safe base64 and with its padding, which Node's own base64url leaves out. */
export const trackPath = (hash) =>
  `/v2/router/track/${Buffer.from(hash, 'hex').toString('base64').replaceAll('+', '-').replaceAll('/', '_')}`;

// What LND knows that the customer collected. The amount of the payment itself is only what was asked for. An answer
// without the parts or their amounts gives NaN.
const collectedMsat = ({ htlcs }) => !Array.isArray(htlcs) ? NaN : htlcs.filter((htlc) => htlc?.status === 'SUCCEEDED')
  .reduce((sum, { route }) => sum + Number(route?.total_amt_msat) - Number(route?.total_fees_msat), 0);

function trusted(response, field) {
  const known = response?.network === fixtureProfile.network && response.issuer === fixtureProfile.receiver;
  return known && response[field] ? response[field] : null;
}

/** Every channel of the node that is closing or closed, or null if LND's answer is incomplete. */
function closedChannels(readFixtureLookup) {
  // In this order no channel is missed that moves from the first list to the second one in between. A channel whose other
  // side published an old state is in neither list until LND has punished that.
  const pending = trusted(readFixtureLookup({ method: 'GET', path: '/v1/channels/pending' }), 'pending');
  const closed = trusted(readFixtureLookup({ method: 'GET', path: '/v1/channels/closed' }), 'closed');
  // A missing list stays in here as an entry without a channel point.
  const entries = [pending?.waiting_close_channels, pending?.pending_force_closing_channels, closed?.channels].flat();
  const points = entries.map((entry) => (entry?.channel ?? entry)?.channel_point);
  return points.every((point) => typeof point === 'string') ? points : null;
}

/**
 * Checks a refund invoice of the customer before it is approved. LND pays whatever an invoice asks for, and the journal
 * cannot close a claim with another amount. A `refund-ready` answer holds what the approval and observePayout() need. Save
 * it before the approval. The invoice must live long enough to be paid, and not so long that a failed refund blocks the claim.
 * An ordinary LND invoice lives for one day, so the limit leaves an hour for a customer's clock that runs ahead.
 */
export function checkLndFixtureRefundInvoice({
  paymentRequest, owedMsat, readFixtureLookup, clock, minLifetimeMs = 300_000, maxLifetimeMs = 90_000_000,
}) {
  // The customer supplies this text, and it becomes a part of the path. QR codes often hold it in capitals.
  if (typeof paymentRequest !== 'string' || !/^(ln[a-z0-9]+|LN[A-Z0-9]+)$/.test(paymentRequest)) {
    return { status: 'refund-invoice-invalid' };
  }
  try {
    const response = readFixtureLookup({ method: 'GET', path: `/v1/payreq/${paymentRequest.toLowerCase()}` });
    if (response === null || response === undefined) return { status: 'refund-invoice-invalid' };
    const decoded = trusted(response, 'decoded');
    const invoiceExpiresAt = 1_000 * (Number(decoded?.timestamp) + Number(decoded?.expiry));
    if (!hex32.test(decoded?.payment_hash) || !Number.isSafeInteger(invoiceExpiresAt) || !decoded.features) {
      return { status: 'invalid-observation' };
    }
    // A payment of an AMP invoice has a hash of its own, so the refund could not be found by the hash of the invoice.
    if (decoded.features[30] || decoded.features[31]) return { status: 'refund-invoice-invalid' };
    if (decoded.num_msat !== String(owedMsat)) return { status: 'refund-wrong-amount' };
    const lifetimeMs = invoiceExpiresAt - clock();
    if (lifetimeMs <= 0 || lifetimeMs < minLifetimeMs || lifetimeMs > maxLifetimeMs) return { status: 'refund-wrong-expiry' };
    const known = readFixtureLookup({ method: 'GET', path: trackPath(decoded.payment_hash) });
    if (known !== null && known !== undefined) return { status: 'refund-already-known' };
    const channels = closedChannels(readFixtureLookup);
    if (channels === null) return { status: 'invalid-observation' };
    return { status: 'refund-ready', payoutId: lndFixturePaymentId(decoded.payment_hash), invoiceExpiresAt, closedChannels: channels };
  } catch {
    return { status: 'unavailable' };
  }
}

/**
 * Reads what became of an approved refund and records it in the journal. The payout is identified by the payment hash
 * of the customer's refund invoice, encoded with lndFixturePaymentId(). Only LND's `status` decides. A refund that ran
 * into its time limit can still succeed, and LND then shows the reason of a failure beside it.
 *
 * LND lets a failed payment be sent again. So a failure is recorded, and the claim opened for another refund, only once
 * nobody can pay the refund invoice any more. Even so, the customer may have been paid if a channel closed while the
 * refund was on its way. If it was a channel of this node, the failure is left to the operator. A channel between other
 * nodes stays invisible.
 *
 * The reader remembers when it first saw a failure. Keep one reader for as long as a refund is open. A new one starts to
 * count again, so a job that creates one for every look never records a failure.
 */
export function createLndFixturePayoutObserver({ journal, readFixtureLookup, clock }) {
  if (typeof journal?.observeCompensation !== 'function' || typeof readFixtureLookup !== 'function' || typeof clock !== 'function') {
    throw new TypeError('A journal, a fixture lookup and a clock are required');
  }
  const failedSince = new Map();
  return Object.freeze({
    /**
     * Takes the approval that beginCompensation() accepted, together with the invoiceExpiresAt and closedChannels that
     * checkLndFixtureRefundInvoice() returned before it.
     */
    observePayout({ orderId, paymentId, payoutId, destination, invoiceExpiresAt, closedChannels: closedBefore }) {
      const hash = lookupHash(payoutId);
      if (hash === null) throw new TypeError('The payout must name the payment hash of the refund invoice');
      // An expiry in seconds, as LND gives it, would look long past and open the claim at once.
      if (!Number.isSafeInteger(invoiceExpiresAt) || !(invoiceExpiresAt > journal.readOrder(orderId)?.createdAt)) {
        throw new TypeError('The expiry of the refund invoice is required in milliseconds');
      }
      if (!Array.isArray(closedBefore)) throw new TypeError('The channels that were closed before the refund are required');
      const askedAt = clock();
      const result = (status) => ({ status, orderId, payoutId });
      let response;
      try {
        response = readFixtureLookup({ method: 'GET', path: trackPath(hash) });
      } catch {
        return result('unavailable');
      }
      // LND does not know the payment. A request can still be on its way, and a paid refund that was deleted from LND looks
      // the same. So this alone is no failure.
      if (response === null || response === undefined) return result('payout-unknown');
      const payment = trusted(response, 'payment');
      const state = outcomes.get(payment?.status);
      if (state === undefined || payment.payment_hash !== hash) return result('invalid-observation');
      if (state !== 'failed') failedSince.delete(payoutId);
      const known = journal.readPayoutStatus(orderId, payoutId);
      // Money on its way for anything but the open approval would be paid beside it.
      if (state === 'in-flight') return result(['open', 'paid'].includes(known?.status) ? 'payout-in-flight' : 'payout-conflict');
      if (known?.status === 'partly-paid' || (known?.decided && state === 'confirmed')) {
        // An operator already recorded what the customer collected. LND cannot know that better, so its answer changes nothing.
        const { collectedMsat: recordedMsat, amountMsat } = known;
        return { ...result(recordedMsat === amountMsat ? 'payout-confirmed' : 'payout-partly-paid'), recordedMsat, collectedMsat: collectedMsat(payment) };
      }
      if (state === 'failed') {
        if (!failedSince.has(payoutId)) failedSince.set(payoutId, askedAt);
        if (askedAt < Math.max(invoiceExpiresAt, failedSince.get(payoutId)) + failureMarginMs) return result('payout-failed-waiting');
        let closed;
        try {
          closed = closedChannels(readFixtureLookup);
        } catch {
          return result('unavailable');
        }
        if (closed === null) return result('invalid-observation');
        if (closed.some((point) => !closedBefore.includes(point))) return result('payout-failed-channel-closed');
      }
      const observation = {
        orderId, paymentId, payoutId, destination, network: fixtureProfile.network, provider: fixtureProfile.receiver, state,
        amountMsat: Number(payment.value_msat),
      };
      if (state === 'confirmed') {
        // The preimage is the receipt. Only the owner of the refund invoice could release it.
        const preimage = payment.payment_preimage;
        if (!hex32.test(preimage) || createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex') !== hash) {
          return result('invalid-observation');
        }
        const collected = collectedMsat(payment);
        if (!Number.isSafeInteger(collected)) return result('invalid-observation');
        observation.receiptId = lndFixturePaymentId(preimage);
        if (collected < observation.amountMsat) {
          // Ask the customer what arrived. Then recordPartialPayout() keeps the rest owed, unless another refund was approved.
          if (known?.status === 'paid') return result('payout-confirmed');
          const recordable = known?.status === 'open' || known?.replaceable === true;
          return { ...result(recordable ? 'payout-partly-paid' : 'payout-conflict'), collectedMsat: collected, receiptId: observation.receiptId };
        }
      }
      let recorded;
      try {
        recorded = journal.observeCompensation(orderId, observation);
      } catch (error) {
        if (error instanceof PayoutConflictError) return result('payout-conflict');
        throw error;
      }
      const matches = recorded.payoutId === payoutId &&
        (state === 'confirmed' ? recorded.payoutReceiptId === observation.receiptId : recorded.failed === true);
      return result(matches ? `payout-${state}` : 'invalid-observation');
    },
  });
}
