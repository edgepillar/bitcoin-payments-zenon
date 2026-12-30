import { createHash } from 'node:crypto';
import { fixtureProfile } from '../qsr-checkout-journal/fixture-profiles.mjs';
import {
  longestInvoiceText, longestRefundInvoiceMs, PayoutConflictError, PayoutDecidedError, refundFailureMarginMs, RefundPayableError,
} from '../qsr-checkout-journal/refund-rules.mjs';
import { int64, lndFixturePaymentId, lookupHash, positiveInt64 } from './lnd-values.mjs';

const hex32 = /^[a-f0-9]{64}$/;
const outcomes = new Map([
  ['INITIATED', 'in-flight'], ['IN_FLIGHT', 'in-flight'], ['SUCCEEDED', 'confirmed'], ['FAILED', 'failed'],
]);

/** LND wants the hash in URL-safe base64 and with its padding, which Node's own base64url leaves out. */
export const trackPath = (hash) =>
  `/v2/router/track/${Buffer.from(hash, 'hex').toString('base64').replaceAll('+', '-').replaceAll('/', '_')}`;

// What LND knows that the customer collected. The amount of the payment itself is only what was asked for. An answer
// without the parts or their amounts gives NaN. An empty fee must not count as no fee, or a part would look larger.
function collectedMsat({ htlcs }) {
  if (!Array.isArray(htlcs)) return NaN;
  let sum = 0;
  for (const { route } of htlcs.filter((htlc) => htlc?.status === 'SUCCEEDED')) {
    const total = positiveInt64(route?.total_amt_msat);
    const fees = int64(route?.total_fees_msat);
    if (total === null || fees === null || fees >= total) return NaN;
    sum += total - fees;
  }
  return sum;
}

function trusted(response, field) {
  const known = response?.network === fixtureProfile.network && response.issuer === fixtureProfile.receiver;
  return known && response[field] ? response[field] : null;
}

/** Every channel of the node that is closing or closed, or null if LND's answer is incomplete. */
function closedChannels(readFixtureLookup) {
  // In this order no channel is missed that moves from the first list to the second one in between. A channel whose other
  // side published an old state is in neither list until LND has punished that. LND no longer fills pending_closing_channels.
  const pending = trusted(readFixtureLookup({ method: 'GET', path: '/v1/channels/pending' }), 'pending');
  const closed = trusted(readFixtureLookup({ method: 'GET', path: '/v1/channels/closed' }), 'closed');
  // A missing list stays in here as an entry without a channel point.
  const entries = [pending?.waiting_close_channels, pending?.pending_force_closing_channels, closed?.channels].flat();
  const points = entries.map((entry) => (entry?.channel ?? entry)?.channel_point);
  return points.every((point) => typeof point === 'string') ? points : null;
}

/** What a refund invoice asks for, or only a status if it cannot be used for a refund. The lookup may throw. */
function decodeRefundInvoice(paymentRequest, readFixtureLookup) {
  // The customer supplies this text, and it becomes a part of the path. QR codes often hold it in capitals.
  if (typeof paymentRequest !== 'string' || paymentRequest.length > longestInvoiceText ||
      !/^(ln[a-z0-9]+|LN[A-Z0-9]+)$/.test(paymentRequest)) {
    return { status: 'refund-invoice-invalid' };
  }
  const invoiceText = paymentRequest.toLowerCase();
  const response = readFixtureLookup({ method: 'GET', path: `/v1/payreq/${invoiceText}` });
  if (response === null || response === undefined) return { status: 'refund-invoice-invalid' };
  const decoded = trusted(response, 'decoded');
  const [amountMsat, createdAt, lifetime] = [decoded?.num_msat, decoded?.timestamp, decoded?.expiry].map(int64);
  const expiresAt = 1_000 * (createdAt + lifetime);
  if (!hex32.test(decoded?.payment_hash) || amountMsat === null || createdAt === null || lifetime === null ||
      !Number.isSafeInteger(expiresAt) || !decoded.features) {
    return { status: 'invalid-observation' };
  }
  // A payment of an AMP invoice has a hash of its own, so the refund could not be found by the hash of the invoice.
  if (decoded.features[30] || decoded.features[31]) return { status: 'refund-invoice-invalid' };
  const payoutId = lndFixturePaymentId(decoded.payment_hash);
  return {
    hash: decoded.payment_hash,
    refundInvoice: { payoutId, paymentRequest: invoiceText, amountMsat, expiresAt, closedChannels: [] },
  };
}

/**
 * Checks a refund invoice of the customer before it is approved. LND pays whatever an invoice asks for, and the journal
 * cannot close a claim with another amount. A `refund-ready` answer holds the payoutId and the refundInvoice for the approval.
 * The invoice must live long enough to be paid, and not so long that a failed refund blocks the claim. An ordinary LND invoice
 * lives for one day, so the limit leaves an hour for a customer's clock that runs ahead.
 */
export function checkLndFixtureRefundInvoice({
  paymentRequest, owedMsat, readFixtureLookup, clock, minLifetimeMs = 300_000, maxLifetimeMs = longestRefundInvoiceMs,
}) {
  try {
    const { status, hash, refundInvoice } = decodeRefundInvoice(paymentRequest, readFixtureLookup);
    if (status) return { status };
    if (refundInvoice.amountMsat !== owedMsat) return { status: 'refund-wrong-amount' };
    const lifetimeMs = refundInvoice.expiresAt - clock();
    if (lifetimeMs <= 0 || lifetimeMs < minLifetimeMs || lifetimeMs > maxLifetimeMs) return { status: 'refund-wrong-expiry' };
    const known = readFixtureLookup({ method: 'GET', path: trackPath(hash) });
    if (known !== null && known !== undefined) return { status: 'refund-already-known' };
    const channels = closedChannels(readFixtureLookup);
    if (channels === null) return { status: 'invalid-observation' };
    return { status: 'refund-ready', payoutId: refundInvoice.payoutId, refundInvoice: { ...refundInvoice, closedChannels: channels } };
  } catch {
    return { status: 'unavailable' };
  }
}

/**
 * Reads the invoice of a refund that was approved without it, so that the approval can be repeated with it. Nobody knows any
 * more which channels were closed before that refund. So it names none, and every closed one leaves a failure to the operator.
 */
export function readLndFixtureRefundInvoice({ paymentRequest, readFixtureLookup }) {
  try {
    const { status, refundInvoice } = decodeRefundInvoice(paymentRequest, readFixtureLookup);
    return status ? { status } : { status: 'refund-decoded', payoutId: refundInvoice.payoutId, refundInvoice };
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
 * The journal holds everything that has to survive a restart: the refund invoice and the time at which a failure was first seen.
 */
export function createLndFixturePayoutObserver({ journal, readFixtureLookup, clock }) {
  if (typeof journal?.readPayoutStatus !== 'function' || typeof readFixtureLookup !== 'function' || typeof clock !== 'function') {
    throw new TypeError('A journal, a fixture lookup and a clock are required');
  }
  return Object.freeze({
    /** Takes one refund that was approved with beginCompensation(). readReconciliation() lists the open ones as openRefunds. */
    observePayout({ orderId, payoutId }) {
      const hash = lookupHash(payoutId);
      if (hash === null) throw new TypeError('The payout must name the payment hash of the refund invoice');
      const before = journal.readPayoutStatus(orderId, payoutId);
      if (before === null) throw new TypeError('The payout was never approved');
      const askedAt = clock();
      const result = (status) => ({ status, orderId, payoutId });
      let response;
      try {
        response = readFixtureLookup({ method: 'GET', path: trackPath(hash) });
      } catch {
        return result('unavailable');
      }
      const known = journal.readPayoutStatus(orderId, payoutId);
      const { status: recorded, paymentId, destination, refundInvoice } = known;
      if (response === null || response === undefined) {
        // A request can still be on its way, and a paid refund that was deleted from LND looks the same. So this alone is no
        // failure. An open refund loses the text of its invoice once it was seen in LND. If that was before this question, LND
        // has forgotten it since. Otherwise another process may have sent and seen it in the meantime.
        const forgotten = recorded === 'open' && before.refundInvoice !== null && !before.refundInvoice.paymentRequest;
        return result(forgotten ? 'payout-forgotten' : 'payout-unknown');
      }
      const payment = trusted(response, 'payment');
      const state = outcomes.get(payment?.status);
      if (state === undefined || payment.payment_hash !== hash) return result('invalid-observation');
      if (refundInvoice !== null && state !== 'failed' && (refundInvoice.paymentRequest !== null || refundInvoice.failedSince !== null)) {
        const failure = journal.notePayoutSeen(payoutId);
        if (failure !== null) throw new TypeError('The ledger must drop an earlier failure once the refund is on its way or paid');
      }
      // Money on its way for anything but the open approval would be paid beside it.
      if (state === 'in-flight') return result(['open', 'paid'].includes(recorded) ? 'payout-in-flight' : 'payout-conflict');
      const collected = collectedMsat(payment);
      // An operator already recorded what the customer collected. LND cannot know that better, so its answer changes nothing.
      const decided = ({ collectedMsat: recordedMsat, recordableMsat, amountMsat }) => {
        // The operator compares both amounts. So an answer without a clear one must not pass for the same.
        if (!Number.isSafeInteger(collected)) return result('invalid-observation');
        const status = recordedMsat === amountMsat ? 'payout-confirmed'
          : collected - recordedMsat <= recordableMsat ? 'payout-partly-paid' : 'payout-conflict';
        return { ...result(status), recordedMsat, collectedMsat: collected };
      };
      if (recorded === 'partly-paid' || (known.decided && state === 'confirmed')) return decided(known);
      if (positiveInt64(payment.value_msat) !== known.amountMsat) return result('invalid-observation');
      if (state === 'failed') {
        if (refundInvoice === null) {
          return result({ open: 'refund-invoice-missing', paid: 'payout-conflict', failed: 'payout-failed' }[recorded]);
        }
        const { expiresAt, failedSince: seenAt } = refundInvoice;
        const failedSince = seenAt !== null && seenAt <= askedAt ? seenAt : journal.notePayoutSeen(payoutId, askedAt);
        if (!Number.isSafeInteger(expiresAt) || !Number.isSafeInteger(failedSince)) {
          throw new TypeError('The ledger must return the expiry and the first failure in milliseconds');
        }
        if (askedAt < Math.max(expiresAt, failedSince) + refundFailureMarginMs) return result('payout-failed-waiting');
        let closed;
        try {
          closed = closedChannels(readFixtureLookup);
        } catch {
          return result('unavailable');
        }
        if (closed === null) return result('invalid-observation');
        if (closed.some((point) => !refundInvoice.closedChannels.includes(point))) return result('payout-failed-channel-closed');
      }
      const observation = {
        orderId, paymentId, payoutId, destination, network: fixtureProfile.network, provider: fixtureProfile.receiver, state,
        amountMsat: known.amountMsat,
      };
      if (state === 'confirmed') {
        // The preimage is the receipt. Only the owner of the refund invoice could release it.
        const preimage = payment.payment_preimage;
        if (!hex32.test(preimage) || createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex') !== hash) {
          return result('invalid-observation');
        }
        if (!Number.isSafeInteger(collected)) return result('invalid-observation');
        observation.receiptId = lndFixturePaymentId(preimage);
        if (collected < observation.amountMsat) {
          // Ask the customer what arrived. Then recordPartialPayout() keeps the rest owed, unless another refund was approved.
          if (recorded === 'paid') return result('payout-confirmed');
          const recordable = recorded === 'open' || Math.max(collected, 1) <= known.recordableMsat;
          return { ...result(recordable ? 'payout-partly-paid' : 'payout-conflict'), collectedMsat: collected, receiptId: observation.receiptId };
        }
      }
      let outcome;
      try {
        outcome = journal.observeCompensation(orderId, observation);
      } catch (error) {
        if (error instanceof PayoutConflictError) return result('payout-conflict');
        // The journal has a clock of its own, which may run behind this one.
        if (error instanceof RefundPayableError) return result('payout-failed-waiting');
        // An operator has recorded something else since this reader looked. That counts more than this answer.
        if (error instanceof PayoutDecidedError) return decided(journal.readPayoutStatus(orderId, payoutId));
        throw error;
      }
      const matches = outcome.payoutId === payoutId &&
        (state === 'confirmed' ? outcome.payoutReceiptId === observation.receiptId : outcome.failed === true);
      return result(matches ? `payout-${state}` : 'invalid-observation');
    },
  });
}
