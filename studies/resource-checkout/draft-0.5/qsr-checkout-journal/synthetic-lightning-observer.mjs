import { fixtureProfile, SettlementTimeError } from './journal.mjs';

function recordedOutcome({ orderId, job, liability }) {
  if (liability === null && job !== null) return { status: 'job-recorded', orderId, job };
  // A claim can stand beside the original Fuse, which stays open for reclaim.
  if (liability !== null && job !== 'ready') return { status: 'liability-recorded', orderId, reason: liability };
  throw new Error('The recorded settlement requires reconciliation');
}

// The invoice is paid, so an operator must reconcile it although the journal cannot accept its time.
function timeConflict(orderId) {
  return { status: 'invalid-observation', orderId, reason: 'settlement-time' };
}

/**
 * Connects an order to a trusted, synchronous reader of local invoice fixtures.
 * The reader receives the order's payment ID and creation time. The caller supplies
 * only an order ID. Neither this module nor the fixture contract verifies
 * evidence from a real payment provider.
 */
export function createSyntheticLightningObserver({ journal, readFixtureInvoice, lndSecondPrecision = false }) {
  if (typeof journal?.readOrder !== 'function' ||
      typeof journal?.acceptSettlement !== 'function' ||
      typeof readFixtureInvoice !== 'function') {
    throw new TypeError('A journal and a synchronous fixture reader are required');
  }

  return Object.freeze({
    observeOrder(orderId) {
      const order = journal.readOrder(orderId);
      if (!order) return { status: 'unknown-order', orderId };
      if (order.settledAt !== null) return recordedOutcome(order);

      let invoice;
      try {
        invoice = readFixtureInvoice(order.paymentId, order.createdAt);
      } catch {
        return { status: 'unavailable', orderId };
      }
      if (invoice === null || invoice === undefined) return { status: 'unobserved', orderId };
      if (typeof invoice !== 'object' || Array.isArray(invoice)) {
        return { status: 'invalid-observation', orderId };
      }

      const { paymentId, network, receiver, state, invoiceMsat, paidMsat, settledAt } = invoice;
      if (paymentId !== order.paymentId || network !== fixtureProfile.network ||
          receiver !== fixtureProfile.receiver || invoiceMsat !== order.amountMsat) {
        return { status: 'invalid-observation', orderId };
      }
      switch (state) {
        case 'open':
        case 'held':
        case 'canceled':
          return { status: 'not-settled', orderId, invoiceState: state };
        case 'unknown':
          return { status: 'unobserved', orderId };
        case 'settled':
          if (!Number.isSafeInteger(paidMsat) || paidMsat < order.amountMsat || !Number.isSafeInteger(settledAt)) {
            return { status: 'invalid-observation', orderId };
          }
          if (settledAt < order.createdAt) return timeConflict(orderId);
          break;
        default:
          return { status: 'invalid-observation', orderId };
      }

      // Leave timing, identity consumption and the atomic job or liability
      // transition to the journal. Journal and commit errors propagate.
      try {
        const accepted = journal.acceptSettlement({
          paymentId, network, receiver, amountMsat: paidMsat, settledAt,
        }, { lndSecondPrecision });
        return recordedOutcome(accepted);
      } catch (error) {
        if (error instanceof SettlementTimeError) return timeConflict(orderId);
        throw error;
      }
    },
  });
}
