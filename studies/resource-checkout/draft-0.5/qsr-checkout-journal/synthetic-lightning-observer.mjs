import { fixtureProfile, SettlementTimeError } from './journal.mjs';

function recordedOutcome({ orderId, job, liability }) {
  if (liability === null && job !== null) return { status: 'job-recorded', orderId, job };
  // A claim can stand beside the original Fuse, which stays open for reclaim.
  if (liability !== null && job !== 'ready') return { status: 'liability-recorded', orderId, reason: liability };
  throw new Error('The recorded settlement requires reconciliation');
}

/**
 * Connects an order to a trusted, synchronous reader of local invoice fixtures.
 * The reader receives the order's payment ID and creation time. The caller supplies
 * only an order ID, and an operator's timeApprovalId for a paid invoice that was
 * reported with the reason settlement-time. A settled invoice reports the amount
 * that was finally collected. Only a partial one may be below the price. Neither
 * this module nor the fixture contract verifies evidence from a real payment provider.
 */
export function createSyntheticLightningObserver({ journal, readFixtureInvoice, lndSecondPrecision = false }) {
  if (typeof journal?.readOrder !== 'function' ||
      typeof journal?.recordCanceledInvoice !== 'function' || typeof journal?.recordOpenInvoice !== 'function' ||
      typeof journal?.acceptSettlement !== 'function' ||
      typeof readFixtureInvoice !== 'function') {
    throw new TypeError('A journal and a synchronous fixture reader are required');
  }

  return Object.freeze({
    observeOrder(orderId, { timeApprovalId } = {}) {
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

      const { paymentId, network, receiver, state, invoiceMsat, paidMsat, settledAt, partial = false } = invoice;
      if (paymentId !== order.paymentId || network !== fixtureProfile.network ||
          receiver !== fixtureProfile.receiver || invoiceMsat !== order.amountMsat) {
        return { status: 'invalid-observation', orderId };
      }
      switch (state) {
        case 'canceled':
          journal.recordCanceledInvoice(orderId);
          return { status: 'not-settled', orderId, invoiceState: state };
        case 'open':
        case 'held':
          journal.recordOpenInvoice(orderId);
          return { status: 'not-settled', orderId, invoiceState: state };
        case 'unknown':
          return { status: 'unobserved', orderId };
        case 'settled':
          if (!Number.isSafeInteger(paidMsat) || paidMsat < (partial === true ? 1 : order.amountMsat) ||
              !Number.isSafeInteger(settledAt) || settledAt < 0) {
            return { status: 'invalid-observation', orderId };
          }
          break;
        default:
          return { status: 'invalid-observation', orderId };
      }

      // Leave timing, identity consumption and the atomic job or liability
      // transition to the journal. Journal and commit errors propagate.
      try {
        const accepted = journal.acceptSettlement({
          paymentId, network, receiver, amountMsat: paidMsat, settledAt, partial,
        }, { lndSecondPrecision, timeApprovalId });
        return recordedOutcome(accepted);
      } catch (error) {
        // The invoice is paid, so an operator must decide although the journal cannot accept its time.
        if (error instanceof SettlementTimeError) return { status: 'invalid-observation', orderId, reason: 'settlement-time' };
        throw error;
      }
    },
  });
}
