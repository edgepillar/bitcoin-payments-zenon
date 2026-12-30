// What a ledger and the reader of refunds have to agree on.

/**
 * LND refuses an expired invoice by its own clock, which may run behind this one. It also reports a failure a moment before it
 * lists the channel that caused it. So a failure counts only this long after both.
 */
export const refundFailureMarginMs = 60_000;
/** A failed refund blocks its claim until its invoice has expired. LND's invoices live for one day by default. */
export const longestRefundInvoiceMs = 90_000_000;
/** LND reads no invoice that has more characters than this. */
export const longestInvoiceText = 7_089;

/** A payout that has a known outcome already is reported with another one. The customer may have been paid twice. */
export class PayoutConflictError extends Error {}
/** A refund is reported as failed while its invoice can still be paid. */
export class RefundPayableError extends Error {}
/** A payout is reported with another outcome than an operator recorded for it. Only another decision can change that one. */
export class PayoutDecidedError extends Error {}
