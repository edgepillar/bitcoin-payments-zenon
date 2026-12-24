import { createHash } from 'node:crypto';
import { fixtureProfile } from '../qsr-checkout-journal/fixture-profiles.mjs';
import { lndFixturePaymentId, lookupHash } from './lnd-lookup.mjs';

const hex32 = /^[a-f0-9]{64}$/;
const outcomes = new Map([
  ['INITIATED', 'in-flight'], ['IN_FLIGHT', 'in-flight'], ['SUCCEEDED', 'confirmed'], ['FAILED', 'failed'],
]);

/** LND wants the hash in URL-safe base64 and with its padding, which Node's own base64url leaves out. */
export const trackPath = (hash) =>
  `/v2/router/track/${Buffer.from(hash, 'hex').toString('base64').replaceAll('+', '-').replaceAll('/', '_')}`;

/**
 * Reads what became of an approved refund and records it in the journal. The payout is identified by the payment hash
 * of the customer's refund invoice, encoded with lndFixturePaymentId(). Only LND's `status` decides. A refund that ran
 * into its time limit can still succeed, and LND then shows the reason of a failure beside it.
 */
export function createLndFixturePayoutObserver({ journal, readFixtureLookup }) {
  if (typeof journal?.observeCompensation !== 'function' || typeof readFixtureLookup !== 'function') {
    throw new TypeError('A journal and a fixture lookup are required');
  }
  return Object.freeze({
    /** Takes the approval that beginCompensation() accepted. */
    observePayout({ orderId, paymentId, payoutId, destination }) {
      const hash = lookupHash(payoutId);
      if (hash === null) throw new TypeError('The payout must name the payment hash of the refund invoice');
      const result = (status) => ({ status, orderId, payoutId });
      let response;
      try {
        response = readFixtureLookup({ method: 'GET', path: trackPath(hash) });
      } catch {
        return result('unavailable');
      }
      // LND does not know the payment. A request can still be on its way, so this alone is no failure.
      if (response === null || response === undefined) return result('payout-unknown');
      const { network, issuer, payment } = response;
      const state = outcomes.get(payment?.status);
      if (network !== fixtureProfile.network || issuer !== fixtureProfile.receiver || state === undefined ||
          payment.payment_hash !== hash) return result('invalid-observation');
      if (state === 'in-flight') return result('payout-in-flight');
      const observation = {
        orderId, paymentId, payoutId, destination, network, provider: issuer, state, amountMsat: Number(payment.value_msat),
      };
      if (state === 'confirmed') {
        // The preimage is the receipt. Only the owner of the refund invoice could release it.
        const preimage = payment.payment_preimage;
        if (!hex32.test(preimage) || createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex') !== hash) {
          return result('invalid-observation');
        }
        observation.receiptId = lndFixturePaymentId(preimage);
      }
      const recorded = journal.observeCompensation(orderId, observation);
      const matches = recorded.payoutId === payoutId &&
        (state === 'confirmed' ? recorded.payoutReceiptId === observation.receiptId : recorded.failed === true);
      return result(matches ? `payout-${state}` : 'invalid-observation');
    },
  });
}
