import { createHash } from 'node:crypto';
import { fixtureProfile } from '../qsr-checkout-journal/fixture-profiles.mjs';
import { PayoutConflictError } from '../qsr-checkout-journal/journal.mjs';
import { lndFixturePaymentId, lookupHash } from './lnd-lookup.mjs';

// LND refuses an expired invoice by its own clock, which may run behind this one.
const expiryMarginMs = 60_000;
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

/**
 * Reads what became of an approved refund and records it in the journal. The payout is identified by the payment hash
 * of the customer's refund invoice, encoded with lndFixturePaymentId(). Only LND's `status` decides. A refund that ran
 * into its time limit can still succeed, and LND then shows the reason of a failure beside it.
 *
 * LND lets a failed payment be sent again. So a failure is recorded, and the claim opened for another refund, only once
 * nobody can pay the refund invoice any more. Even so, the customer may have been paid if a channel closed while the
 * refund was on its way. LND's answer does not show that.
 */
export function createLndFixturePayoutObserver({ journal, readFixtureLookup, clock }) {
  if (typeof journal?.observeCompensation !== 'function' || typeof readFixtureLookup !== 'function' || typeof clock !== 'function') {
    throw new TypeError('A journal, a fixture lookup and a clock are required');
  }
  return Object.freeze({
    /**
     * Takes the approval that beginCompensation() accepted. invoiceExpiresAt is the timestamp of its refund invoice plus
     * the expiry, in milliseconds.
     */
    observePayout({ orderId, paymentId, payoutId, destination, invoiceExpiresAt }) {
      const hash = lookupHash(payoutId);
      if (hash === null) throw new TypeError('The payout must name the payment hash of the refund invoice');
      // An expiry in seconds, as LND gives it, would look long past and open the claim at once.
      if (!Number.isSafeInteger(invoiceExpiresAt) || !(invoiceExpiresAt > journal.readOrder(orderId)?.createdAt)) {
        throw new TypeError('The expiry of the refund invoice is required in milliseconds');
      }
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
      const { network, issuer, payment } = response;
      const state = outcomes.get(payment?.status);
      if (network !== fixtureProfile.network || issuer !== fixtureProfile.receiver || state === undefined ||
          payment.payment_hash !== hash) return result('invalid-observation');
      if (state === 'in-flight') {
        // Money on its way for anything but the open approval would be paid beside it.
        return result(journal.readCompensation(orderId)?.payoutId === payoutId ? 'payout-in-flight' : 'payout-conflict');
      }
      if (state === 'failed' && askedAt < invoiceExpiresAt + expiryMarginMs) return result('payout-failed-invoice-open');
      const observation = {
        orderId, paymentId, payoutId, destination, network, provider: issuer, state, amountMsat: Number(payment.value_msat),
      };
      if (state === 'confirmed') {
        // The preimage is the receipt. Only the owner of the refund invoice could release it.
        const preimage = payment.payment_preimage;
        if (!hex32.test(preimage) || createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex') !== hash) {
          return result('invalid-observation');
        }
        const collected = collectedMsat(payment);
        if (!Number.isSafeInteger(collected)) return result('invalid-observation');
        if (collected < observation.amountMsat) return result('payout-partly-paid');
        observation.receiptId = lndFixturePaymentId(preimage);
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
