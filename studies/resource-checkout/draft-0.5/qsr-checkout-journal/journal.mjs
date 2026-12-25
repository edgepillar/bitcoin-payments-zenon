import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fixtureCancelFuseProfile, fixtureFuseProfile, fixtureProfile, isFixtureId, normalizeFixtureAccountFrontier } from './fixture-profiles.mjs';
import {
  matchesFixtureAnchor, normalizeFixtureAnchor,
  matchingEligibilityHeight, matchingFusionHeight, matchingReturnSend, matchingSpendableReturn,
  normalizeFixtureObserverIds, projectFixtureAccountBlock, projectFixtureBuyerReceive, projectFixtureCancellation,
  projectFixtureFusion, readFixtureObservationAgreement,
} from './synthetic-zenon-observations.mjs';
import { normalizeFixtureTaskPrice, taskPriceFitsLot } from './synthetic-task-plasma.mjs';

export { fixtureCancelFuseProfile, fixtureFuseProfile, fixtureProfile, isFixtureId, normalizeFixtureAccountFrontier };

// Since v26 a recorded return keeps its lot committed until it is final. Since v28 a refund can be paid in part, and money
// that arrives after the settlement has a claim of its own. Since v30 the journal keeps the invoice of an approved refund,
// and since v32 which Fuses are final.
const schemaVersion = 32;
const providerPlasmaSchemaVersion = 33;
const deliveryWindowMs = 120_000;
const lndForwardSkewMs = 1_000;
export class SettlementTimeError extends Error {}
/** A payout that has a known outcome already is reported with another one. The customer may have been paid twice. */
export class PayoutConflictError extends Error {}
/** A refund is reported as failed while its invoice can still be paid. */
export class RefundPayableError extends Error {}
const providerPriceScale = 1_000n;
// A go-zenon node refuses to roll back more than 30 momentums, so a block this deep is final.
const finalDepth = 30;
// The contract keeps a fusion for 3,600 momentums after it was confirmed, so any Fuse after the quote meets this promise.
const fusionLifetime = 3_600;
const fixturePayloadLimit = 4096;
const minimumHeightColumn = 'min_eligible_height INTEGER CHECK (min_eligible_height > 0)';
const cancellationSchema = `
  CREATE TABLE cancellations (
    order_id TEXT PRIMARY KEY REFERENCES jobs (order_id),
    cancel_id TEXT NOT NULL UNIQUE
  ) STRICT;
`;

const compensationSchema = (table, liability) => `
  CREATE TABLE ${table} (
    order_id TEXT PRIMARY KEY REFERENCES ${liability} (order_id),
    approval_id TEXT NOT NULL UNIQUE,
    payout_id TEXT NOT NULL UNIQUE,
    destination TEXT NOT NULL,
    receipt_id TEXT UNIQUE CHECK (receipt_id IS NULL OR receipt_id <> payout_id)
  ) STRICT;
`;

const liabilitySchema = `
  CREATE TABLE liabilities (
    order_id TEXT PRIMARY KEY REFERENCES settlements (order_id),
    reason TEXT NOT NULL CHECK (reason IN ('quote-expired', 'overpaid', 'underpaid', 'delivery-timeout'))
  ) STRICT;
`;
const taskDeadlineColumn = 'task_deadline_at INTEGER CHECK (task_deadline_at > created_at)';
const paidAmountColumn = 'paid_msat INTEGER CHECK (paid_msat > 0)';
const observedAtColumn = 'observed_at INTEGER CHECK (observed_at >= 0)';
const plannedPriceColumn = 'planned_price INTEGER CHECK (planned_price >= 1000)';

const shortfallSchema = `
  CREATE TABLE delivery_shortfalls (
    order_id TEXT PRIMARY KEY REFERENCES jobs (order_id),
    eligible_height INTEGER NOT NULL CHECK (eligible_height > 0)
  ) STRICT;
  ${compensationSchema('shortfall_compensations', 'delivery_shortfalls')}
`;

const returnReceiveSchema = `
  CREATE TABLE return_receives (
    order_id TEXT PRIMARY KEY REFERENCES cancellations (order_id),
    return_id TEXT NOT NULL UNIQUE,
    receive_id TEXT NOT NULL UNIQUE,
    cancel_height INTEGER NOT NULL CHECK (cancel_height > 0),
    CHECK (return_id <> receive_id)
  ) STRICT;
`;

const observationSchema = `
  CREATE TABLE observation_agreements (
    order_id TEXT NOT NULL REFERENCES jobs (order_id),
    step TEXT NOT NULL CHECK (step IN ('fuse-observed', 'cancel-authorized', 'receive-authorized', 'return-verified')),
    receipt TEXT NOT NULL,
    PRIMARY KEY (order_id, step)
  ) STRICT;
`;

const taskPriceSchema = `
  CREATE TABLE task_plasma_quotes (
    order_id TEXT PRIMARY KEY REFERENCES orders (id),
    task_id TEXT NOT NULL,
    evidence TEXT NOT NULL
  ) STRICT;
  CREATE INDEX task_plasma_by_task ON task_plasma_quotes (task_id);
`;

const buyerReceiveSchema = `
  CREATE TABLE buyer_receive_tasks (
    order_id TEXT PRIMARY KEY REFERENCES orders (id),
    incoming_id TEXT NOT NULL,
    start_height INTEGER NOT NULL CHECK (start_height > 0),
    deadline_height INTEGER NOT NULL CHECK (deadline_height > start_height),
    receive_id TEXT UNIQUE,
    receipt TEXT,
    CHECK ((receive_id IS NULL) = (receipt IS NULL))
  ) STRICT;
  CREATE INDEX buyer_receive_tasks_by_incoming ON buyer_receive_tasks (incoming_id);
`;

// Provider charges from the pinned Go fixture's Alphanet Plasma table.
const fusePublication = {
  preparation: 'fuse_preparations', frontier: 'fuse_frontiers', parent: 'jobs', operation: 'Fuse', basePlasma: 52_500n,
};
const cancelPublication = {
  preparation: 'cancel_preparations', frontier: 'cancel_frontiers', parent: 'cancellations',
  operation: 'CancelFuse', basePlasma: 73_500n,
};
const receivePublication = {
  preparation: 'receive_preparations', frontier: 'receive_frontiers', parent: 'return_receives',
  operation: 'Receive', basePlasma: 21_000n,
};
const providerPlasmaSchema = `
  CREATE TABLE provider_plasma_signing (
    order_id TEXT NOT NULL REFERENCES orders (id),
    operation TEXT NOT NULL CHECK (operation IN ('Fuse', 'CancelFuse', 'Receive')),
    price INTEGER NOT NULL CHECK (price >= 1000),
    PRIMARY KEY (order_id, operation)
  ) STRICT;
`;
const publications = [fusePublication, cancelPublication, receivePublication];

const supersededSchema = `
  CREATE TABLE superseded_operations (
    order_id TEXT NOT NULL REFERENCES orders (id),
    operation TEXT NOT NULL CHECK (operation IN ('Fuse', 'CancelFuse', 'Receive')),
    account_height INTEGER NOT NULL CHECK (account_height > 1),
    operation_id TEXT UNIQUE,
    payload_sha256 TEXT,
    block_id TEXT NOT NULL,
    evidence TEXT NOT NULL,
    PRIMARY KEY (order_id, operation, account_height)
  ) STRICT;
`;

const settlementApprovalSchema = `
  CREATE TABLE settlement_approvals (
    order_id TEXT PRIMARY KEY REFERENCES settlements (order_id),
    approval_id TEXT NOT NULL UNIQUE
  ) STRICT;
`;

const canceledInvoiceSchema = `
  CREATE TABLE canceled_invoices (order_id TEXT PRIMARY KEY REFERENCES orders (id)) STRICT;
`;

const laterPaymentColumn = 'later_payment INTEGER NOT NULL DEFAULT 0 CHECK (later_payment IN (0, 1))';
const failedPayoutSchema = `
  CREATE TABLE failed_payouts (
    payout_id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL REFERENCES orders (id),
    approval_id TEXT NOT NULL UNIQUE,
    destination TEXT NOT NULL,
    amount_msat INTEGER NOT NULL CHECK (amount_msat > 0),
    ${laterPaymentColumn}
  ) STRICT;
`;

// What a customer collected of a refund that did not close its claim: of one that lost a part, or of one that was recorded as
// failed and arrived after all. The rest stays owed. Every decision of an operator about it is kept, so that none can be
// used again or repeated after a newer one replaced it.
const partialPayoutSchema = `
  CREATE TABLE partial_payouts (
    payout_id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL REFERENCES orders (id),
    approval_id TEXT NOT NULL UNIQUE,
    destination TEXT NOT NULL,
    receipt_id TEXT NOT NULL UNIQUE,
    amount_msat INTEGER NOT NULL,
    collected_msat INTEGER NOT NULL CHECK (collected_msat > 0 AND collected_msat <= amount_msat),
    ${laterPaymentColumn}
  ) STRICT;
  CREATE TABLE payout_decisions (
    decision_id TEXT PRIMARY KEY,
    payout_id TEXT NOT NULL,
    collected_msat INTEGER NOT NULL CHECK (collected_msat >= 0)
  ) STRICT;
`;

// Money that a settled invoice collected afterwards and that is still owed or was refunded with a receipt of its own. Only the
// last claim of an order can be without a receipt.
const laterPaymentSchema = `
  CREATE TABLE later_payments (
    order_id TEXT NOT NULL REFERENCES settlements (order_id),
    number INTEGER NOT NULL CHECK (number > 0),
    amount_msat INTEGER NOT NULL CHECK (amount_msat > 0),
    approval_id TEXT UNIQUE,
    payout_id TEXT UNIQUE,
    destination TEXT,
    receipt_id TEXT UNIQUE CHECK (receipt_id IS NULL OR (payout_id IS NOT NULL AND receipt_id <> payout_id)),
    PRIMARY KEY (order_id, number),
    CHECK ((approval_id IS NULL) = (payout_id IS NULL) AND (approval_id IS NULL) = (destination IS NULL))
  ) STRICT;
`;

// What it takes to send an approved refund and to judge its failure, so that a restart loses nothing. The text of the
// invoice is needed only until the Lightning node knows the payment. Without it nobody can send the refund again, even if
// the node forgets the payment later.
const refundInvoiceSchema = `
  CREATE TABLE refund_invoices (
    payout_id TEXT PRIMARY KEY,
    payment_request TEXT,
    expires_at INTEGER NOT NULL CHECK (expires_at > 0),
    closed_channels TEXT NOT NULL,
    failed_since INTEGER
  ) STRICT;
`;

// Deliveries whose Fuse no rollback can remove or move any more.
const finalFuseSchema = `
  CREATE TABLE final_fuses (
    order_id TEXT PRIMARY KEY REFERENCES orders (id),
    momentum_height INTEGER NOT NULL CHECK (momentum_height > 0)
  ) STRICT;
`;

const preparationSchema = ({ preparation, parent }) => `
  CREATE TABLE ${preparation} (
    order_id TEXT PRIMARY KEY REFERENCES ${parent} (order_id),
    payload BLOB,
    payload_sha256 TEXT UNIQUE,
    CHECK (
      (payload IS NULL AND payload_sha256 IS NULL) OR
      (payload IS NOT NULL AND length(payload) BETWEEN 1 AND ${fixturePayloadLimit} AND
        payload_sha256 IS NOT NULL AND length(payload_sha256) = 64)
    )
  ) STRICT;
`;

const frontierSchema = ({ frontier, preparation }) => `
  CREATE TABLE ${frontier} (
    order_id TEXT PRIMARY KEY REFERENCES ${preparation} (order_id),
    frontier_id TEXT NOT NULL,
    frontier_height INTEGER NOT NULL CHECK (frontier_height > 0),
    publication_state TEXT NOT NULL DEFAULT 'pending'
      CHECK (publication_state IN ('pending', 'conflicted', 'authorized')),
    ${plannedPriceColumn}
  ) STRICT;
`;

const schema = `
  CREATE TABLE policy (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    terms TEXT NOT NULL
  ) STRICT;

  CREATE TABLE orders (
    id TEXT PRIMARY KEY,
    beneficiary TEXT NOT NULL,
    payment_id TEXT NOT NULL UNIQUE,
    amount_msat INTEGER NOT NULL CHECK (amount_msat > 0),
    allocation_units INTEGER NOT NULL CHECK (allocation_units > 0),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
    inventory TEXT NOT NULL CHECK (inventory IN ('reserved', 'released', 'committed', 'recovered')),
    ${minimumHeightColumn},
    ${taskDeadlineColumn},
    UNIQUE (id, payment_id)
  ) STRICT;

  CREATE TABLE settlements (
    payment_id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL UNIQUE,
    settled_at INTEGER NOT NULL,
    ${paidAmountColumn},
    ${observedAtColumn},
    FOREIGN KEY (order_id, payment_id) REFERENCES orders (id, payment_id)
  ) STRICT;

  CREATE TABLE jobs (
    order_id TEXT PRIMARY KEY REFERENCES settlements (order_id),
    status TEXT NOT NULL CHECK (status IN ('ready', 'unresolved', 'delivered')),
    fuse_id TEXT UNIQUE,
    eligible_height INTEGER,
    CHECK (
      (status = 'ready' AND fuse_id IS NULL AND eligible_height IS NULL) OR
      (status = 'unresolved' AND fuse_id IS NOT NULL AND eligible_height IS NULL) OR
      (status = 'delivered' AND fuse_id IS NOT NULL AND eligible_height IS NOT NULL)
    )
  ) STRICT;

  ${liabilitySchema}

  CREATE TABLE returns (
    order_id TEXT PRIMARY KEY REFERENCES jobs (order_id),
    return_id TEXT NOT NULL UNIQUE,
    receive_id TEXT NOT NULL UNIQUE,
    receive_height INTEGER NOT NULL
  ) STRICT;
  ${cancellationSchema}
  ${compensationSchema('compensations', 'liabilities')}
  ${preparationSchema(fusePublication)}
  ${frontierSchema(fusePublication)}
  ${preparationSchema(cancelPublication)}
  ${frontierSchema(cancelPublication)}
  ${returnReceiveSchema}
  ${preparationSchema(receivePublication)}
  ${frontierSchema(receivePublication)}
  ${shortfallSchema}
  ${observationSchema}
  ${taskPriceSchema}
  ${buyerReceiveSchema}
  ${supersededSchema}
  ${settlementApprovalSchema}
  ${canceledInvoiceSchema}
  ${failedPayoutSchema}
  ${partialPayoutSchema}
  ${laterPaymentSchema}
  ${refundInvoiceSchema}
  ${finalFuseSchema}
`;

const orderColumns = `
  o.id AS orderId, o.beneficiary, o.payment_id AS paymentId,
    o.amount_msat AS amountMsat, o.allocation_units AS allocationUnits,
    o.created_at AS createdAt, o.expires_at AS expiresAt, o.inventory,
    s.settled_at AS settledAt, j.status AS job, j.fuse_id AS fuseId,
    j.eligible_height AS eligibleHeight,
    r.return_id AS returnId, r.receive_id AS receiveId, r.receive_height AS receiveHeight
`;

const orderTables = `
  FROM orders o
  LEFT JOIN settlements s ON s.order_id = o.id
  LEFT JOIN jobs j ON j.order_id = o.id
  LEFT JOIN liabilities l ON l.order_id = o.id
  LEFT JOIN returns r ON r.order_id = o.id
`;

const shortfallOrderColumns = `
  COALESCE(l.reason, CASE WHEN d.order_id IS NOT NULL THEN 'delivery-shortfall' END) AS liability,
  d.eligible_height AS shortfallHeight
`;
const shortfallOrderTable = 'LEFT JOIN delivery_shortfalls d ON d.order_id = o.id';
const taskPriceOrderTable = 'LEFT JOIN task_plasma_quotes tp ON tp.order_id = o.id';
const buyerReceiveOrderTable = 'LEFT JOIN buyer_receive_tasks bt ON bt.order_id = o.id';
const buyerReceiveOrderColumns = `
  bt.incoming_id AS buyerIncomingId, bt.start_height AS buyerStartHeight, bt.deadline_height AS buyerDeadlineHeight
`;
const settlementColumns = `
  o.task_deadline_at AS taskDeadlineAt, s.paid_msat AS paidMsat, s.observed_at AS observedAt
`;
const returnedColumn = `
  (SELECT sum(collected_msat) FROM partial_payouts pp WHERE pp.order_id = o.id AND pp.later_payment = 0) AS returnedMsat
`;
const orderView = `
  SELECT ${orderColumns}, ${settlementColumns}, ${returnedColumn}, o.min_eligible_height AS minEligibleHeight, ${shortfallOrderColumns},
    tp.evidence AS taskPriceEvidence, ${buyerReceiveOrderColumns}
  ${orderTables} ${shortfallOrderTable} ${taskPriceOrderTable} ${buyerReceiveOrderTable} WHERE o.id = ?
`;

function orderRecord(row) {
  const {
    minEligibleHeight, shortfallHeight, taskPriceEvidence, buyerIncomingId, buyerStartHeight, buyerDeadlineHeight,
    paidMsat, observedAt, taskDeadlineAt, returnedMsat, ...record
  } = row;
  const evidence = taskPriceEvidence == null ? null : JSON.parse(taskPriceEvidence);
  const price = normalizeFixtureTaskPrice(evidence);
  const observerIds = normalizeFixtureObserverIds(evidence?.observerIds);
  requireCondition(taskPriceEvidence == null || (price?.beneficiary === record.beneficiary &&
    (evidence.observerIds === undefined || observerIds !== null)), 'invalid recorded task price');
  const taskPrice = observerIds ? { ...price, observerIds } : price;
  return {
    ...record,
    ...(paidMsat == null ? {} : { paidMsat }),
    ...(returnedMsat == null ? {} : { returnedMsat }),
    ...(taskDeadlineAt == null ? {} : { taskDeadlineAt }),
    ...(observedAt == null ? {} : {
      observedAt, deliveryDeadlineAt: Math.min(observedAt + deliveryWindowMs, taskDeadlineAt ?? Infinity),
    }),
    ...(minEligibleHeight == null ? {} : { minEligibleHeight }),
    ...(shortfallHeight == null ? {} : { shortfallHeight }),
    ...(taskPrice === null ? {} : { taskPrice }),
    ...(buyerIncomingId == null ? {} : { buyerReceiveTask: {
      incomingId: fixtureId(buyerIncomingId, 'incomingId'), startHeight: buyerStartHeight, deadlineHeight: buyerDeadlineHeight,
    } }),
  };
}

function readBuyerReceiveReceipt(db, orderId) {
  const row = db.prepare('SELECT receipt FROM buyer_receive_tasks WHERE order_id = ?').get(orderId);
  return row?.receipt == null ? null : JSON.parse(row.receipt);
}

// A claim owes the full payment. An overpaid order that was still delivered owes only the excess. What the customer already
// collected of an earlier refund is no longer owed.
function owedMsat({ liability, job, paidMsat, amountMsat, returnedMsat }) {
  const paid = paidMsat ?? amountMsat;
  return (liability === 'overpaid' && job !== null ? paid - amountMsat : paid) - (returnedMsat ?? 0);
}

// The lot stays committed through the quoted height, whether or not a claim on the order is still open.
function reclaimTerms({ eligibleHeight, shortfallHeight, minEligibleHeight }) {
  const observedHeight = eligibleHeight ?? shortfallHeight;
  return observedHeight == null ? null : { observedHeight, earliestHeight: Math.max(observedHeight, minEligibleHeight ?? 0) };
}

function readSupersededOperations(db, orderId) {
  return db.prepare(`
    SELECT operation, operation_id AS operationId, account_height AS accountHeight, block_id AS blockId,
      payload_sha256 AS payloadSha256, evidence
    FROM superseded_operations WHERE order_id = ? ORDER BY account_height
  `).all(orderId).map(({ evidence, ...row }) => ({ ...row, ...JSON.parse(evidence) }));
}

function readFailedPayouts(db, orderId) {
  return db.prepare(`
    SELECT * FROM failed_payouts WHERE order_id = ? ORDER BY rowid
  `).all(orderId).map((row) => ({
    approvalId: row.approval_id, payoutId: row.payout_id, destination: row.destination, amountMsat: row.amount_msat,
    ...(row.later_payment ? { laterPayment: true } : {}),
  }));
}

function readPartialPayouts(db, orderId) {
  return db.prepare(`
    SELECT approval_id AS approvalId, payout_id AS payoutId, destination, receipt_id AS payoutReceiptId,
      (SELECT decision_id FROM payout_decisions d WHERE d.payout_id = p.payout_id ORDER BY d.rowid DESC LIMIT 1) AS decisionId,
      amount_msat AS amountMsat, collected_msat AS collectedMsat, later_payment AS laterPayment
    FROM partial_payouts p WHERE order_id = ? ORDER BY rowid
  `).all(orderId).map(({ laterPayment, decisionId, ...row }) => ({
    ...row, ...(decisionId === null ? {} : { decisionId }), ...(laterPayment ? { laterPayment: true } : {}),
  }));
}

function readLaterPayments(db, orderId) {
  return db.prepare(`
    SELECT number, amount_msat AS amountMsat, approval_id AS approvalId, payout_id AS payoutId, destination,
      receipt_id AS payoutReceiptId
    FROM later_payments WHERE order_id = ? ORDER BY number
  `).all(orderId).map((row) => ({ ...row }));
}

function readRefundInvoice(db, payoutId) {
  const row = db.prepare(`
    SELECT payment_request AS paymentRequest, expires_at AS expiresAt, closed_channels AS closedChannels, failed_since AS failedSince
    FROM refund_invoices WHERE payout_id = ?
  `).get(payoutId);
  return row ? { ...row, closedChannels: JSON.parse(row.closedChannels) } : null;
}

/**
 * LND refuses an expired invoice by its own clock, which may run behind this one. It also reports a failure a moment before it
 * lists the channel that caused it. So a failure counts only this long after both.
 */
export const refundFailureMarginMs = 60_000;
/** A failed refund blocks its claim until its invoice has expired. LND's invoices live for one day by default. */
export const longestRefundInvoiceMs = 90_000_000;

// LND reads no invoice that is longer than this.
const longestInvoice = 7_089;

function checkRefundInvoice(invoice, payoutId, amountMsat, createdAt, now) {
  const { paymentRequest, expiresAt, closedChannels } = invoice;
  // The payout is looked up by its payment hash. Another invoice would be paid without anybody noticing.
  requireCondition(invoice.payoutId === payoutId, 'the refund invoice belongs to another payout');
  requireCondition(typeof paymentRequest === 'string' && paymentRequest.length <= longestInvoice && /^ln[a-z0-9]+$/.test(paymentRequest),
    'the text of the refund invoice is required in small letters');
  // What is owed can have changed since the invoice was checked, and LND pays whatever an invoice asks for.
  requireCondition(invoice.amountMsat === amountMsat, 'the refund invoice asks for another amount');
  // An expiry in seconds, as LND gives it, would look long past and open the claim at once.
  requireCondition(Number.isSafeInteger(expiresAt) && expiresAt > createdAt, 'the expiry of the refund invoice is required in milliseconds');
  requireCondition(expiresAt - now <= longestRefundInvoiceMs, 'the refund invoice lives too long');
  requireCondition(Array.isArray(closedChannels) && closedChannels.every((point) => typeof point === 'string'),
    'the channels that were closed before the refund are required');
}

function payoutTable(order) {
  return order.liability === 'delivery-shortfall' ? 'shortfall_compensations' : 'compensations';
}

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function matchesFixtureAccountFrontier(expected, observation) {
  const actual = normalizeFixtureAccountFrontier(observation);
  return actual !== null && actual.frontierId === expected.frontierId &&
    actual.frontierHeight === expected.frontierHeight;
}

function providerCharge(tables, price) {
  return (tables.basePlasma * BigInt(price) + providerPriceScale - 1n) / providerPriceScale;
}

function matchesPublishedPreparation(preparation, observation) {
  if (!preparation) return true;
  const { payloadSha256, accountFrontier } = observation ?? {};
  if (preparation.payloadSha256 === null || preparation.payloadSha256 !== payloadSha256) return false;
  return !preparation.accountFrontier || (preparation.publicationState === 'authorized' &&
    matchesFixtureAccountFrontier(preparation.accountFrontier, accountFrontier));
}

function fixtureId(value, label) {
  if (!isFixtureId(value)) {
    throw new TypeError(`${label} must be a synthetic fixture ID`);
  }
  return value;
}

function integer(value, label, minimum = 1) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new TypeError(`${label} must be a safe integer >= ${minimum}`);
  }
  return value;
}

function validatePolicy(policy) {
  const observationReaders = normalizeFixtureObserverIds(policy.observationReaders);
  requireCondition(policy.observationReaders == null || observationReaders !== null,
    'Observation policy requires two distinct fixture observer IDs');
  const result = {
    inventoryUnits: integer(policy.inventoryUnits, 'inventoryUnits'),
    allocationUnits: integer(policy.allocationUnits, 'allocationUnits'),
    priceMsat: integer(policy.priceMsat, 'priceMsat'),
    quoteLifetimeMs: integer(policy.quoteLifetimeMs, 'quoteLifetimeMs'),
    minDeliveryMs: policy.minDeliveryMs == null ? 0 : integer(policy.minDeliveryMs, 'minDeliveryMs', 0),
    minRefundMsat: policy.minRefundMsat == null ? 0 : integer(policy.minRefundMsat, 'minRefundMsat', 0),
    maxUnpaidQuotes: integer(policy.maxUnpaidQuotes, 'maxUnpaidQuotes'),
    maxReservedUnits: integer(policy.maxReservedUnits, 'maxReservedUnits'),
    maxFusionPrice: policy.maxFusionPrice == null ? null : integer(policy.maxFusionPrice, 'maxFusionPrice', 1_000),
    serializeProviderAccount: policy.serializeProviderAccount === undefined ? false : policy.serializeProviderAccount,
    requireFuseFrontier: policy.requireFuseFrontier === undefined ? false : policy.requireFuseFrontier,
    requireCancelFrontier: policy.requireCancelFrontier === undefined ? false : policy.requireCancelFrontier,
    requireReturnReceive: policy.requireReturnReceive === undefined ? false : policy.requireReturnReceive,
    requireProviderPlasma: policy.requireProviderPlasma === undefined ? false : policy.requireProviderPlasma,
    compensateDeliveryShortfall: policy.compensateDeliveryShortfall === undefined ? false : policy.compensateDeliveryShortfall,
    requireTaskPlasma: policy.requireTaskPlasma === undefined ? false : policy.requireTaskPlasma,
    observationReaders,
  };
  requireCondition(typeof result.serializeProviderAccount === 'boolean', 'Invalid provider account policy');
  requireCondition(typeof result.requireTaskPlasma === 'boolean', 'Invalid task Plasma policy');
  requireCondition(typeof result.requireProviderPlasma === 'boolean' &&
    (!result.requireProviderPlasma || (result.serializeProviderAccount && result.requireFuseFrontier &&
      result.requireCancelFrontier && result.requireReturnReceive)),
  'Provider Plasma accounting requires guarded Fuse, CancelFuse and receive');
  requireCondition(typeof result.requireFuseFrontier === 'boolean' && typeof result.requireCancelFrontier === 'boolean' &&
    typeof result.requireReturnReceive === 'boolean',
    'Invalid account frontier policy');
  requireCondition(result.serializeProviderAccount ||
    (!result.requireFuseFrontier && !result.requireCancelFrontier && !result.requireReturnReceive),
    'Frontier checks and receive authority require provider account serialization');
  requireCondition(typeof result.compensateDeliveryShortfall === 'boolean' &&
    (!result.compensateDeliveryShortfall || (result.requireFuseFrontier && result.requireCancelFrontier &&
      result.requireReturnReceive)), 'Shortfall compensation requires guarded Fuse, CancelFuse and receive');
  requireCondition(result.minDeliveryMs <= deliveryWindowMs, 'minDeliveryMs must fit the delivery window');
  requireCondition(result.minRefundMsat <= result.priceMsat, 'minRefundMsat must not exceed the price');
  requireCondition(
    result.allocationUnits <= result.maxReservedUnits &&
    result.maxReservedUnits <= result.inventoryUnits,
    'allocation and reservation limits must fit the inventory',
  );
  return result;
}

function checkJournalFile(path, creating) {
  const info = lstatSync(path);
  requireCondition(info.isFile() && info.nlink === 1, 'a regular, independent database file is required');
  requireCondition(creating ? info.size === 0 : info.size > 0,
    creating ? 'creation requires an owned empty file' : 'reopening requires an existing journal');
}

// Since v13 an odd version marks a journal with provider Plasma accounting.
function accountsProviderPlasma(version) {
  return version >= 13 && version % 2 === 1;
}

function supportedVersion(version) {
  return Number.isInteger(version) && version >= 1 && version <= providerPlasmaSchemaVersion;
}

function openDatabase(path, creating) {
  checkJournalFile(path, creating);
  const db = new DatabaseSync(path);
  try {
    // Another replica may be committing right now, so wait for it from the first read on.
    db.exec('PRAGMA busy_timeout = 5000;');
    const version = db.prepare('PRAGMA user_version').get().user_version;
    requireCondition(creating ? version === 0 : supportedVersion(version),
      'unexpected database schema version');
    // The text of a refund invoice must not stay in the file once it was removed.
    db.exec('PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY; PRAGMA secure_delete = ON;');
    const mode = db.prepare('PRAGMA journal_mode = TRUNCATE').get().journal_mode;
    requireCondition(mode === 'truncate', 'the rollback journal could not be configured');
    db.exec('PRAGMA synchronous = FULL;');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function readPolicy(db) {
  const row = db.prepare('SELECT terms FROM policy WHERE singleton = 1').get();
  requireCondition(row, 'missing fixture policy');
  const policy = validatePolicy(JSON.parse(row.terms));
  const { user_version: version } = db.prepare('PRAGMA user_version').get();
  requireCondition(policy.requireProviderPlasma === accountsProviderPlasma(version),
    'Provider Plasma policy and journal version differ');
  return policy;
}

function readSnapshot(db, inventoryUnits, hasShortfalls = true) {
  const shortfallCount = hasShortfalls ? ' + (SELECT count(*) FROM delivery_shortfalls)' : '';
  const rows = db.prepare(`
    SELECT
      (SELECT count(*) FROM orders WHERE inventory = 'reserved') AS unpaidQuotes,
      COALESCE((SELECT sum(allocation_units) FROM orders WHERE inventory = 'reserved'), 0) AS reservedUnits,
      COALESCE((SELECT sum(allocation_units) FROM orders WHERE inventory = 'committed'), 0) AS committedUnits,
      (SELECT count(*) FROM settlements) AS settlements,
      (SELECT count(*) FROM jobs) AS jobs,
      (SELECT count(*) FROM liabilities)${shortfallCount} AS liabilities,
      (SELECT count(*) FROM returns) AS returns
  `).get();
  return {
    ...rows,
    availableUnits: inventoryUnits - rows.reservedUnits - rows.committedUnits,
  };
}

// The current anchor, or null while none can be read.
function readAnchor(readFixtureAnchor) {
  try {
    return normalizeFixtureAnchor(readFixtureAnchor());
  } catch {
    return null;
  }
}

function upgradeJournal(db, readFixtureAnchor) {
  const readVersion = db.prepare('PRAGMA user_version');
  const found = readVersion.get().user_version;
  if (found >= schemaVersion) return;
  const anchor = found < 26 && readFixtureAnchor ? readAnchor(readFixtureAnchor) : undefined;
  requireCondition(anchor !== null, 'an older journal needs the current height to upgrade');
  db.exec('BEGIN IMMEDIATE');
  const version = readVersion.get().user_version;
  requireCondition(supportedVersion(version), 'unexpected database schema version');
  if (version === 1) db.exec(cancellationSchema);
  if (version < 3) db.exec(compensationSchema('compensations', 'liabilities'));
  if (version < 4) db.exec(`ALTER TABLE orders ADD COLUMN ${minimumHeightColumn};`);
  if (version < 5) db.exec(preparationSchema(fusePublication));
  if (version < 6) db.exec(frontierSchema(fusePublication));
  if (version < 7) db.exec(`${preparationSchema(cancelPublication)} ${frontierSchema(cancelPublication)}`);
  if (version < 8) {
    db.exec(`${returnReceiveSchema} ${preparationSchema(receivePublication)} ${frontierSchema(receivePublication)}`);
  }
  if (version < 9) db.exec(shortfallSchema);
  if (version < 10) db.exec(observationSchema);
  if (version < 11) db.exec(taskPriceSchema);
  if (version < 12) db.exec(buyerReceiveSchema);
  if (version < 14) {
    db.exec(`
      ALTER TABLE orders ADD COLUMN ${taskDeadlineColumn};
      ALTER TABLE settlements ADD COLUMN ${paidAmountColumn};
      ALTER TABLE settlements ADD COLUMN ${observedAtColumn};
    `);
  }
  if (version < 16) db.exec(supersededSchema);
  if (version < 18) db.exec(settlementApprovalSchema);
  if (version < 20) {
    // A CHECK cannot be changed in place, so the claims and their payouts move to new tables.
    db.exec(`
      ALTER TABLE compensations RENAME TO old_compensations;
      ALTER TABLE liabilities RENAME TO old_liabilities;
      ${liabilitySchema}
      ${compensationSchema('compensations', 'liabilities')}
      INSERT INTO liabilities SELECT * FROM old_liabilities;
      INSERT INTO compensations SELECT * FROM old_compensations;
      DROP TABLE old_compensations;
      DROP TABLE old_liabilities;
      ${canceledInvoiceSchema}
    `);
  }
  if (version < 22) db.exec(failedPayoutSchema);
  else if (version < 28) db.exec(`ALTER TABLE failed_payouts ADD COLUMN ${laterPaymentColumn};`);
  if (version < 28) db.exec(`${partialPayoutSchema} ${laterPaymentSchema}`);
  if (version < 30) db.exec(refundInvoiceSchema);
  if (version < 32) db.exec(finalFuseSchema);
  if (version < 24) {
    // Older versions than these create the tables above, with the column.
    const existing = publications.filter((_, index) => version >= 6 + index).map(({ frontier }) => frontier);
    db.exec(existing.map((frontier) => `ALTER TABLE ${frontier} ADD COLUMN ${plannedPriceColumn};`).join(' '));
  }
  if (version < 26 && anchor) {
    // These versions freed a lot at the first sight of its return. It is committed again until that return is final.
    db.prepare(`
      UPDATE orders SET inventory = 'committed' WHERE inventory = 'recovered' AND id IN
        (SELECT r.order_id FROM returns r JOIN cancellations c ON c.order_id = r.order_id WHERE r.receive_height > ?)
    `).run(anchor.height - finalDepth);
  }
  db.exec(`PRAGMA user_version = ${accountsProviderPlasma(version) ? providerPlasmaSchemaVersion : schemaVersion}; COMMIT;`);
}

// The caller supplies observations from fixtures. This API has no transport or
// payment-verification layer. A transaction result is returned only after commit.
class Journal {
  #db;
  #version;
  #policy;
  #clock;
  #readFixtureAnchor;
  #taskPriceReaders;
  #readFixtureAccountFrontier;
  #readFixtureProviderPlasma;

  constructor(db, policy, {
    clock, readFixtureAnchor, readFixtureTaskPrice, taskPriceReaders, readFixtureAccountFrontier, readFixtureProviderPlasma,
  }) {
    requireCondition(typeof clock === 'function', 'an explicit fixture clock is required');
    requireCondition(readFixtureAnchor === undefined || typeof readFixtureAnchor === 'function', 'Invalid fixture anchor reader');
    requireCondition(readFixtureTaskPrice === undefined || typeof readFixtureTaskPrice === 'function', 'Invalid task Plasma reader');
    requireCondition([readFixtureAccountFrontier, readFixtureProviderPlasma]
      .every((reader) => reader === undefined || typeof reader === 'function'), 'Invalid provider Plasma readers');
    const { observationReaders } = policy;
    requireCondition(readFixtureAnchor !== undefined || !(policy.requireFuseFrontier || policy.requireCancelFrontier || observationReaders),
      'A guarded or paired journal needs an anchor reader');
    let pairedReads = [];
    if (taskPriceReaders !== undefined) {
      const ids = normalizeFixtureObserverIds(Array.isArray(taskPriceReaders) && taskPriceReaders.map((reader) => reader?.id));
      requireCondition(observationReaders && ids?.every((id, index) => id === observationReaders[index]),
        'Task Plasma readers must match the stored observation policy');
      pairedReads = taskPriceReaders.map(({ read }) => read);
      requireCondition(pairedReads.every((read) => typeof read === 'function') && pairedReads[0] !== pairedReads[1],
        'Two distinct task Plasma reader callbacks are required');
    }
    this.#db = db;
    this.#version = policy.requireProviderPlasma ? providerPlasmaSchemaVersion : schemaVersion;
    this.#policy = policy;
    this.#clock = clock;
    this.#readFixtureAnchor = readFixtureAnchor;
    this.#taskPriceReaders = observationReaders ? pairedReads : [readFixtureTaskPrice];
    this.#readFixtureAccountFrontier = readFixtureAccountFrontier;
    this.#readFixtureProviderPlasma = readFixtureProviderPlasma;
  }

  close() {
    const db = this.#db;
    this.#db = undefined;
    db?.close();
  }

  #write(change) {
    const db = this.#db;
    db.exec('BEGIN IMMEDIATE');
    let result;
    try {
      // A newer version may have upgraded the file. This process does not know the new rules, so it stops writing.
      requireCondition(db.prepare('PRAGMA user_version').get().user_version === this.#version,
        'another process upgraded the journal: reopen it with that version');
      result = change();
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch (rollbackError) {
        this.close();
        throw new Error('rollback outcome unknown: reopen the original journal', { cause: rollbackError });
      }
      throw error;
    }
    try {
      db.exec('COMMIT');
    } catch (error) {
      this.close();
      throw new Error('commit outcome unknown: reopen and reconcile the original identity', { cause: error });
    }
    return result;
  }

  readOrder(orderId) {
    const row = this.#db.prepare(orderView).get(fixtureId(orderId, 'orderId'));
    return row ? orderRecord(row) : null;
  }

  #order(orderId) {
    const order = this.readOrder(orderId);
    requireCondition(order !== null, 'unknown order');
    return order;
  }

  price() {
    const { allocationUnits, priceMsat, quoteLifetimeMs } = this.#policy;
    return { allocationUnits, priceMsat, quoteLifetimeMs };
  }

  snapshot() {
    // Expired reservations count until a successful sweep or expireQuote().
    return readSnapshot(this.#db, this.#policy.inventoryUnits);
  }

  // Hold the account only while an operation's outcome is unknown. A confirmed shortfall or return commits just its lot.
  #providerAccountHeld(exceptCancellationOrderId = null) {
    if (!this.#policy.serializeProviderAccount) return false;
    return Boolean(this.#db.prepare(`
      SELECT 1 FROM jobs j JOIN orders o ON o.id = j.order_id
        LEFT JOIN delivery_shortfalls d ON d.order_id = o.id
        WHERE j.status = 'unresolved' AND o.inventory = 'committed' AND d.order_id IS NULL
      UNION ALL
      SELECT 1 FROM cancellations c JOIN orders o ON o.id = c.order_id LEFT JOIN returns r ON r.order_id = o.id
        WHERE o.inventory = 'committed' AND r.order_id IS NULL AND o.id IS NOT ?
      LIMIT 1
    `).get(exceptCancellationOrderId));
  }

  #anchorHeight() {
    return readAnchor(this.#readFixtureAnchor)?.height ?? null;
  }

  // An account frontier below a recorded block is out of date, or a rollback removed that block. A new operation would
  // take its account height, although the recorded block may still be sent again.
  #currentFrontier(observation) {
    const frontier = normalizeFixtureAccountFrontier(observation);
    const { height } = this.#db.prepare(`
      SELECT max(height) AS height FROM (
        SELECT account_height AS height FROM superseded_operations
        UNION ALL
        SELECT frontier_height + 1 FROM fuse_frontiers WHERE order_id IN
          (SELECT order_id FROM jobs WHERE status = 'delivered' UNION ALL SELECT order_id FROM delivery_shortfalls)
        UNION ALL
        SELECT frontier_height + 1 FROM cancel_frontiers WHERE order_id IN (SELECT order_id FROM returns)
        UNION ALL
        SELECT frontier_height + 1 FROM receive_frontiers WHERE order_id IN (SELECT order_id FROM returns)
      )
    `).get();
    return frontier !== null && frontier.frontierHeight >= (height ?? 0) ? frontier : null;
  }

  #readProviderBudget(expectedFrontier) {
    try {
      const anchor = normalizeFixtureAnchor(this.#readFixtureAnchor?.());
      const frontier = normalizeFixtureAccountFrontier(this.#readFixtureAccountFrontier?.(fixtureFuseProfile));
      if (!anchor || anchor.height < 1 || !frontier ||
          (expectedFrontier && !matchesFixtureAccountFrontier(frontier, expectedFrontier))) return null;
      const observation = this.#readFixtureProviderPlasma?.(Object.freeze({ ...anchor, ...frontier }));
      if (!matchesFixtureAnchor(observation, anchor) || !matchesFixtureAccountFrontier(frontier, observation) ||
          observation.momentumVersion !== 2) return null;
      const { availablePlasma, nextFusionPrice: price } = observation;
      if (!Number.isSafeInteger(availablePlasma) || availablePlasma < 0 ||
          !Number.isSafeInteger(price) || price < Number(providerPriceScale) ||
          !matchesFixtureAnchor(this.#readFixtureAnchor(), anchor) ||
          !matchesFixtureAccountFrontier(frontier, this.#readFixtureAccountFrontier(fixtureFuseProfile))) return null;
      return { anchor, frontier, price, available: BigInt(availablePlasma) };
    } catch {
      return null;
    }
  }

  // Lots that still need Plasma for a CancelFuse and a receive.
  #eligibleRecoveries(height) {
    return this.#db.prepare(`
      SELECT count(*) AS total FROM orders o JOIN jobs j ON j.order_id = o.id
      LEFT JOIN delivery_shortfalls d ON d.order_id = o.id LEFT JOIN returns r ON r.order_id = o.id
      WHERE o.inventory = 'committed' AND r.order_id IS NULL AND
        max(COALESCE(j.eligible_height, d.eligible_height), COALESCE(o.min_eligible_height, 0)) <= ?
    `).get(height).total;
  }

  #checkProviderQuoteBudget(reservedQuotes) {
    const budget = this.#readProviderBudget();
    // No operation can start on an outdated frontier, so do not sell one.
    requireCondition(budget !== null && this.#currentFrontier(budget.frontier) !== null, 'provider account view unavailable or out of date');
    requireCondition(this.#fusionPriceAllowed(budget.price), 'fusion price ceiling exceeded');
    const ready = this.#db.prepare("SELECT count(*) AS total FROM jobs WHERE status = 'ready'").get().total;
    const eligible = this.#eligibleRecoveries(budget.anchor.height);
    const fuse = providerCharge(fusePublication, budget.price);
    const recovery = providerCharge(cancelPublication, budget.price) + providerCharge(receivePublication, budget.price);
    const needed = BigInt(reservedQuotes + ready + 1) * fuse + BigInt(Math.max(eligible, 1)) * recovery;
    requireCondition(budget.available >= needed, 'provider Plasma budget exhausted');
  }

  #fusionPriceAllowed(price) {
    const { maxFusionPrice } = this.#policy;
    return maxFusionPrice === null || (price !== undefined && price <= maxFusionPrice);
  }

  // A block commits to the Plasma charge of one price, and that price has to cover the current one.
  #providerOperationPlasma(tables, observedFrontier, price, { sourceObservation, protectEligibleReturns = false } = {}) {
    const budget = this.#readProviderBudget(observedFrontier);
    if (!budget || price < budget.price || (protectEligibleReturns && !this.#fusionPriceAllowed(price)) ||
        (sourceObservation !== undefined && !matchesFixtureAnchor(sourceObservation, budget.anchor))) return null;
    const charge = providerCharge(tables, price);
    let needed = charge;
    if (protectEligibleReturns) {
      const recovery = providerCharge(cancelPublication, budget.price) + providerCharge(receivePublication, budget.price);
      needed += BigInt(this.#eligibleRecoveries(budget.anchor.height)) * recovery;
    }
    if (tables === cancelPublication) needed += providerCharge(receivePublication, budget.price);
    return budget.available >= needed ? { price, amount: Number(charge) } : null;
  }

  // A provider journal has to know the price that the caller built the block for. A guess could differ from the block.
  #plannedPrice(plasmaPrice) {
    requireCondition(plasmaPrice !== undefined, 'a provider journal needs the plasmaPrice that the block was built for');
    return integer(plasmaPrice, 'plasmaPrice', Number(providerPriceScale));
  }

  #readTaskPrice(taskId, beneficiary) {
    const [readFirst, readSecond] = this.#taskPriceReaders;
    if (!readFirst) return null;
    try {
      const anchor = normalizeFixtureAnchor(this.#readFixtureAnchor?.());
      if (!anchor) return null;
      const request = Object.freeze({ taskId, beneficiary });
      const price = normalizeFixtureTaskPrice(readFirst(request));
      if (price?.taskId !== taskId || price.beneficiary !== beneficiary || !matchesFixtureAnchor(price, anchor)) return null;
      if (readSecond) {
        const second = normalizeFixtureTaskPrice(readSecond(request));
        if (JSON.stringify(second) !== JSON.stringify(price)) return null;
      }
      if (!matchesFixtureAnchor(this.#readFixtureAnchor(), anchor)) return null;
      const observerIds = this.#policy.observationReaders;
      return observerIds ? { ...price, observerIds } : price;
    } catch {
      return null;
    }
  }

  quote({ orderId, beneficiary, paymentId, minEligibleHeight, taskId, buyerReceiveTask, taskDeadlineAt }) {
    fixtureId(orderId, 'orderId');
    fixtureId(beneficiary, 'beneficiary');
    fixtureId(paymentId, 'paymentId');
    if (minEligibleHeight != null) integer(minEligibleHeight, 'minEligibleHeight');
    if (taskId !== undefined) fixtureId(taskId, 'taskId');
    if (taskDeadlineAt !== undefined) integer(taskDeadlineAt, 'taskDeadlineAt');
    let receiveTask;
    if (buyerReceiveTask !== undefined) {
      const incomingId = fixtureId(buyerReceiveTask?.incomingId, 'incomingId');
      const startHeight = integer(buyerReceiveTask.startHeight, 'startHeight');
      const deadlineHeight = integer(buyerReceiveTask.deadlineHeight, 'deadlineHeight', startHeight + 1);
      requireCondition(taskId === undefined || taskId === incomingId, 'task price and buyer receive must identify the same send');
      receiveTask = { incomingId, startHeight, deadlineHeight };
    }
    return this.#write(() => {
      const existing = this.readOrder(orderId);
      if (existing) {
        requireCondition(existing.beneficiary === beneficiary && existing.paymentId === paymentId &&
          (minEligibleHeight === undefined || minEligibleHeight === (existing.minEligibleHeight ?? null)) &&
          (taskId === undefined || taskId === existing.taskPrice?.taskId) &&
          (taskDeadlineAt === undefined || taskDeadlineAt === existing.taskDeadlineAt) &&
          (receiveTask === undefined || JSON.stringify(receiveTask) === JSON.stringify(existing.buyerReceiveTask)),
          'quote conflicts with the original order');
        if (existing.inventory === 'reserved' && existing.expiresAt <= integer(this.#clock(), 'clock', 0)) {
          this.#setInventory(orderId, 'released');
          return this.#order(orderId);
        }
        return existing;
      }
      requireCondition(!this.#policy.requireTaskPlasma || taskId !== undefined, 'a task is required for this allocation');
      requireCondition(!this.#providerAccountHeld(), 'provider account held');
      const now = integer(this.#clock(), 'clock', 0);
      const lastPaymentAt = taskDeadlineAt === undefined ? Infinity : taskDeadlineAt - this.#policy.minDeliveryMs;
      requireCondition(lastPaymentAt > now, 'task deadline leaves no time for delivery');
      if (minEligibleHeight != null && this.#readFixtureAnchor) {
        const height = this.#anchorHeight();
        requireCondition(height !== null && minEligibleHeight <= height + fusionLifetime,
          'quoted cancellation height is out of reach or cannot be checked');
      }
      this.#db.prepare("UPDATE orders SET inventory = 'released' WHERE inventory = 'reserved' AND expires_at <= ?").run(now);
      const taskIdentity = taskId ?? receiveTask?.incomingId;
      if (taskIdentity !== undefined) {
        const bound = this.#db.prepare(`
          SELECT 1 FROM task_plasma_quotes tp JOIN orders o ON o.id = tp.order_id
          WHERE tp.task_id = ? AND o.beneficiary = ? AND o.inventory IN ('reserved', 'committed', 'recovered')
          UNION ALL
          SELECT 1 FROM buyer_receive_tasks bt JOIN orders o ON o.id = bt.order_id
          WHERE bt.incoming_id = ? AND o.beneficiary = ? AND o.inventory IN ('reserved', 'committed', 'recovered')
          LIMIT 1
        `).get(taskIdentity, beneficiary, taskIdentity, beneficiary);
        requireCondition(!bound, 'task already has an order');
      }
      let taskPrice = null;
      if (taskId !== undefined) {
        taskPrice = this.#readTaskPrice(taskId, beneficiary);
        requireCondition(taskPrice !== null, 'task price observation unavailable');
        requireCondition(taskPrice.availablePlasma < taskPrice.requiredFusedPlasma, 'task already has sufficient fused plasma');
        requireCondition(taskPriceFitsLot(taskPrice, this.#policy.allocationUnits), 'allocation does not cover the quoted task');
      }
      if (taskPrice || !this.#policy.requireProviderPlasma) {
        requireCondition(this.#fusionPriceAllowed(taskPrice?.nextFusionPrice), 'fusion price exceeds ceiling or is unavailable');
      }
      const inventory = this.snapshot();
      const { allocationUnits, priceMsat, maxUnpaidQuotes, maxReservedUnits, quoteLifetimeMs } = this.#policy;
      requireCondition(inventory.availableUnits >= allocationUnits &&
        inventory.unpaidQuotes < maxUnpaidQuotes &&
        maxReservedUnits - inventory.reservedUnits >= allocationUnits, 'inventory admission refused');
      if (this.#policy.requireProviderPlasma) this.#checkProviderQuoteBudget(inventory.unpaidQuotes);
      const expires = integer(Math.min(now + quoteLifetimeMs, lastPaymentAt), 'expiresAt');
      this.#db.prepare(`
        INSERT INTO orders (id, beneficiary, payment_id, amount_msat, allocation_units,
          created_at, expires_at, inventory, min_eligible_height, task_deadline_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?)
      `).run(orderId, beneficiary, paymentId, priceMsat, allocationUnits, now, expires, minEligibleHeight ?? null, taskDeadlineAt ?? null);
      if (taskPrice) this.#db.prepare('INSERT INTO task_plasma_quotes VALUES (?, ?, ?)').run(orderId, taskId, JSON.stringify(taskPrice));
      if (receiveTask) this.#db.prepare('INSERT INTO buyer_receive_tasks (order_id, incoming_id, start_height, deadline_height) VALUES (?, ?, ?, ?)')
        .run(orderId, receiveTask.incomingId, receiveTask.startHeight, receiveTask.deadlineHeight);
      return this.#order(orderId);
    });
  }

  checkTaskPlasma(orderId) {
    return this.#write(() => {
      const order = this.readOrder(orderId);
      if (!order) return { orderId, status: 'unknown-order' };
      const original = order.taskPrice;
      if (!original) return { orderId, status: 'unbound-task' };
      if (order.job !== 'delivered' || order.inventory !== 'committed' || this.readCancellation(orderId) !== null) {
        return { orderId, status: 'stock-unavailable' };
      }
      const price = this.#readTaskPrice(original.taskId, order.beneficiary);
      if (!price || price.basePlasma !== original.basePlasma || price.height < original.height ||
          (price.height === original.height && price.anchorId !== original.anchorId)) {
        return { orderId, status: 'unobserved' };
      }
      if (this.#policy.observationReaders) {
        const delivery = this.#db.prepare("SELECT receipt FROM observation_agreements WHERE order_id = ? AND step = 'fuse-observed'")
          .get(orderId);
        const anchor = delivery && normalizeFixtureAnchor(JSON.parse(delivery.receipt));
        if (!anchor || price.height < anchor.height || (price.height === anchor.height && !matchesFixtureAnchor(price, anchor))) {
          return { orderId, status: 'unobserved' };
        }
      }
      return { orderId, status: price.availablePlasma >= price.requiredFusedPlasma ? 'covered' : 'plasma-shortfall', price };
    });
  }

  readBuyerReceive(orderId) {
    return readBuyerReceiveReceipt(this.#db, fixtureId(orderId, 'orderId'));
  }

  observeBuyerReceive(orderId, observation) {
    fixtureId(orderId, 'orderId');
    if (observation == null) return this.readBuyerReceive(orderId);
    return this.#write(() => {
      const order = this.readOrder(orderId);
      const task = order?.buyerReceiveTask;
      if (!task || order.job !== 'delivered') return null;
      const { facts, agreement } = this.#verifiedFacts(observation, 'BuyerReceive', task.incomingId, projectFixtureBuyerReceive);
      if (!facts || facts.beneficiary !== order.beneficiary || facts.incomingHeight > task.startHeight ||
          facts.receiveHeight <= task.startHeight || facts.receiveId === order.fuseId ||
          facts.height - facts.receiveHeight < finalDepth) return null;
      const stored = this.readBuyerReceive(orderId);
      if (stored) {
        const keys = ['receiveId', 'receiveHeight', 'receiveMomentumId', 'incomingHeight', 'fusedPlasma', 'workDifficulty'];
        return keys.every((key) => stored[key] === facts[key]) ? stored : null;
      }
      if (this.#db.prepare('SELECT 1 FROM buyer_receive_tasks WHERE receive_id = ?').get(facts.receiveId)) return null;
      const { height, anchorId, ...credit } = facts;
      const receipt = {
        orderId, fuseId: order.fuseId, ...credit, observedHeight: height, observedAnchorId: anchorId,
        status: facts.receiveHeight <= task.deadlineHeight ? 'confirmed-on-time' : 'confirmed-late',
        ...(agreement ? { observerIds: agreement.observerIds } : {}),
      };
      this.#db.prepare('UPDATE buyer_receive_tasks SET receive_id = ?, receipt = ? WHERE order_id = ?')
        .run(facts.receiveId, JSON.stringify(receipt), orderId);
      return receipt;
    });
  }

  expireQuote(orderId) {
    return this.#write(() => {
      const order = this.#order(orderId);
      if (order.inventory === 'reserved') {
        requireCondition(integer(this.#clock(), 'clock', 0) >= order.expiresAt, 'quote still open');
        this.#setInventory(orderId, 'released');
      }
      return this.#order(orderId);
    });
  }

  /** Record that an unpaid invoice was canceled for good. Until then it can still be paid, even after the quote expired. */
  recordCanceledInvoice(orderId) {
    return this.#write(() => {
      const order = this.#order(orderId);
      requireCondition(order.settledAt === null, 'a settled invoice cannot be canceled');
      this.#db.prepare('INSERT OR IGNORE INTO canceled_invoices VALUES (?)').run(orderId);
      if (order.inventory === 'reserved') this.#setInventory(orderId, 'released');
      return this.#order(orderId);
    });
  }

  /** List an invoice again whose cancellation was recorded by mistake. A canceled invoice never opens again. */
  recordOpenInvoice(orderId) {
    const order = this.#order(orderId);
    const canceled = this.#db.prepare('SELECT 1 FROM canceled_invoices WHERE order_id = ?').get(orderId);
    if (canceled) this.#write(() => this.#db.prepare('DELETE FROM canceled_invoices WHERE order_id = ?').run(orderId));
    return order;
  }

  /**
   * Record one settled invoice as a job or a claim. A settlement time that conflicts with the order or the journal
   * clock needs an operator's timeApprovalId. Such a payment is refunded and never delivered. A partial observation
   * reports what an unsuccessful payment left behind. Below the price it is refunded as well.
   */
  acceptSettlement(observation, { lndSecondPrecision = false, timeApprovalId } = {}) {
    const { paymentId, network, receiver, amountMsat, settledAt, orderHint, partial = false } = observation;
    requireCondition(network === fixtureProfile.network && receiver === fixtureProfile.receiver,
      'settlement outside the fixture domain');
    fixtureId(paymentId, 'paymentId');
    integer(amountMsat, 'amountMsat');
    integer(settledAt, 'settledAt', 0);
    if (orderHint !== undefined) fixtureId(orderHint, 'orderHint');
    if (timeApprovalId !== undefined) fixtureId(timeApprovalId, 'timeApprovalId');
    return this.#write(() => {
      // Only the immutable invoice identity selects the order. The hint is advisory.
      const row = this.#db.prepare('SELECT id FROM orders WHERE payment_id = ?').get(paymentId);
      requireCondition(row, 'unknown payment');
      const order = this.#order(row.id);
      requireCondition(partial === true || amountMsat >= order.amountMsat, 'settlement amount below the order amount');
      if (order.settledAt !== null) {
        requireCondition(settledAt === order.settledAt && amountMsat === (order.paidMsat ?? order.amountMsat),
          'settlement conflicts with the original record');
        return order;
      }
      const now = integer(this.#clock(), 'clock', 0);
      const allowedSkew = lndSecondPrecision === true ? lndForwardSkewMs : 0;
      const conflict = order.createdAt > settledAt || settledAt - now > allowedSkew;
      if (conflict && timeApprovalId === undefined) throw new SettlementTimeError('invalid settlement time');
      requireCondition(order.inventory === 'reserved' || order.inventory === 'released',
        'settlement is inconsistent with the order inventory');
      integer(now + deliveryWindowMs, 'deliveryDeadlineAt');
      this.#db.prepare('INSERT INTO settlements VALUES (?, ?, ?, ?, ?)')
        .run(paymentId, order.orderId, settledAt, amountMsat, now);
      if (conflict) {
        requireCondition(!this.#decisionIdentityUsed(timeApprovalId), 'approval identity already in use');
        this.#db.prepare('INSERT INTO settlement_approvals VALUES (?, ?)').run(order.orderId, timeApprovalId);
      }
      const late = conflict || order.inventory === 'released' || now >= order.expiresAt;
      // BOLT 4 lets a payer send up to twice the invoice amount. Deliver that, and owe the excess once delivered.
      const excessMsat = amountMsat - order.amountMsat;
      const reason = excessMsat < 0 ? 'underpaid' :
        excessMsat > order.amountMsat || (late && excessMsat > 0) ? 'overpaid' : late ? 'quote-expired' : null;
      if (reason === null) {
        this.#setInventory(order.orderId, 'committed');
        this.#db.prepare("INSERT INTO jobs (order_id, status) VALUES (?, 'ready')").run(order.orderId);
      } else {
        this.#setInventory(order.orderId, 'released');
        this.#db.prepare('INSERT INTO liabilities VALUES (?, ?)').run(order.orderId, reason);
      }
      return this.#order(order.orderId);
    });
  }

  #deliveryDeadlineReached(order) {
    return order.deliveryDeadlineAt !== undefined && integer(this.#clock(), 'clock', 0) >= order.deliveryDeadlineAt;
  }

  // Only a provider Plasma journal records signing authority, so only it can prove that none was granted.
  // Other policies leave providerPlasma undefined and keep the hold.
  #neverAuthorized(tables, orderId) {
    const { payload, providerPlasma } = this.#readPreparation(tables, orderId) ?? {};
    return payload === null && providerPlasma === null;
  }

  // A block can only be replaced under a new identity, by a caller that names the old one, and while no signature exists.
  #mayReplace(tables, orderId, current, replaces, next) {
    return replaces !== undefined && replaces === current && next !== current && this.#neverAuthorized(tables, orderId);
  }

  /** Record the customer's claim at a missed deadline. Release the lot only if no Fuse can have been signed. */
  recordDeliveryTimeout(orderId) {
    return this.#write(() => {
      const order = this.#order(orderId);
      if (order.liability === 'delivery-timeout') return order;
      requireCondition(['ready', 'unresolved'].includes(order.job) && order.liability === null,
        'delivery timeout requires a paid order without a verified delivery or an existing claim');
      requireCondition(this.#deliveryDeadlineReached(order), 'delivery deadline has not been established or reached');
      if (order.job === 'ready' || this.#neverAuthorized(fusePublication, orderId)) {
        this.#deleteIntent(fusePublication, orderId);
        this.#setInventory(orderId, 'released');
      }
      this.#db.prepare("INSERT INTO liabilities VALUES (?, 'delivery-timeout')").run(orderId);
      return this.#order(orderId);
    });
  }

  readCompensation(orderId) {
    fixtureId(orderId, 'orderId');
    const row = this.#db.prepare(`
      SELECT approval_id AS approvalId, payout_id AS payoutId, destination, receipt_id AS payoutReceiptId
      FROM compensations WHERE order_id = ?
      UNION ALL
      SELECT approval_id, payout_id, destination, receipt_id
      FROM shortfall_compensations WHERE order_id = ?
    `).get(orderId, orderId);
    return row ? { ...row } : null;
  }

  #decisionIdentityUsed(id) {
    return Boolean(this.#db.prepare(`
      SELECT 1 FROM compensations WHERE approval_id = :id OR payout_id = :id OR receipt_id = :id
      UNION ALL
      SELECT 1 FROM shortfall_compensations WHERE approval_id = :id OR payout_id = :id OR receipt_id = :id
      UNION ALL
      SELECT 1 FROM failed_payouts WHERE approval_id = :id OR payout_id = :id
      UNION ALL
      SELECT 1 FROM partial_payouts WHERE approval_id = :id OR payout_id = :id OR receipt_id = :id
      UNION ALL
      SELECT 1 FROM payout_decisions WHERE decision_id = :id
      UNION ALL
      SELECT 1 FROM later_payments WHERE approval_id = :id OR payout_id = :id OR receipt_id = :id
      UNION ALL
      SELECT 1 FROM settlement_approvals WHERE approval_id = :id
      LIMIT 1
    `).get({ ':id': id }));
  }

  // Until its block is final, a rollback can still turn an overpaid delivery into a claim for the full payment.
  #fuseIsFinal({ orderId, fuseId }, observation) {
    // A Fuse without a recorded account frontier can never be recorded as superseded.
    if (!this.readFusePreparation(orderId)?.accountFrontier) return true;
    // The record stands for a proof that is not given again. What the chain shows now counts more.
    return observation === undefined ? this.readFinalFuse(orderId) !== null : this.#finalBlockHeight(fuseId, observation) !== null;
  }

  // The momentum of a block that is too deep for a rollback, or null if the facts do not show that.
  #finalBlockHeight(blockId, observation) {
    const { facts } = this.#verifiedFacts(observation, 'AccountBlock', blockId, projectFixtureAccountBlock);
    if (!facts || facts.block.rejected || facts.height - facts.block.momentumHeight < finalDepth) return null;
    return facts.block.momentumHeight;
  }

  /** The momentum of a Fuse that was recorded as final, or null. */
  readFinalFuse(orderId) {
    return this.#db.prepare('SELECT momentum_height AS height FROM final_fuses WHERE order_id = ?')
      .get(fixtureId(orderId, 'orderId'))?.height ?? null;
  }

  /**
   * Record that the Fuse of a delivery is final. This takes its account block, 30 momentums deep, and its contract entry at the
   * same anchor, because a rollback can also move the height from which it can be canceled. A height that moved has to be
   * recorded with observeDelivery() first. Returns the momentum of the Fuse, or null while the facts do not prove it.
   */
  recordFinalFuse(orderId, { block, fusion } = {}) {
    return this.#write(() => {
      const order = this.#order(orderId);
      const terms = reclaimTerms(order);
      requireCondition(terms !== null && order.inventory === 'committed', 'no delivery whose Fuse could be final');
      const { fuseId, beneficiary, allocationUnits } = order;
      const { facts } = this.#verifiedFacts(fusion, 'Fuse', fuseId, projectFixtureFusion);
      const eligibleHeight = matchingEligibilityHeight(facts, { ...fixtureFuseProfile, fuseId, beneficiary, allocationUnits });
      const height = this.#finalBlockHeight(fuseId, block);
      if (eligibleHeight === null || height === null || !matchesFixtureAnchor(block, facts) || !matchesPublishedPreparation(this.readFusePreparation(orderId), facts)) return null;
      requireCondition(eligibleHeight === terms.observedHeight, 'the Fuse moved: close any cancellation and observe its delivery again first');
      this.#db.prepare('INSERT OR REPLACE INTO final_fuses VALUES (?, ?)').run(orderId, height);
      return height;
    });
  }

  #forgetFinalFuse(orderId) {
    this.#db.prepare('DELETE FROM final_fuses WHERE order_id = ?').run(orderId);
  }

  /** Money that the invoice of a settled order collected afterwards, one entry per claim. */
  readLaterPayments(orderId) {
    return readLaterPayments(this.#db, fixtureId(orderId, 'orderId'));
  }

  /** What the invoice of a settled order has collected as far as the journal knows. */
  recordedMsat(orderId) {
    const order = this.#order(orderId);
    const returned = readPartialPayouts(this.#db, orderId).filter(({ laterPayment }) => laterPayment);
    return (order.paidMsat ?? order.amountMsat) + this.readLaterPayments(orderId).reduce((sum, claim) => sum + claim.amountMsat, 0) +
      returned.reduce((sum, { collectedMsat }) => sum + collectedMsat, 0);
  }

  /**
   * Record that a settled invoice has collected more by now. The extra money is owed back in full, beside anything else
   * that the order owes. Its refund is approved with the reason `paid-again`. While such a refund has no known outcome its
   * amount is fixed, so further money is returned as waitingMsat. Record it again afterwards.
   */
  recordLaterPayment(orderId, { paymentId, network, receiver, collectedMsat }) {
    requireCondition(network === fixtureProfile.network && receiver === fixtureProfile.receiver, 'settlement outside the fixture domain');
    integer(collectedMsat, 'collectedMsat');
    return this.#write(() => {
      const order = this.#order(orderId);
      requireCondition(order.settledAt !== null && order.paymentId === paymentId, 'a later payment needs the recorded settlement of its invoice');
      const extraMsat = collectedMsat - this.recordedMsat(orderId);
      requireCondition(extraMsat >= 0, 'an invoice cannot have collected less than was recorded');
      const last = this.readLaterPayments(orderId).at(-1);
      const waiting = extraMsat > 0 && last !== undefined && last.payoutId !== null && last.payoutReceiptId === null;
      if (extraMsat > 0 && !waiting) {
        if (last !== undefined && last.payoutReceiptId === null) {
          this.#db.prepare('UPDATE later_payments SET amount_msat = amount_msat + ? WHERE order_id = ? AND number = ?')
            .run(extraMsat, orderId, last.number);
        } else {
          this.#db.prepare('INSERT INTO later_payments (order_id, number, amount_msat) VALUES (?, ?, ?)')
            .run(orderId, (last?.number ?? 0) + 1, extraMsat);
        }
      }
      return { laterPayments: this.readLaterPayments(orderId), waitingMsat: waiting ? extraMsat : 0 };
    });
  }

  /**
   * The claim behind a refund: what is owed, the approved payout if there is one, and how to change it. An order has one
   * claim of its own. Money that arrived after its settlement is a separate one.
   */
  #claim(order, later, payoutId) {
    const { orderId } = order;
    const run = (sql, ...values) => this.#db.prepare(sql).run(...values);
    if (!later) {
      const table = payoutTable(order);
      return {
        owedMsat: owedMsat(order),
        payout: this.readCompensation(orderId),
        approve: (approvalId, destination) => run(
          `INSERT INTO ${table} (order_id, approval_id, payout_id, destination) VALUES (?, ?, ?, ?)`, orderId, approvalId, payoutId, destination),
        reopen: () => run(`DELETE FROM ${table} WHERE order_id = ?`, orderId),
        // owedMsat() takes the recorded parts into account.
        reduce: () => {},
        confirm: (receiptId) => run(`UPDATE ${table} SET receipt_id = ? WHERE order_id = ?`, receiptId, orderId),
      };
    }
    const claims = this.readLaterPayments(orderId);
    const claim = claims.find((entry) => entry.payoutId === payoutId) ?? claims.find((entry) => entry.payoutReceiptId === null);
    if (claim === undefined) return null;
    const { number, amountMsat, ...payout } = claim;
    const change = (columns, ...values) => run(`UPDATE later_payments SET ${columns} WHERE order_id = ? AND number = ?`, ...values, orderId, number);
    return {
      owedMsat: amountMsat,
      payout: payout.payoutId === null ? null : payout,
      approve: (approvalId, destination) => change('approval_id = ?, payout_id = ?, destination = ?', approvalId, payoutId, destination),
      reopen: () => change('approval_id = NULL, payout_id = NULL, destination = NULL'),
      // The claim itself holds what is left, so it goes when nothing is.
      reduce: (collectedMsat) => (collectedMsat === amountMsat
        ? run('DELETE FROM later_payments WHERE order_id = ? AND number = ?', orderId, number)
        : change('amount_msat = amount_msat - ?', collectedMsat)),
      confirm: (receiptId) => change('receipt_id = ?', receiptId),
    };
  }

  #isLaterPayout(orderId, payoutId) {
    return this.readLaterPayments(orderId).some((claim) => claim.payoutId !== null && claim.payoutId === payoutId);
  }

  // A payout that is no longer the approved one of its claim: recorded in part, or as failed.
  #formerPayout(orderId, payoutId) {
    const part = readPartialPayouts(this.#db, orderId).find((payout) => payout.payoutId === payoutId);
    if (part) return { ...part, status: 'partly-paid' };
    const failed = readFailedPayouts(this.#db, orderId).find((payout) => payout.payoutId === payoutId);
    return failed ? { ...failed, status: 'failed' } : null;
  }

  /**
   * What the journal knows about one payout of an order. Its status is `open`, `paid`, `partly-paid` or `failed`. What a former
   * payout paid can still be recorded while no other one was approved for its claim. Then it is replaceable. It is decided once
   * an operator recorded what the customer collected, also if that was nothing. The refundInvoice is null if none was approved
   * with the payout. It has no paymentRequest any more once the Lightning node knew the payment or the payout has an outcome.
   */
  readPayoutStatus(orderId, payoutId) {
    // Another process may record an outcome between two of these reads.
    this.#db.exec('BEGIN');
    try {
      return this.#payoutStatus(orderId, payoutId);
    } finally {
      this.#db.exec('COMMIT');
    }
  }

  #payoutStatus(orderId, payoutId) {
    const order = this.#order(orderId);
    const former = this.#formerPayout(orderId, payoutId);
    const claim = this.#claim(order, former ? former.laterPayment === true : this.#isLaterPayout(orderId, payoutId), payoutId);
    const terms = { paymentId: order.paymentId, refundInvoice: readRefundInvoice(this.#db, payoutId) };
    if (former) {
      const { status, approvalId, destination, collectedMsat = 0, amountMsat } = former;
      return {
        status, replaceable: claim !== null && claim.payout === null, decided: this.#lastDecision(payoutId) !== undefined,
        collectedMsat, amountMsat, approvalId, destination, ...terms,
      };
    }
    if (claim.payout?.payoutId !== payoutId) return null;
    const { payoutReceiptId, approvalId, destination } = claim.payout;
    return {
      status: payoutReceiptId === null ? 'open' : 'paid', replaceable: false, amountMsat: claim.owedMsat, approvalId, destination, ...terms,
    };
  }

  /**
   * Record that the Lightning node knows a refund, and since when it was seen as failed. Without a time the refund is on its way
   * or was paid. A time in the future comes from a clock that was wrong, so the new one replaces it. Returns the time that counts.
   */
  notePayoutSeen(payoutId, failedAt = null) {
    if (failedAt !== null) integer(failedAt, 'failedAt', 0);
    return this.#write(() => {
      this.#db.prepare(`
        UPDATE refund_invoices SET payment_request = NULL,
          failed_since = CASE WHEN ?1 IS NULL THEN NULL ELSE min(COALESCE(failed_since, ?1), ?1) END
        WHERE payout_id = ?2
      `).run(failedAt, payoutId);
      return readRefundInvoice(this.#db, payoutId)?.failedSince ?? null;
    });
  }

  // Nobody can know before that a refund will not be paid, whatever the node or the customer says.
  #requireClosedInvoice(payoutId) {
    const invoice = readRefundInvoice(this.#db, payoutId);
    if (invoice !== null && this.#clock() < invoice.expiresAt + refundFailureMarginMs) {
      throw new RefundPayableError('a refund can still be paid until one minute after its invoice has expired');
    }
  }

  #forgetRefundText(payoutId) {
    this.#db.prepare('UPDATE refund_invoices SET payment_request = NULL WHERE payout_id = ?').run(payoutId);
  }

  // An approval from before v30 has no invoice yet. It can be added, but nobody knows any more which channels were closed
  // before the refund was sent. So every closed channel has to count.
  #keepRefundInvoice(payout, { paymentRequest, expiresAt, closedChannels }, approvedNow) {
    const { payoutId, payoutReceiptId } = payout;
    const known = readRefundInvoice(this.#db, payoutId);
    if (known || payoutReceiptId !== null) {
      requireCondition(payoutReceiptId !== null || (known.expiresAt === expiresAt && [paymentRequest, null].includes(known.paymentRequest)),
        'the refund was approved with another invoice');
      return;
    }
    requireCondition(approvedNow || closedChannels.length === 0, 'an invoice that is added later must name no closed channels');
    this.#db.prepare('INSERT INTO refund_invoices VALUES (?, ?, ?, ?, NULL)')
      .run(payoutId, paymentRequest, expiresAt, JSON.stringify(closedChannels));
  }

  /**
   * Take what a former payout paid from its claim. That is only possible while no other payout was approved, because the
   * amount of an approved one is fixed. A payout that paid nothing counts as failed.
   */
  #creditFormerPayout(order, former, receiptId, collectedMsat) {
    const { orderId } = order;
    const { payoutId, approvalId, destination, amountMsat, laterPayment = false } = former;
    const added = collectedMsat - (former.collectedMsat ?? 0);
    const claims = this.readLaterPayments(orderId);
    if (laterPayment && former.status === 'partly-paid' && added <= 0 && claims.every((claim) => claim.payoutReceiptId !== null)) {
      // Nothing was left of this claim, so a smaller part opens it again.
      if (added < 0) {
        this.#db.prepare('INSERT INTO later_payments (order_id, number, amount_msat) VALUES (?, ?, ?)')
          .run(orderId, (claims.at(-1)?.number ?? 0) + 1, -added);
      }
    } else {
      const claim = this.#claim(order, laterPayment, payoutId);
      if (claim === null || claim.payout !== null || added > claim.owedMsat) {
        throw new PayoutConflictError('a former payout was collected beside another approval or claim');
      }
      claim.reduce(added);
    }
    this.#db.prepare(`DELETE FROM ${former.status === 'failed' ? 'failed_payouts' : 'partial_payouts'} WHERE payout_id = ?`).run(payoutId);
    if (collectedMsat === 0) {
      this.#db.prepare('INSERT INTO failed_payouts VALUES (?, ?, ?, ?, ?, ?)')
        .run(payoutId, orderId, approvalId, destination, amountMsat, Number(laterPayment));
      return;
    }
    this.#db.prepare('INSERT INTO partial_payouts VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(payoutId, orderId, approvalId, destination, receiptId, amountMsat, collectedMsat, Number(laterPayment));
  }

  /**
   * Approve one payout for a claim. The refundInvoice comes from checkLndFixtureRefundInvoice(). It is kept with the approval,
   * so that the refund can be sent and observed after a restart. Without one, neither is possible for a Lightning refund that
   * fails. An approval that is repeated authorizes nothing.
   */
  beginCompensation({
    orderId, paymentId, amountMsat, network, provider, approvalId, destination, payoutId,
    reason, fuseId, shortfallHeight, minEligibleHeight, refundInvoice,
  }, fuseObservation) {
    fixtureId(approvalId, 'approvalId');
    fixtureId(destination, 'destination');
    fixtureId(payoutId, 'payoutId');
    return this.#write(() => {
      const order = this.#order(orderId);
      const { liability } = order;
      const later = reason === 'paid-again';
      const claim = this.#claim(order, later, payoutId);
      const namesClaim = later ? claim !== null :
        liability !== null && (reason === liability || (reason === undefined && liability === 'quote-expired'));
      // A claim can outlive its lot. The approval must name any Fuse that the order still has.
      const namesFuse = later || ((fuseId ?? null) === order.fuseId && (liability !== 'delivery-shortfall' ||
        (shortfallHeight === order.shortfallHeight && minEligibleHeight === order.minEligibleHeight)));
      requireCondition(namesClaim && namesFuse && order.paymentId === paymentId &&
        claim.owedMsat === amountMsat && amountMsat > 0 &&
        network === fixtureProfile.network && provider === fixtureProfile.receiver,
      'compensation approval does not match the original payment liability');
      if (refundInvoice !== undefined) checkRefundInvoice(refundInvoice, payoutId, amountMsat, order.createdAt, this.#clock());
      const existing = claim.payout;
      if (existing) {
        requireCondition(existing.approvalId === approvalId && existing.destination === destination &&
          existing.payoutId === payoutId, 'compensation approval conflicts with the original payout');
        if (refundInvoice !== undefined) this.#keepRefundInvoice(existing, refundInvoice, false);
        return { ...existing, executionAuthorized: false };
      }
      requireCondition(later || liability !== 'overpaid' || order.job === null || this.#fuseIsFinal(order, fuseObservation),
        'an excess is payable once its Fuse can no longer be rolled back');
      requireCondition(approvalId !== payoutId && !this.#decisionIdentityUsed(approvalId) &&
        !this.#decisionIdentityUsed(payoutId), 'compensation identity already in use');
      claim.approve(approvalId, destination);
      const payout = { approvalId, payoutId, destination, payoutReceiptId: null };
      if (refundInvoice !== undefined) this.#keepRefundInvoice(payout, refundInvoice, true);
      return { ...payout, executionAuthorized: true };
    });
  }

  /**
   * Record the outcome of an approved payout. A confirmed one closes the claim. One that failed for good opens the claim
   * for a new approval. That is refused while its refund invoice can still be paid. If a payout is confirmed that was
   * recorded as failed or in part, its money counts as well, as long as no other payout was approved. Any other observation
   * changes nothing.
   */
  observeCompensation(orderId, observation) {
    return this.#write(() => {
      const order = this.#order(orderId);
      const { state, receiptId, payoutId } = observation ?? {};
      const matches = (payout, amountMsat) => observation?.network === fixtureProfile.network &&
        observation.provider === fixtureProfile.receiver && observation.orderId === orderId &&
        observation.paymentId === order.paymentId && observation.amountMsat === amountMsat &&
        payoutId === payout.payoutId && observation.destination === payout.destination &&
        (state === 'failed' || (state === 'confirmed' && isFixtureId(receiptId) && receiptId !== payoutId));
      const former = this.#formerPayout(orderId, payoutId);
      if (former) {
        const { approvalId, destination, amountMsat, collectedMsat, payoutReceiptId = null, status } = former;
        const known = { approvalId, payoutId, destination, payoutReceiptId, ...(status === 'failed' ? { failed: true } : { collectedMsat }) };
        if (!matches(former, amountMsat)) return known;
        requireCondition(state === 'confirmed' || status === 'failed', 'a recorded part is corrected with recordPartialPayout()');
        if (state === 'failed') return known;
        requireCondition(payoutReceiptId === null || payoutReceiptId === receiptId, 'payout receipt conflicts with the stored observation');
        if (collectedMsat === amountMsat) return known;
        requireCondition(payoutReceiptId !== null || !this.#decisionIdentityUsed(receiptId), 'compensation receipt already in use');
        const claim = this.#claim(order, former.laterPayment === true, payoutId);
        if (status === 'failed' && claim !== null && claim.payout === null && claim.owedMsat === amountMsat) {
          // It pays the claim exactly, so it is the approved payout again.
          this.#db.prepare('DELETE FROM failed_payouts WHERE payout_id = ?').run(payoutId);
          claim.approve(approvalId, destination);
          claim.confirm(receiptId);
          return { approvalId, payoutId, destination, payoutReceiptId: receiptId };
        }
        this.#creditFormerPayout(order, former, receiptId, amountMsat);
        return { approvalId, payoutId, destination, payoutReceiptId: receiptId, collectedMsat: amountMsat };
      }
      const later = this.#isLaterPayout(orderId, payoutId);
      const claim = this.#claim(order, later, payoutId);
      const intent = claim.payout;
      requireCondition(intent !== null, 'no authorized compensation to reconcile');
      if (!matches(intent, claim.owedMsat)) return intent;
      if (state === 'failed') {
        if (intent.payoutReceiptId !== null) throw new PayoutConflictError('a confirmed payout cannot fail');
        this.#requireClosedInvoice(payoutId);
        claim.reopen();
        this.#forgetRefundText(payoutId);
        this.#db.prepare('INSERT INTO failed_payouts VALUES (?, ?, ?, ?, ?, ?)').run(payoutId, orderId, intent.approvalId,
          intent.destination, claim.owedMsat, Number(later));
        return { ...intent, failed: true };
      }
      if (intent.payoutReceiptId !== null) {
        requireCondition(intent.payoutReceiptId === observation.receiptId, 'payout receipt conflicts with the stored observation');
        return intent;
      }
      requireCondition(!this.#decisionIdentityUsed(observation.receiptId), 'compensation receipt already in use');
      claim.confirm(observation.receiptId);
      this.#forgetRefundText(payoutId);
      return { ...intent, payoutReceiptId: observation.receiptId };
    });
  }

  /**
   * Record what a customer collected of a refund that did not arrive as approved, for example because a channel closed. The
   * customer has to say what arrived, because LND can call a part failed that was collected. So an operator's decisionId is
   * required. This also takes a payout that was recorded as failed. A new decisionId corrects an earlier amount, also to 0,
   * and then no receipt is needed. The rest stays owed and can be approved once more. Nothing can be recorded while another
   * payout of the claim is approved.
   */
  recordPartialPayout(orderId, { payoutId, receiptId, collectedMsat, decisionId }) {
    fixtureId(payoutId, 'payoutId');
    fixtureId(decisionId, 'decisionId');
    integer(collectedMsat, 'collectedMsat', 0);
    if (collectedMsat > 0) fixtureId(receiptId, 'receiptId');
    return this.#write(() => {
      const order = this.#order(orderId);
      const decided = this.#db.prepare('SELECT collected_msat FROM payout_decisions WHERE decision_id = ?').get(decisionId);
      let former = this.#formerPayout(orderId, payoutId);
      const answer = () => {
        const { status, ...recorded } = this.#formerPayout(orderId, payoutId);
        return { ...recorded, collectedMsat };
      };
      if (decided) {
        // A late repeat of an older decision must not undo a newer one.
        requireCondition(former !== null && decided.collected_msat === collectedMsat &&
          (former.collectedMsat ?? 0) === collectedMsat && (collectedMsat === 0 || former.payoutReceiptId === receiptId) &&
          this.#lastDecision(payoutId) === decisionId, 'a decision about a payout conflicts with the record or was replaced');
        return answer();
      }
      let reopen = () => {};
      if (!former) {
        const laterPayment = this.#isLaterPayout(orderId, payoutId);
        const claim = this.#claim(order, laterPayment, payoutId);
        requireCondition(claim.payout !== null && claim.payout.payoutId === payoutId, 'no unresolved payout to record in part');
        requireCondition(claim.payout.payoutReceiptId === null, 'a confirmed payout cannot be corrected');
        requireCondition(collectedMsat > 0 && collectedMsat < claim.owedMsat,
          'a payout that arrived in full or not at all is recorded with observeCompensation()');
        former = { ...claim.payout, amountMsat: claim.owedMsat, laterPayment, status: 'open' };
        reopen = claim.reopen;
      }
      requireCondition(collectedMsat > 0 || former.status === 'partly-paid', 'a failed payout has nothing to correct');
      if (collectedMsat === 0) this.#requireClosedInvoice(payoutId);
      requireCondition(collectedMsat <= former.amountMsat, 'a payout cannot pay more than was approved');
      const knownReceipt = former.payoutReceiptId ?? null;
      requireCondition(decisionId !== receiptId && !this.#decisionIdentityUsed(decisionId) && (collectedMsat === 0 ||
        (knownReceipt === null ? !this.#decisionIdentityUsed(receiptId) : knownReceipt === receiptId)),
      'compensation identity already in use');
      reopen();
      this.#forgetRefundText(payoutId);
      this.#creditFormerPayout(order, former, receiptId, collectedMsat);
      this.#db.prepare('INSERT INTO payout_decisions VALUES (?, ?, ?)').run(decisionId, payoutId, collectedMsat);
      return answer();
    });
  }

  #lastDecision(payoutId) {
    return this.#db.prepare('SELECT decision_id AS id FROM payout_decisions WHERE payout_id = ? ORDER BY rowid DESC LIMIT 1').get(payoutId)?.id;
  }

  /**
   * Fix the block of one operation before it is signed. Its identity commits to the account frontier and to the Plasma
   * charge, so the caller names the plasmaPrice that the block was built for. A block that was never cleared for signing
   * can be replaced when the frontier or the price moved. The caller then names the old identity in replaces. It gives up
   * the old block even if the new one is refused.
   */
  beginFulfillment(orderId, proposedFuseId, { requiresPreparedPayload = false, accountFrontier, plasmaPrice, replaces } = {}) {
    fixtureId(proposedFuseId, 'fuseId');
    requireCondition(typeof requiresPreparedPayload === 'boolean', 'Invalid preparation policy');
    return this.#write(() => {
      const order = this.#order(orderId);
      requireCondition(order.job !== null, 'order has no fulfillment job');
      // Once the customer has a claim, the order never starts again. A closed one keeps its job only as a record.
      if (order.job === 'unresolved' && order.liability === null && !this.#deliveryDeadlineReached(order) && this.#mayReplace(
        fusePublication, orderId, order.fuseId, replaces, proposedFuseId)) {
        this.#deleteIntent(fusePublication, orderId);
        this.#db.prepare("INSERT INTO jobs (order_id, status) VALUES (?, 'ready')").run(orderId);
      } else if (order.job !== 'ready') {
        return { orderId, fuseId: order.fuseId, executionAuthorized: false, status: order.job };
      }
      if (this.#deliveryDeadlineReached(order)) {
        return { orderId, fuseId: null, executionAuthorized: false, status: 'delivery-timeout' };
      }
      if (this.#providerAccountHeld()) {
        return { orderId, fuseId: null, executionAuthorized: false, status: 'account-held' };
      }
      const frontier = this.#policy.requireFuseFrontier ? this.#currentFrontier(accountFrontier) : null;
      if (this.#policy.requireFuseFrontier && (!requiresPreparedPayload || frontier === null)) {
        return { orderId, fuseId: null, executionAuthorized: false, status: 'frontier-unobserved' };
      }
      if (this.#policy.maxFusionPrice !== null && (order.taskPrice || !this.#policy.requireProviderPlasma)) {
        const price = order.taskPrice && this.#readTaskPrice(order.taskPrice.taskId, order.beneficiary);
        if (!this.#fusionPriceAllowed(price?.nextFusionPrice)) {
          return { orderId, fuseId: null, executionAuthorized: false, status: 'fusion-price-held' };
        }
      }
      const plan = this.#policy.requireProviderPlasma ?
        this.#providerOperationPlasma(fusePublication, frontier, this.#plannedPrice(plasmaPrice), { protectEligibleReturns: true }) :
        undefined;
      if (plan === null) return { orderId, fuseId: null, executionAuthorized: false, status: 'plasma-unavailable' };
      this.#requireNewOperation(proposedFuseId);
      this.#db.prepare("UPDATE jobs SET status = 'unresolved', fuse_id = ? WHERE order_id = ?")
        .run(proposedFuseId, orderId);
      if (requiresPreparedPayload) this.#createPreparation(fusePublication, orderId, frontier, plan);
      return { orderId, fuseId: proposedFuseId, executionAuthorized: true, status: 'unresolved' };
    });
  }

  #createPreparation(tables, orderId, frontier, plan) {
    this.#db.prepare(`INSERT INTO ${tables.preparation} (order_id) VALUES (?)`).run(orderId);
    if (frontier) {
      this.#db.prepare(`INSERT INTO ${tables.frontier} (order_id, frontier_id, frontier_height, planned_price) VALUES (?, ?, ?, ?)`)
        .run(orderId, frontier.frontierId, frontier.frontierHeight, plan?.price ?? null);
    }
  }

  #deleteIntent({ frontier, preparation, parent }, orderId) {
    for (const table of [frontier, preparation, parent]) {
      this.#db.prepare(`DELETE FROM ${table} WHERE order_id = ?`).run(orderId);
    }
  }

  #requireNewOperation(operationId) {
    const superseded = this.#db.prepare('SELECT 1 FROM superseded_operations WHERE operation_id = ?').get(operationId);
    requireCondition(!superseded, 'operation identity was already superseded');
  }

  #readPreparation(tables, orderId) {
    const row = this.#db.prepare(`
      SELECT p.payload, p.payload_sha256 AS payloadSha256,
        f.frontier_id AS frontierId, f.frontier_height AS frontierHeight, f.publication_state AS publicationState,
        f.planned_price AS plannedPrice
      FROM ${tables.preparation} p LEFT JOIN ${tables.frontier} f ON f.order_id = p.order_id
      WHERE p.order_id = ?
    `).get(fixtureId(orderId, 'orderId'));
    if (!row) return null;
    const preparation = { payload: row.payload === null ? null : Buffer.from(row.payload), payloadSha256: row.payloadSha256 };
    if (row.publicationState !== null) {
      const { frontierId, frontierHeight } = row;
      preparation.accountFrontier = normalizeFixtureAccountFrontier({ ...fixtureFuseProfile, frontierId, frontierHeight });
      requireCondition(preparation.accountFrontier !== null, 'Invalid stored fixture account frontier');
      preparation.publicationState = row.publicationState;
    }
    if (this.#policy.requireProviderPlasma) {
      const signing = this.#db.prepare('SELECT price FROM provider_plasma_signing WHERE order_id = ? AND operation = ?')
        .get(orderId, tables.operation);
      const plasmaTerms = (price) => (price == null ? null :
        { price, amount: integer(Number(providerCharge(tables, price)), 'provider Plasma charge') });
      preparation.plannedPlasma = plasmaTerms(row.plannedPrice);
      preparation.providerPlasma = plasmaTerms(signing?.price);
    }
    return preparation;
  }

  readFusePreparation(orderId) {
    return this.#readPreparation(fusePublication, orderId);
  }

  readCancelPreparation(orderId) {
    return this.#readPreparation(cancelPublication, orderId);
  }

  readReceivePreparation(orderId) {
    return this.#readPreparation(receivePublication, orderId);
  }

  #checkFrontier(tables, orderId, preparation, observation) {
    if (preparation.publicationState !== 'pending') return false;
    const current = normalizeFixtureAccountFrontier(observation);
    if (!current) return false;
    // Before v26 an operation could begin below a recorded block. That block may still be sent again.
    if (matchesFixtureAccountFrontier(preparation.accountFrontier, current)) return this.#currentFrontier(current) !== null;
    // A lower frontier is a lagging or rolled back view. The expected block can still appear.
    if (current.frontierHeight < preparation.accountFrontier.frontierHeight) return false;
    this.#db.prepare(`UPDATE ${tables.frontier} SET publication_state = 'conflicted' WHERE order_id = ?`).run(orderId);
    return false;
  }

  // The chain can fall back below the reclaim height after a cancellation began. The contract rejects one that is early.
  #cancellationDue(orderId) {
    const height = this.#anchorHeight();
    return height !== null && height >= reclaimTerms(this.#order(orderId)).earliestHeight;
  }

  #checkSigningFrontier(tables, orderId, operationId, observation) {
    fixtureId(operationId, 'operationId');
    return this.#write(() => {
      const preparation = this.#readPreparation(tables, orderId);
      const current = {
        Fuse: this.readOrder(orderId)?.fuseId, CancelFuse: this.readCancellation(orderId),
        Receive: this.readReturnReceive(orderId)?.receiveId,
      }[tables.operation];
      if (current !== operationId || preparation?.payload !== null ||
          !this.#checkFrontier(tables, orderId, preparation, observation)) return false;
      // A Fuse without stored bytes is no longer signed once its deadline has passed or its claim is recorded. The clock
      // may step back, but the payment may already be refunded.
      const order = this.#order(orderId);
      if (tables === fusePublication && (order.liability !== null || this.#deliveryDeadlineReached(order))) return false;
      if (tables === cancelPublication && !this.#cancellationDue(orderId)) return false;
      if (!this.#policy.requireProviderPlasma) return true;
      // An operation from before v24 has no planned price. Its block may not carry the charge that is due, so replace it.
      if (preparation.providerPlasma !== null || preparation.plannedPlasma === null) return false;
      const terms = this.#providerOperationPlasma(tables, observation, preparation.plannedPlasma.price);
      if (!terms || (tables === fusePublication && !this.#fusionPriceAllowed(terms.price))) return false;
      this.#db.prepare('INSERT INTO provider_plasma_signing VALUES (?, ?, ?)').run(orderId, tables.operation, terms.price);
      return true;
    });
  }

  checkFuseSigningFrontier(orderId, fuseId, observation) {
    return this.#checkSigningFrontier(fusePublication, orderId, fuseId, observation);
  }

  checkCancelSigningFrontier(orderId, cancelId, observation) {
    return this.#checkSigningFrontier(cancelPublication, orderId, cancelId, observation);
  }

  checkReceiveSigningFrontier(orderId, receiveId, observation) {
    return this.#checkSigningFrontier(receivePublication, orderId, receiveId, observation);
  }

  #matchesPublicationOrder(tables, order, envelope) {
    if (envelope.orderId !== order.orderId || envelope.fuseId !== order.fuseId ||
        envelope.chainId !== fixtureFuseProfile.chainId || envelope.owner !== fixtureFuseProfile.owner ||
        envelope.allocationUnits !== order.allocationUnits) return false;
    if (tables === fusePublication) {
      return envelope.beneficiary === order.beneficiary && envelope.minEligibleHeight === order.minEligibleHeight;
    }
    const terms = reclaimTerms(order);
    const cancellationMatches = terms !== null && envelope.cancelId === this.readCancellation(order.orderId) &&
      envelope.eligibleHeight === terms.earliestHeight &&
      envelope.plasmaContract === fixtureCancelFuseProfile.plasmaContract && envelope.qsrToken === fixtureCancelFuseProfile.qsrToken;
    if (!cancellationMatches || tables === cancelPublication) return cancellationMatches;
    const receive = this.readReturnReceive(order.orderId);
    return receive !== null && envelope.returnId === receive.returnId && envelope.receiveId === receive.receiveId &&
      envelope.cancelHeight === receive.cancelHeight;
  }

  #authorizePublication(tables, orderId, envelope, observedFrontier) {
    if (!(envelope?.payload instanceof Uint8Array) || envelope.payload.byteLength < 1 ||
        envelope.payload.byteLength > fixturePayloadLimit) return null;
    const payload = Buffer.from(envelope.payload);
    const payloadSha256 = createHash('sha256').update(payload).digest('hex');
    if (envelope.payloadSha256 !== payloadSha256) return null;

    return this.#write(() => {
      const order = this.#order(orderId);
      const original = this.#readPreparation(tables, orderId);
      if (!original || !this.#matchesPublicationOrder(tables, order, envelope)) return null;
      if (original.accountFrontier && !matchesFixtureAccountFrontier(original.accountFrontier, envelope.accountFrontier)) {
        return null;
      }
      const terms = original.providerPlasma;
      if (this.#policy.requireProviderPlasma && (!terms || !original.accountFrontier ||
          envelope.providerPlasma?.price !== terms.price || envelope.providerPlasma?.amount !== terms.amount)) return null;
      if (original.payload !== null) {
        if (original.payloadSha256 !== payloadSha256 || !original.payload.equals(payload)) return null;
      } else {
        const isFuse = tables === fusePublication;
        requireCondition(isFuse ? order.job === 'unresolved' :
          reclaimTerms(order) !== null && order.inventory === 'committed',
          'No pending signed intent to authorize');
        const reused = publications.some((other) => other !== tables &&
          this.#db.prepare(`SELECT 1 FROM ${other.preparation} WHERE payload_sha256 = ?`).get(payloadSha256)) ||
          this.#db.prepare('SELECT 1 FROM superseded_operations WHERE payload_sha256 = ?').get(payloadSha256);
        if (reused) return null;
        this.#db.prepare(`UPDATE ${tables.preparation} SET payload = ?, payload_sha256 = ? WHERE order_id = ?`)
          .run(payload, payloadSha256, orderId);
      }
      if (!original.accountFrontier) return { payload, payloadSha256, publicationAuthorized: original.payload === null };
      // Identical bytes name one block, so an interrupted broadcast may repeat while the frontier has not moved.
      const repeated = original.publicationState === 'authorized' &&
        matchesFixtureAccountFrontier(original.accountFrontier, observedFrontier);
      const publicationAuthorized = (repeated || this.#checkFrontier(tables, orderId, original, observedFrontier)) &&
        (tables !== cancelPublication || this.#cancellationDue(orderId)) &&
        (!this.#policy.requireProviderPlasma || this.#providerOperationPlasma(tables, observedFrontier, terms.price) !== null);
      if (publicationAuthorized) {
        this.#db.prepare(`UPDATE ${tables.frontier} SET publication_state = 'authorized' WHERE order_id = ?`).run(orderId);
      }
      return { payload, payloadSha256, publicationAuthorized };
    });
  }

  authorizeFusePublication(orderId, envelope, observedFrontier) {
    return this.#authorizePublication(fusePublication, orderId, envelope, observedFrontier);
  }

  authorizeCancelPublication(orderId, envelope, observedFrontier) {
    return this.#authorizePublication(cancelPublication, orderId, envelope, observedFrontier);
  }

  authorizeReceivePublication(orderId, envelope, observedFrontier) {
    return this.#authorizePublication(receivePublication, orderId, envelope, observedFrontier);
  }

  readReclaimTerms(orderId) {
    return reclaimTerms(this.#order(orderId));
  }

  #observationAgreement(sourceObservation, operation, operationId) {
    const { observationReaders: observerIds } = this.#policy;
    if (observerIds === null || !this.#readFixtureAnchor) return null;
    return readFixtureObservationAgreement(sourceObservation, {
      operation, operationId, observerIds, readFixtureAnchor: this.#readFixtureAnchor,
    });
  }

  // Facts at the current anchor. Paired observers must agree on them when the policy names any.
  #verifiedFacts(observation, operation, operationId, project) {
    const agreement = this.#observationAgreement(observation, operation, operationId);
    if (this.#policy.observationReaders) return { facts: agreement && observation, agreement };
    try {
      const anchor = normalizeFixtureAnchor(this.#readFixtureAnchor?.());
      const facts = anchor && project(observation, operationId, anchor);
      return { facts: facts && matchesFixtureAnchor(this.#readFixtureAnchor(), anchor) ? facts : null, agreement };
    } catch {
      return { facts: null, agreement };
    }
  }

  // Paired observers always have to prove a contract result. A single observer may vouch for it with its anchor alone, but
  // contract facts that it does pass along have to prove it as well.
  #needsProof(observation) {
    return this.#policy.observationReaders !== null ||
      ['contract', 'entry', 'returnSend'].some((field) => observation?.[field] !== undefined);
  }

  #recordObservationAgreement(orderId, step, agreement) {
    if (agreement) this.#db.prepare('INSERT INTO observation_agreements VALUES (?, ?, ?)')
      .run(orderId, step, JSON.stringify(agreement));
  }

  #forgetObservationAgreement(orderId, step) {
    this.#db.prepare('DELETE FROM observation_agreements WHERE order_id = ? AND step = ?').run(orderId, step);
  }

  // A rollback can confirm a recorded Fuse again at another height. The first observation still decides about claims.
  #moveFusion(order, eligibleHeight, sourceObservation) {
    const { orderId, fuseId, beneficiary, allocationUnits } = order;
    const { facts, agreement } = this.#verifiedFacts(sourceObservation, 'Fuse', fuseId, projectFixtureFusion);
    requireCondition(order.inventory === 'committed' && this.readCancellation(orderId) === null &&
      matchingEligibilityHeight(facts, { ...fixtureFuseProfile, fuseId, beneficiary, allocationUnits }) === eligibleHeight &&
      matchesPublishedPreparation(this.readFusePreparation(orderId), facts),
    'delivery conflicts with the stored observation, and no contract facts prove the new height');
    const table = order.job === 'delivered' ? 'jobs' : 'delivery_shortfalls';
    this.#db.prepare(`UPDATE ${table} SET eligible_height = ? WHERE order_id = ?`).run(eligibleHeight, orderId);
    this.#forgetObservationAgreement(orderId, 'fuse-observed');
    this.#recordObservationAgreement(orderId, 'fuse-observed', agreement);
    this.#forgetFinalFuse(orderId);
    return this.#order(orderId);
  }

  observeDelivery({ orderId, fuseId, receiver, beneficiary, allocationUnits, eligibleHeight, payloadSha256, accountFrontier },
    sourceObservation) {
    fixtureId(fuseId, 'fuseId');
    integer(eligibleHeight, 'eligibleHeight');
    return this.#write(() => {
      const order = this.#order(orderId);
      requireCondition(order.fuseId === fuseId && receiver === fixtureProfile.receiver &&
        order.beneficiary === beneficiary && order.allocationUnits === allocationUnits,
      'delivery does not match the original fusion');
      const recordedHeight = reclaimTerms(order)?.observedHeight;
      if (recordedHeight === eligibleHeight) return order;
      if (recordedHeight !== undefined) return this.#moveFusion(order, eligibleHeight, sourceObservation);
      requireCondition(order.job === 'unresolved', 'no authorized fusion to reconcile');
      requireCondition(order.inventory === 'committed', 'the original fusion was superseded');
      const { facts, agreement } = this.#verifiedFacts(sourceObservation, 'Fuse', fuseId, projectFixtureFusion);
      if (this.#needsProof(sourceObservation) && matchingEligibilityHeight(facts, {
        ...fixtureFuseProfile, fuseId, beneficiary, allocationUnits,
      }) !== eligibleHeight) return order;
      const preparation = this.readFusePreparation(orderId);
      const evidence = agreement ? sourceObservation : { payloadSha256, accountFrontier };
      if (!matchesPublishedPreparation(preparation, evidence)) return order;
      // The first verified observation decides. A missed deadline already owes the full payment, so a low
      // eligibility height adds no second claim.
      const late = this.#deliveryDeadlineReached(order);
      const short = !late && order.liability === null &&
        order.minEligibleHeight !== undefined && eligibleHeight < order.minEligibleHeight;
      const shortfall = short && this.#policy.compensateDeliveryShortfall && Boolean(preparation?.accountFrontier);
      // Without that policy a short Fuse waits for the deadline and then counts as late. A settlement from before v14 has
      // no deadline. It would wait for ever, so its claim is recorded now.
      if (short && !shortfall && order.deliveryDeadlineAt !== undefined) return order;
      this.#recordObservationAgreement(orderId, 'fuse-observed', agreement);
      if (shortfall) {
        this.#db.prepare('INSERT INTO delivery_shortfalls (order_id, eligible_height) VALUES (?, ?)').run(orderId, eligibleHeight);
        return this.#order(orderId);
      }
      this.#db.prepare("UPDATE jobs SET status = 'delivered', eligible_height = ? WHERE order_id = ?")
        .run(eligibleHeight, orderId);
      const excessMsat = (order.paidMsat ?? 0) - order.amountMsat;
      const claim = late || short ? 'delivery-timeout' :
        excessMsat > 0 && excessMsat >= this.#policy.minRefundMsat ? 'overpaid' : null;
      if (claim && order.liability === null) this.#db.prepare('INSERT INTO liabilities VALUES (?, ?)').run(orderId, claim);
      return this.#order(orderId);
    });
  }

  readCancellation(orderId) {
    return this.#db.prepare('SELECT cancel_id AS cancelId FROM cancellations WHERE order_id = ?')
      .get(fixtureId(orderId, 'orderId'))?.cancelId ?? null;
  }

  beginCancellation({ orderId, fuseId, receiver, cancelId, height },
    { requiresPreparedPayload = false, accountFrontier, sourceObservation, plasmaPrice, replaces } = {}) {
    fixtureId(fuseId, 'fuseId');
    fixtureId(cancelId, 'cancelId');
    integer(height, 'height', 0);
    requireCondition(typeof requiresPreparedPayload === 'boolean', 'Invalid preparation policy');
    return this.#write(() => {
      const order = this.#order(orderId);
      const terms = reclaimTerms(order);
      requireCondition(terms !== null && order.fuseId === fuseId &&
        receiver === fixtureProfile.receiver && cancelId !== fuseId,
      'cancellation does not match a confirmed fusion');
      const existing = this.readCancellation(orderId);
      if (this.#mayReplace(cancelPublication, orderId, existing, replaces, cancelId)) {
        this.#deleteIntent(cancelPublication, orderId);
        this.#forgetObservationAgreement(orderId, 'cancel-authorized');
      } else if (order.inventory === 'recovered' || existing !== null) {
        return { cancelId: existing, executionAuthorized: false, inventory: order.inventory };
      }
      requireCondition(order.inventory === 'committed' && height >= terms.earliestHeight,
        'fusion is not eligible for cancellation');
      const refuse = (reason) => ({ cancelId: null, executionAuthorized: false, inventory: order.inventory, [reason]: true });
      if (this.#providerAccountHeld()) return refuse('accountHeld');
      const frontier = this.#policy.requireCancelFrontier ? this.#currentFrontier(accountFrontier) : null;
      if (this.#policy.requireCancelFrontier && (!requiresPreparedPayload || frontier === null)) return refuse('frontierUnobserved');
      const plan = this.#policy.requireProviderPlasma && sourceObservation?.height === height ?
        this.#providerOperationPlasma(cancelPublication, frontier, this.#plannedPrice(plasmaPrice), { sourceObservation }) : null;
      if (this.#policy.requireProviderPlasma && plan === null) return refuse('plasmaUnavailable');
      const { facts, agreement } = this.#verifiedFacts(sourceObservation, 'Fuse', fuseId, projectFixtureFusion);
      if (this.#needsProof(sourceObservation) && (matchingFusionHeight(facts, order, terms.observedHeight) !== height ||
          !matchesPublishedPreparation(this.readFusePreparation(orderId), facts))) return refuse('observationUnverified');
      this.#requireNewOperation(cancelId);
      this.#recordObservationAgreement(orderId, 'cancel-authorized', agreement);
      this.#db.prepare('INSERT INTO cancellations VALUES (?, ?)').run(orderId, cancelId);
      if (requiresPreparedPayload) this.#createPreparation(cancelPublication, orderId, frontier, plan);
      return { cancelId, executionAuthorized: true, inventory: order.inventory };
    });
  }

  readReturnReceive(orderId) {
    const row = this.#db.prepare(`
      SELECT return_id AS returnId, receive_id AS receiveId, cancel_height AS cancelHeight
      FROM return_receives WHERE order_id = ?
    `).get(fixtureId(orderId, 'orderId'));
    return row ? { ...row } : null;
  }

  // The latest height behind the current cancellation that is recorded as holding a foreign block.
  #foreignHeightAfterCancel(orderId, cancelPreparation) {
    const { frontierHeight } = cancelPreparation?.accountFrontier ?? {};
    return frontierHeight === undefined ? null : this.#db.prepare(`
      SELECT max(account_height) AS height FROM superseded_operations
      WHERE order_id = ? AND operation = 'Receive' AND account_height > ?
    `).get(orderId, frontierHeight + 1).height;
  }

  /**
   * Start the receive of a verified refund. A refusal names its reason. Null means that the policy grants no receive
   * authority. Facts that show an open refund also undo the recorded receive of another wallet.
   */
  beginReturnReceive({ orderId, fuseId, cancelId, receiver, returnId, receiveId, cancelHeight, allocationUnits },
    cancellationEvidence = {}, observedFrontier, { plasmaPrice, replaces } = {}) {
    if (!this.#policy.requireReturnReceive) return null;
    fixtureId(returnId, 'returnId');
    fixtureId(receiveId, 'receiveId');
    integer(cancelHeight, 'cancelHeight');
    return this.#write(() => {
      const order = this.#order(orderId);
      const terms = reclaimTerms(order);
      const authorizedCancelId = this.readCancellation(orderId);
      requireCondition(terms !== null && order.fuseId === fuseId &&
        receiver === fixtureProfile.receiver && authorizedCancelId !== null && authorizedCancelId === cancelId &&
        allocationUnits === order.allocationUnits && cancelHeight >= terms.earliestHeight,
      'receive does not match the authorized cancellation');
      const refuse = (reason) => ({ receiveId: null, executionAuthorized: false, inventory: order.inventory, [reason]: true });
      const cancelPreparation = this.readCancelPreparation(orderId);
      if (!matchesPublishedPreparation(cancelPreparation, cancellationEvidence)) return refuse('observationUnverified');
      const { facts, agreement } = this.#verifiedFacts(cancellationEvidence, 'CancelFuse', cancelId, projectFixtureCancellation);
      const recorded = order.returnId !== null;
      if (recorded || this.#needsProof(cancellationEvidence)) {
        const send = facts && facts.receive === undefined ? matchingReturnSend(facts, {
          ...fixtureCancelFuseProfile, fuseId, cancelId, allocationUnits,
        }, terms.earliestHeight) : null;
        if (send?.returnId !== returnId || send.cancelHeight !== cancelHeight) return refuse('observationUnverified');
      }
      // A node that lags behind does not see the recorded receive yet. The facts have to come from a chain that has reached
      // it, and that has passed it by 30 momentums once the return counted as final.
      const margin = order.inventory === 'recovered' ? finalDepth : 0;
      if (recorded && facts.height - order.receiveHeight < margin) return refuse('observationUnverified');
      const existing = this.readReturnReceive(orderId);
      if (this.#mayReplace(receivePublication, orderId, existing?.receiveId, replaces, receiveId)) {
        this.#deleteIntent(receivePublication, orderId);
        this.#forgetObservationAgreement(orderId, 'receive-authorized');
      } else if (existing) {
        const sameRefund = existing.returnId === returnId && existing.cancelHeight === cancelHeight;
        return { ...existing, executionAuthorized: false, ...(sameRefund ? {} : { refundReplaced: true }) };
      }
      const frontier = this.#currentFrontier(observedFrontier);
      if (frontier === null) return refuse('frontierUnobserved');
      // The receive follows its CancelFuse directly, unless final foreign blocks behind it are recorded.
      if (this.#foreignHeightAfterCancel(orderId, cancelPreparation) === null) {
        const predecessor = cancelPreparation?.accountFrontier;
        const blocksBehind = predecessor ? frontier.frontierHeight - predecessor.frontierHeight - 1 : 0;
        if (blocksBehind > 0) return refuse('heightTaken');
        if (blocksBehind < 0 || frontier.frontierId !== cancelId) return refuse('frontierUnobserved');
      }
      if (this.#providerAccountHeld(orderId)) return refuse('accountHeld');
      const plan = this.#policy.requireProviderPlasma ? this.#providerOperationPlasma(receivePublication, frontier,
        this.#plannedPrice(plasmaPrice), { sourceObservation: cancellationEvidence }) : undefined;
      if (plan === null) return refuse('plasmaUnavailable');
      requireCondition(returnId !== receiveId && ![fuseId, cancelId].includes(returnId) &&
        ![fuseId, cancelId].includes(receiveId), 'receive identity matches a recorded operation');
      // The recorded receive of another wallet is gone, because the facts show an open refund.
      this.#forgetReturn(orderId);
      this.#setInventory(orderId, 'committed');
      const prior = this.#db.prepare(`
        SELECT 1 FROM returns WHERE return_id IN (?, ?) OR receive_id IN (?, ?)
        UNION ALL
        SELECT 1 FROM return_receives WHERE return_id IN (?, ?) OR receive_id IN (?, ?)
        LIMIT 1
      `).get(returnId, receiveId, returnId, receiveId, returnId, receiveId, returnId, receiveId);
      requireCondition(!prior, 'return or receive already bound to another order');
      this.#requireNewOperation(receiveId);
      this.#recordObservationAgreement(orderId, 'receive-authorized', agreement);
      this.#db.prepare('INSERT INTO return_receives VALUES (?, ?, ?, ?)').run(orderId, returnId, receiveId, cancelHeight);
      this.#createPreparation(receivePublication, orderId, frontier, plan);
      return { returnId, receiveId, cancelHeight, executionAuthorized: true };
    });
  }

  observeReclaim(observation, sourceObservation) {
    const { orderId, fuseId, kind, receiver, cancelId } = observation;
    fixtureId(fuseId, 'fuseId');
    return this.#write(() => {
      const order = this.#order(orderId);
      const terms = reclaimTerms(order);
      requireCondition(terms !== null && order.fuseId === fuseId &&
        receiver === fixtureProfile.receiver, 'reclaim does not match a confirmed fusion');
      if (['eligible', 'cancel-submitted', 'projected-balance'].includes(kind)) return order;
      requireCondition(kind === 'spendable-return', 'unknown reclaim observation');
      const authorizedCancelId = this.readCancellation(orderId);
      // Historical returns can be replayed against their stored receipt after a schema upgrade.
      requireCondition((cancelId ?? null) === authorizedCancelId &&
        (authorizedCancelId !== null || order.inventory === 'recovered'),
        'return does not match the authorized cancellation');
      const { returnId, receiveId, receiveHeight, allocationUnits } = observation;
      fixtureId(returnId, 'returnId');
      fixtureId(receiveId, 'receiveId');
      requireCondition(returnId !== receiveId && allocationUnits === order.allocationUnits &&
        integer(receiveHeight, 'receiveHeight') >= terms.earliestHeight, 'invalid spendable return');
      if (order.inventory === 'recovered') {
        requireCondition(order.returnId === returnId && order.receiveId === receiveId &&
          order.receiveHeight === receiveHeight, 'return conflicts with the stored observation');
        return order;
      }
      requireCondition(order.inventory === 'committed', 'fusion inventory is not committed');
      const { facts, agreement } = this.#verifiedFacts(sourceObservation, 'CancelFuse', cancelId, projectFixtureCancellation);
      if (this.#needsProof(sourceObservation)) {
        if (!facts) return order;
        const intent = { ...fixtureCancelFuseProfile, fuseId, cancelId, allocationUnits };
        const send = matchingReturnSend(facts, intent, terms.earliestHeight);
        const spendable = send && matchingSpendableReturn(facts, intent, send);
        if (!spendable || spendable.returnId !== returnId || spendable.receiveId !== receiveId ||
            spendable.receiveHeight !== receiveHeight || spendable.cancelHeight !== observation.cancelHeight) return order;
      }
      const cancelEvidence = agreement ? sourceObservation : observation;
      const cancelPreparation = this.readCancelPreparation(orderId);
      if (!matchesPublishedPreparation(cancelPreparation, cancelEvidence)) return order;
      const receive = this.readReturnReceive(orderId);
      // A recorded foreign block behind the cancellation may be, or precede, another wallet's receive of this refund.
      const foreign = receive === null && this.#foreignHeightAfterCancel(orderId, cancelPreparation) !== null;
      if (this.#policy.requireReturnReceive && !foreign) {
        const preparation = this.readReceivePreparation(orderId);
        const receiveEvidence = agreement ? sourceObservation.receive : {
          payloadSha256: observation.receivePayloadSha256, accountFrontier: observation.receiveAccountFrontier,
        };
        if (!receive || !preparation || receive.returnId !== returnId || receive.receiveId !== receiveId ||
            receive.cancelHeight !== observation.cancelHeight || receiveHeight < receive.cancelHeight ||
            !matchesPublishedPreparation(preparation, receiveEvidence)) return order;
      }
      requireCondition(returnId !== fuseId && receiveId !== fuseId &&
        returnId !== authorizedCancelId && receiveId !== authorizedCancelId,
        'return block identity matches a recorded operation');
      const otherRole = this.#db.prepare('SELECT 1 FROM returns WHERE return_id = ? OR receive_id = ?')
        .get(receiveId, returnId);
      requireCondition(!otherRole, 'return block identity already recorded in a different role');
      // The newest observation counts until the receive is final. Only then can no rollback take the lot back. A plain
      // journal without an anchor reader cannot follow a rollback, so its first observation is final.
      this.#forgetReturn(orderId);
      this.#recordObservationAgreement(orderId, 'return-verified', agreement);
      this.#db.prepare('INSERT INTO returns VALUES (?, ?, ?, ?)').run(orderId, returnId, receiveId, receiveHeight);
      // The depth counts at the anchor of the observation. Another read could come from a node on another branch.
      const current = readAnchor(this.#readFixtureAnchor);
      const seenAt = facts ?? (current && matchesFixtureAnchor(sourceObservation, current) ? current : null);
      if (!this.#readFixtureAnchor || (seenAt && seenAt.height - receiveHeight >= finalDepth)) this.#setInventory(orderId, 'recovered');
      return this.#order(orderId);
    });
  }

  // The latest operation of an order, and the account height it needs. A rollback can still remove a confirmed one.
  // A receive can lose its height before it has an intent.
  #openOperation(tables, order) {
    const { orderId, fuseId, inventory } = order;
    const cancelId = this.readCancellation(orderId);
    const receiveId = this.readReturnReceive(orderId)?.receiveId ?? null;
    const { operationId, open } = {
      Fuse: { operationId: fuseId, open: fuseId !== null && cancelId === null },
      CancelFuse: { operationId: cancelId, open: cancelId !== null && receiveId === null },
      Receive: { operationId: receiveId, open: cancelId !== null && this.#policy.requireReturnReceive },
    }[tables.operation];
    // Proof undoes a return even after it counted as final. An older version may have recorded it too early, or the node
    // may have followed a losing branch.
    requireCondition(open && (inventory === 'committed' || (inventory === 'recovered' && tables !== fusePublication)),
      'no open operation to supersede');
    const { payloadSha256 = null, accountFrontier } = this.#readPreparation(tables, orderId) ?? {};
    const cancelFrontier = operationId === null ? this.readCancelPreparation(orderId)?.accountFrontier : undefined;
    requireCondition(accountFrontier || cancelFrontier, 'the operation has no recorded account frontier');
    const accountHeight = accountFrontier ? accountFrontier.frontierHeight + 1 : cancelFrontier.frontierHeight + 2;
    return { operationId, payloadSha256, accountHeight };
  }

  // An order whose Fuse is gone for good owes its full payment. An excess that was not paid out yet becomes part of it.
  #claimUndelivered(order) {
    const { orderId, liability } = order;
    if (liability !== null && liability !== 'overpaid') return;
    // A settlement from before v14 has no recorded deadline. Its Fuse can never be delivered, so the claim is certain.
    requireCondition(order.deliveryDeadlineAt === undefined || this.#deliveryDeadlineReached(order),
      'a lot is freed only after a missed delivery deadline');
    requireCondition(this.readCompensation(orderId) === null, 'the excess of a removed delivery was already approved');
    this.#db.prepare(`
      INSERT INTO liabilities VALUES (?, 'delivery-timeout') ON CONFLICT (order_id) DO UPDATE SET reason = excluded.reason
    `).run(orderId);
  }

  /**
   * Close an operation that can never be applied, because another final block holds its account height. This includes
   * an operation whose recorded result a rollback removed. A CancelFuse whose own final block was rejected by the
   * contract changed nothing and is closed as well. A superseded Fuse frees its lot and leaves a claim for the full
   * payment. A superseded CancelFuse or Receive can start again under a new identity. Returns null while the evidence
   * does not prove this.
   */
  recordSupersededOperation({ orderId, operation }, observation) {
    const tables = publications.find((candidate) => candidate.operation === operation);
    requireCondition(tables !== undefined, 'unknown provider operation');
    return this.#write(() => {
      const order = this.#order(orderId);
      const { facts, agreement } = this.#verifiedFacts(observation, 'AccountBlock', observation?.block?.id, projectFixtureAccountBlock);
      if (!facts || facts.height - facts.block.momentumHeight < finalDepth) return null;
      const { id: blockId, accountHeight, momentumHeight, rejected = false } = facts.block;
      const find = () => readSupersededOperations(this.#db, orderId)
        .find((entry) => entry.operation === operation && entry.accountHeight === accountHeight);
      const recorded = find();
      if (recorded) {
        requireCondition(recorded.blockId === blockId, 'account block conflicts with the recorded supersession');
        return recorded;
      }
      const open = this.#openOperation(tables, order);
      // A rejected Fuse stays open, because the contract sends its QSR back and that refund still has to be received.
      const ineffective = open.operationId !== blockId || (rejected && tables === cancelPublication);
      if (open.accountHeight !== accountHeight || !ineffective) return null;
      const { job, eligibleHeight, returnId, receiveHeight } = order;
      const returned = returnId !== null;
      // A lot whose return is gone needs the account again, and only one operation may hold it.
      requireCondition(!returned || !this.#providerAccountHeld(), 'provider account held');
      if (tables === fusePublication) this.#claimUndelivered(order);

      const step = { CancelFuse: 'cancel-authorized', Receive: 'receive-authorized' }[operation] ?? null;
      const authorization = this.#db.prepare('SELECT receipt FROM observation_agreements WHERE order_id = ? AND step = ?')
        .get(orderId, step);
      this.#db.prepare('INSERT INTO superseded_operations VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(orderId, operation, accountHeight, open.operationId, open.payloadSha256, blockId, JSON.stringify({
          momentumHeight, observedHeight: facts.height, observedAnchorId: facts.anchorId,
          ...(open.operationId === blockId ? { rejected } : {}),
          ...(agreement ? { observerIds: agreement.observerIds } : {}),
          ...(authorization ? { authorization: JSON.parse(authorization.receipt) } : {}),
          ...(returned ? { removed: { returnId, receiveHeight } } : job === 'delivered' && tables === fusePublication ?
            { removed: { eligibleHeight } } : {}),
        }));
      if (tables === fusePublication) {
        this.#db.prepare(`UPDATE ${tables.frontier} SET publication_state = 'conflicted' WHERE order_id = ?`).run(orderId);
        this.#db.prepare("UPDATE jobs SET status = 'unresolved', eligible_height = NULL WHERE order_id = ?").run(orderId);
        this.#forgetFinalFuse(orderId);
        this.#setInventory(orderId, 'released');
      } else {
        this.#forgetReturn(orderId);
        this.#setInventory(orderId, 'committed');
        this.#forgetObservationAgreement(orderId, step);
        if (this.#policy.requireProviderPlasma) {
          this.#db.prepare('DELETE FROM provider_plasma_signing WHERE order_id = ? AND operation = ?').run(orderId, operation);
        }
        this.#deleteIntent(tables, orderId);
      }
      return find();
    });
  }

  #forgetReturn(orderId) {
    this.#db.prepare('DELETE FROM returns WHERE order_id = ?').run(orderId);
    this.#forgetObservationAgreement(orderId, 'return-verified');
  }

  #setInventory(orderId, state) {
    this.#db.prepare('UPDATE orders SET inventory = ? WHERE id = ?').run(state, orderId);
  }
}

export function createJournal(path, options) {
  const validated = validatePolicy(options.policy);
  requireCondition(!validated.requireReturnReceive || validated.requireCancelFrontier,
    'Receive authority requires a guarded CancelFuse');
  const db = openDatabase(path, true);
  try {
    const journal = new Journal(db, validated, options);
    db.exec('BEGIN IMMEDIATE');
    db.exec(schema);
    if (validated.requireProviderPlasma) db.exec(providerPlasmaSchema);
    db.prepare('INSERT INTO policy VALUES (1, ?)').run(JSON.stringify(validated));
    db.exec(`PRAGMA user_version = ${validated.requireProviderPlasma ? providerPlasmaSchemaVersion : schemaVersion}; COMMIT;`);
    return journal;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function reopenJournal(path, options) {
  const db = openDatabase(path, false);
  try {
    // Options that do not fit the stored policy must leave an older file as it is.
    const journal = new Journal(db, readPolicy(db), options);
    upgradeJournal(db, options.readFixtureAnchor);
    return journal;
  } catch (error) {
    db.close();
    throw error;
  }
}

// A claim is closed by the receipt of its payout, or once former payouts turned out to have paid all of it.
function isPaidOut(order) {
  return Boolean(order.payoutReceiptId) || (order.liability !== null && owedMsat(order) === 0);
}

function lotStage(order) {
  if (order.inventory !== 'committed') return order.inventory;
  if (order.returnId !== null) return 'returned';
  if (order.receiveIntentId != null) return 'receive-unresolved';
  if (order.cancelId !== null) return 'cancel-unresolved';
  if (order.shortfallHeight != null) return 'shortfall-stock-held';
  return { ready: 'ready', unresolved: 'fuse-unresolved', delivered: 'delivered' }[order.job] ?? 'inconsistent';
}

// An open claim comes first. A committed lot behind it is reported alongside as lotStage. A lot that waits for its
// cancellation also carries the height from which it can be reclaimed, and a returned one the height at which it is final. So
// does a delivery until its Fuse is recorded as final.
function reconciliationStage(order) {
  const lot = lotStage(order);
  const waiting = ['delivered', 'shortfall-stock-held'].includes(lot) ? {
    reclaimHeight: reclaimTerms(order).earliestHeight,
    // The contract counts from the momentum that confirmed the Fuse.
    ...(order.finalFuse === 0 ? { finalHeight: reclaimTerms(order).observedHeight - fusionLifetime + finalDepth } : {}),
  } :
    lot === 'returned' ? { finalHeight: order.receiveHeight + finalDepth } : {};
  if (order.liability === null) return { stage: lot, ...waiting };
  if (isPaidOut(order)) return order.inventory === 'committed' ? { stage: lot, ...waiting } : { stage: 'compensated' };
  return {
    stage: order.payoutId ? 'compensation-unresolved' : 'payment-liability',
    ...(order.inventory === 'committed' ? { lotStage: lot, ...waiting } : {}),
  };
}

function reconciliationOrder(order, stages) {
  for (const label of ['orderId', 'paymentId', 'beneficiary', 'fuseId', 'cancelId', 'returnId', 'receiveId',
    'approvalId', 'payoutId', 'destination', 'payoutReceiptId', 'receiveIntentId', 'returnSendId']) {
    if (Object.hasOwn(order, label) && order[label] !== null) fixtureId(order[label], label);
  }
  const { fusePublicationState, cancelPublicationState, receivePublicationState, receiveIntentId, returnSendId, finalFuse: _, ...record } = order;
  return {
    ...orderRecord(record), ...stages,
    ...(fusePublicationState == null ? {} : { fusePublicationState }),
    ...(cancelPublicationState == null ? {} : { cancelPublicationState }),
    ...(receiveIntentId == null ? {} : { receiveIntentId, returnSendId, receivePublicationState }),
  };
}

/** Read a consistent local snapshot. Expired reservations remain reserved until a write releases them. */
export function readReconciliation(path, { orderId, orderIds, includePending = false } = {}) {
  if (orderId !== undefined) fixtureId(orderId, 'orderId');
  requireCondition(orderIds === undefined || (orderId === undefined && Array.isArray(orderIds) && orderIds.length <= 60),
    'Expected one order ID or a bounded list of order IDs');
  const requested = orderIds === undefined ? (orderId === undefined ? [] : [orderId]) : [...orderIds];
  const selected = new Map(requested.map((id) => [fixtureId(id, 'orderId'), null]));
  requireCondition(selected.size === requested.length, 'Order IDs must be unique');
  requireCondition(typeof includePending === 'boolean', 'includePending must be boolean');
  checkJournalFile(path, false);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA query_only = ON; BEGIN;');
    const version = db.prepare('PRAGMA user_version').get().user_version;
    requireCondition(supportedVersion(version), 'unexpected database schema version');
    const { inventoryUnits, serializeProviderAccount, requireReturnReceive, compensateDeliveryShortfall,
      observationReaders, minRefundMsat } = readPolicy(db);
    const { availableUnits, reservedUnits, committedUnits } = readSnapshot(db, inventoryUnits, version >= 9);
    const inventory = { inventoryUnits, availableUnits, reservedUnits, committedUnits };
    const stages = {
      reserved: 0, released: 0, ready: 0, 'fuse-unresolved': 0, delivered: 0,
      'cancel-unresolved': 0, returned: 0, recovered: 0, 'payment-liability': 0, inconsistent: 0,
    };
    const hasCompensations = version >= 3;
    if (hasCompensations) Object.assign(stages, { 'compensation-unresolved': 0, compensated: 0 });
    const pendingStages = new Set(['ready', 'fuse-unresolved', 'delivered', 'cancel-unresolved', 'returned', 'payment-liability',
      'compensation-unresolved', 'inconsistent']);
    if (requireReturnReceive) {
      stages['receive-unresolved'] = 0;
      pendingStages.add('receive-unresolved');
    }
    if (compensateDeliveryShortfall) {
      stages['shortfall-stock-held'] = 0;
      pendingStages.add('shortfall-stock-held');
    }
    const pending = [];
    const openInvoices = [];
    let outstandingCount = 0;
    let outstandingMsat = 0n;
    let compensatedCount = 0;
    let compensatedMsat = 0n;
    let keptCount = 0;
    let keptMsat = 0n;
    let providerHeld = false;
    const cancelColumn = version >= 2 ? 'c.cancel_id' : 'NULL';
    const cancelTable = version >= 2 ? 'LEFT JOIN cancellations c ON c.order_id = o.id' : '';
    const quotedHeight = version >= 4 ? 'o.min_eligible_height' : 'NULL';
    const compensationColumns = hasCompensations
      ? ', p.approval_id AS approvalId, p.payout_id AS payoutId, p.destination, p.receipt_id AS payoutReceiptId' : '';
    const compensationTable = version >= 9
      ? 'LEFT JOIN (SELECT * FROM compensations UNION ALL SELECT * FROM shortfall_compensations) p ON p.order_id = o.id'
      : hasCompensations ? 'LEFT JOIN compensations p ON p.order_id = o.id' : '';
    const liabilityColumns = version >= 9 ? shortfallOrderColumns : 'l.reason AS liability';
    const liabilityTable = version >= 9 ? shortfallOrderTable : '';
    const frontierColumn = version >= 6 ? ', f.publication_state AS fusePublicationState' : '';
    const frontierTable = version >= 6 ? 'LEFT JOIN fuse_frontiers f ON f.order_id = o.id' : '';
    const cancelFrontierColumn = version >= 7 ? ', cf.publication_state AS cancelPublicationState' : '';
    const cancelFrontierTable = version >= 7 ? 'LEFT JOIN cancel_frontiers cf ON cf.order_id = o.id' : '';
    const receiveColumns = version >= 8
      ? ', rr.receive_id AS receiveIntentId, rr.return_id AS returnSendId, rf.publication_state AS receivePublicationState'
      : '';
    const receiveTables = version >= 8
      ? 'LEFT JOIN return_receives rr ON rr.order_id = o.id LEFT JOIN receive_frontiers rf ON rf.order_id = o.id'
      : '';
    const taskPriceColumn = version >= 11 ? ', tp.evidence AS taskPriceEvidence' : '';
    const taskPriceTable = version >= 11 ? taskPriceOrderTable : '';
    const buyerReceiveColumn = version >= 12 ? `, ${buyerReceiveOrderColumns}` : '';
    const buyerReceiveTable = version >= 12 ? buyerReceiveOrderTable : '';
    const settlementFields = version >= 14 ? `, ${settlementColumns}` : '';
    const returnedField = version >= 28 ? `, ${returnedColumn}` : '';
    // An older file has no such record yet.
    const finalFuseColumn = `, ${version >= 32 ? 'EXISTS (SELECT 1 FROM final_fuses ff WHERE ff.order_id = o.id)' : '0'} AS finalFuse`;
    const canceledColumn = version >= 20 ? ', ci.order_id IS NOT NULL AS invoiceCanceled' : '';
    const canceledTable = version >= 20 ? 'LEFT JOIN canceled_invoices ci ON ci.order_id = o.id' : '';
    const rows = db.prepare(`
      SELECT ${orderColumns}${settlementFields}${returnedField}, ${quotedHeight} AS minEligibleHeight, ${cancelColumn} AS cancelId
        , ${liabilityColumns} ${compensationColumns} ${frontierColumn} ${cancelFrontierColumn} ${receiveColumns} ${taskPriceColumn} ${buyerReceiveColumn} ${canceledColumn} ${finalFuseColumn}
      ${orderTables} ${cancelTable} ${liabilityTable} ${compensationTable} ${frontierTable} ${cancelFrontierTable} ${receiveTables} ${taskPriceTable}
      ${buyerReceiveTable} ${canceledTable}
      ORDER BY o.id
    `).iterate();
    for (const { invoiceCanceled = 0, ...row } of rows) {
      if (includePending && row.settledAt === null && !invoiceCanceled) openInvoices.push(fixtureId(row.orderId, 'orderId'));
      const current = reconciliationStage(row);
      stages[current.stage] += 1;
      compensatedMsat += BigInt(row.returnedMsat ?? 0);
      if (row.job === 'delivered' && row.liability === null && (row.paidMsat ?? 0) > row.amountMsat) {
        keptCount += 1;
        keptMsat += BigInt(row.paidMsat - row.amountMsat);
      }
      if (isPaidOut(row)) {
        compensatedCount += 1;
        compensatedMsat += BigInt(owedMsat(row));
      } else if (row.liability !== null) {
        outstandingCount += 1;
        outstandingMsat += BigInt(owedMsat(row));
      }
      if (row.inventory === 'committed' && ((row.cancelId !== null && row.returnId === null) ||
          (row.job === 'unresolved' && row.shortfallHeight == null))) providerHeld = true;
      if (includePending && pendingStages.has(current.stage)) {
        pending.push({ orderId: fixtureId(row.orderId, 'orderId'), ...current });
      }
      if (selected.has(row.orderId)) selected.set(row.orderId, reconciliationOrder(row, current));
    }
    for (const [id, order] of selected) {
      if (!order) continue;
      if (observationReaders && version >= 10) {
        order.observationAgreements = db.prepare(`
          SELECT step, receipt FROM observation_agreements WHERE order_id = ? ORDER BY step
        `).all(id).map(({ step, receipt }) => ({ step, ...JSON.parse(receipt) }));
      }
      const approval = version >= 18 ? db.prepare('SELECT approval_id FROM settlement_approvals WHERE order_id = ?').get(id) : null;
      if (approval) order.timeApprovalId = approval.approval_id;
      const superseded = version >= 16 ? readSupersededOperations(db, id) : [];
      if (superseded.length > 0) order.supersededOperations = superseded;
      const failedPayouts = version >= 22 ? readFailedPayouts(db, id) : [];
      if (failedPayouts.length > 0) order.failedPayouts = failedPayouts;
      const partialPayouts = version >= 28 ? readPartialPayouts(db, id) : [];
      if (partialPayouts.length > 0) order.partialPayouts = partialPayouts;
      const laterPayments = version >= 28 ? readLaterPayments(db, id) : [];
      if (laterPayments.length > 0) order.laterPayments = laterPayments;
      if (order.buyerReceiveTask) {
        const receipt = readBuyerReceiveReceipt(db, id);
        if (receipt) order.buyerReceiveReceipt = receipt;
      }
    }
    const openRefunds = version >= 30 ? db.prepare(`
      SELECT order_id AS orderId, payout_id AS payoutId FROM compensations WHERE receipt_id IS NULL
      UNION ALL SELECT order_id, payout_id FROM shortfall_compensations WHERE receipt_id IS NULL
      UNION ALL SELECT order_id, payout_id FROM later_payments WHERE receipt_id IS NULL AND payout_id IS NOT NULL
      ORDER BY 1, 2
    `).all().map((row) => ({ orderId: fixtureId(row.orderId, 'orderId'), payoutId: fixtureId(row.payoutId, 'payoutId') })) : [];
    const laterPayments = [];
    const later = version >= 28 ? db.prepare(`
      SELECT order_id AS orderId, amount_msat AS amountMsat, payout_id AS payoutId, receipt_id AS receiptId
      FROM later_payments ORDER BY order_id, number
    `).all() : [];
    for (const { orderId: id, amountMsat, payoutId, receiptId } of later) {
      if (receiptId === null) {
        outstandingCount += 1;
        outstandingMsat += BigInt(amountMsat);
        laterPayments.push({
          orderId: fixtureId(id, 'orderId'), stage: payoutId === null ? 'payment-liability' : 'compensation-unresolved', amountMsat,
        });
      } else {
        compensatedCount += 1;
        compensatedMsat += BigInt(amountMsat);
      }
    }
    if (version >= 28) {
      const { total } = db.prepare('SELECT COALESCE(sum(collected_msat), 0) AS total FROM partial_payouts WHERE later_payment = 1').get();
      compensatedMsat += BigInt(total);
    }
    db.exec('COMMIT');
    const report = {
      schemaVersion: version, inventory, stages,
      paymentLiabilities: { count: outstandingCount, amountMsat: outstandingMsat.toString() },
    };
    if (hasCompensations) report.compensationPaid = { count: compensatedCount, amountMsat: compensatedMsat.toString() };
    if (serializeProviderAccount) {
      report.providerAccount = { status: providerHeld ? 'held' : 'idle' };
    }
    if (minRefundMsat > 0) report.keptExcess = { count: keptCount, amountMsat: keptMsat.toString() };
    if (includePending) Object.assign(report, { pending, openInvoices, ...(version >= 28 ? { laterPayments } : {}) });
    // Every refund whose outcome is not known, so that a new process knows which ones to look at.
    if (includePending && version >= 30) report.openRefunds = openRefunds;
    if (orderId !== undefined) report.order = selected.get(orderId);
    if (orderIds !== undefined) report.orders = requested.map((id) => selected.get(id));
    return report;
  } finally {
    db.close();
  }
}
