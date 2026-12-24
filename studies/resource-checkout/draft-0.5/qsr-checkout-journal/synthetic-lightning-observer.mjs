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

  // The invoice of an order, or the status that says why there is none to rely on.
  function readInvoice({ orderId, paymentId, createdAt, amountMsat }) {
    let invoice;
    try {
      invoice = readFixtureInvoice(paymentId, createdAt);
    } catch {
      return { status: 'unavailable', orderId };
    }
    if (invoice === null || invoice === undefined) return { status: 'unobserved', orderId };
    return invoice.paymentId === paymentId && invoice.network === fixtureProfile.network &&
      invoice.receiver === fixtureProfile.receiver && invoice.invoiceMsat === amountMsat
      ? { invoice } : { status: 'invalid-observation', orderId };
  }

  function laterPayment(orderId, record) {
    const order = journal.readOrder(orderId);
    if (!order) return { status: 'unknown-order', orderId };
    if (order.settledAt === null) return { status: 'not-settled', orderId };
    const { invoice, ...reason } = readInvoice(order);
    if (!invoice) return reason;
    // Only a settled invoice reports an amount, so anything else gives NaN here.
    const extraMsat = invoice.paidMsat - journal.recordedMsat(orderId);
    if (!Number.isSafeInteger(extraMsat) || extraMsat < 0) return { status: 'invalid-observation', orderId };
    if (extraMsat === 0) return { status: 'nothing-later', orderId };
    if (!record) return { status: 'collected-later', orderId, extraMsat };
    const { paymentId, network, receiver, paidMsat } = invoice;
    const { waitingMsat } = journal.recordLaterPayment(orderId, { paymentId, network, receiver, collectedMsat: paidMsat });
    return waitingMsat > 0 ? { status: 'waits-for-refund', orderId, extraMsat } : { status: 'recorded-later', orderId, extraMsat };
  }

  return Object.freeze({
    observeOrder(orderId, { timeApprovalId } = {}) {
      const order = journal.readOrder(orderId);
      if (!order) return { status: 'unknown-order', orderId };
      if (order.settledAt !== null) return recordedOutcome(order);
      const { invoice, ...reason } = readInvoice(order);
      if (!invoice) return reason;
      const { paymentId, network, receiver, state, paidMsat, settledAt, partial = false } = invoice;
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

    /**
     * Compares what the journal has recorded for a paid invoice with what it has collected by now, because a paid invoice
     * can be paid once more. Only reports the difference. recordLaterPayment() also records it as owed.
     */
    findLaterPayment(orderId) {
      return laterPayment(orderId, false);
    },
    recordLaterPayment(orderId) {
      return laterPayment(orderId, true);
    },
  });
}
