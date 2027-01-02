// @ts-nocheck

import { calculateDocumentTotalsInCurrency } from '../lib/documentCurrency'
import {
  buildPaymentMethodSnapshotFromEntity,
  buildShippingMethodSnapshotFromEntity,
  sanitizeDocumentCommandInput,
  sanitizeMethodSnapshot,
  sanitizeProviderAdjustmentMetadata,
} from '../lib/providers/sanitization'

import { randomUUID } from "crypto";
import { enforceSalesDocumentWorkflowPolicy, isSalesDocumentWorkflowGuardEnabled, withSalesDocumentWorkflowTransaction } from "../lib/documentWorkflowPolicy";
import { isDeepStrictEqual } from "node:util";
import { asValue } from "awilix";
import { z } from "zod";
import { registerCommand } from "@open-mercato/shared/lib/commands";
import type {
  CommandHandler,
  CommandReplayAuthorizationArgs,
  CommandRuntimeContext,
  CommandUndoLogEntry,
  ReplayRbacService,
} from "@open-mercato/shared/lib/commands";
import { withAtomicFlush } from "@open-mercato/shared/lib/commands/flush";
import {
  buildChanges,
  emitCrudSideEffects,
  emitCrudUndoSideEffects,
  flushCrudSideEffects,
  requireId,
  type CrudEventsConfig,
} from "@open-mercato/shared/lib/commands/helpers";
import { LockMode } from "@mikro-orm/core";
import type { EntityManager } from "@mikro-orm/postgresql";
import { deferAfterTransactionCommit } from "@open-mercato/shared/lib/db/afterCommit";
import type { EventBus } from "@open-mercato/events";
import type { DataEngine } from "@open-mercato/shared/lib/data/engine";
import { CrudHttpError, badRequest, forbidden, notFound } from "@open-mercato/shared/lib/crud/errors";
import {
  deriveResourceFromCommandId,
  invalidateCrudCache,
} from "@open-mercato/shared/lib/crud/cache";
import { resolveTranslations } from "@open-mercato/shared/lib/i18n/server";
import type { RbacService } from "@open-mercato/core/modules/auth/services/rbacService";
import { resolveNotificationService } from "../../notifications/lib/notificationService";
import { buildFeatureNotificationFromType } from "../../notifications/lib/notificationBuilder";
import { setRecordCustomFields } from "@open-mercato/core/modules/entities/lib/helpers";
import { sanitizeCustomFieldHtmlRichTextValuesServer } from "@open-mercato/core/modules/entities/lib/htmlRichTextSanitizer";
import { buildCustomFieldResetMap } from "@open-mercato/shared/lib/commands/customFieldSnapshots";
import { loadCustomFieldValues } from "@open-mercato/shared/lib/crud/custom-fields";
import {
  normalizeCustomFieldResponse,
  normalizeCustomFieldValues,
} from "@open-mercato/shared/lib/custom-fields/normalize";
import { E } from "#generated/entities.ids.generated";
import { findWithDecryption, findOneWithDecryption } from "@open-mercato/shared/lib/encryption/find";
import {
  SalesQuote,
  SalesDocumentCreationKey,
  SalesQuoteLine,
  SalesQuoteAdjustment,
  SalesOrder,
  SalesOrderLine,
  SalesOrderAdjustment,
  SalesShipment,
  SalesShipmentItem,
  SalesPayment,
  SalesPaymentAllocation,
  SalesInvoice,
  SalesInvoiceLine,
  SalesCreditMemo,
  SalesCreditMemoLine,
  SalesDocumentAddress,
  SalesNote,
  SalesChannel,
  SalesShippingMethod,
  SalesDeliveryWindow,
  SalesPaymentMethod,
  SalesDocumentTag,
  SalesDocumentTagAssignment,
  SalesReturn,
  SalesQuoteRecurrence,
  type SalesLineKind,
  type SalesAdjustmentKind,
  type SalesSettings,
} from "../data/entities";
import type {
  CatalogReferenceReader,
  CatalogUnitConversion,
} from "@open-mercato/core/modules/catalog/services/catalogReferenceReader";
import { moneyFromColumns, moneyToColumns } from "@open-mercato/shared/lib/db/moneyColumns";
import { createMoney, resolveCurrency, resolveMoney, restoreMoney, snapshotMoney, type Currency, type MoneySnapshot } from "@open-mercato/shared/lib/money";
import {
  applyOmnibusSnapshotsToLines,
  type OmnibusSnapshotTarget,
  type OmnibusSourceLine,
} from "../lib/omnibusSnapshot";
import { Dictionary, DictionaryEntry } from "../../dictionaries/data/entities";
import { CustomFieldValue } from "@open-mercato/core/modules/entities/data/entities";
import type { CustomerReferenceReader } from "@open-mercato/core/modules/customers/services/customerReferenceReader";
import {
  enforceAdjustmentSign,
  validateReturnAdjustmentWithinRemaining,
  RETURN_ADJUSTMENT_EXCEEDS_REMAINING_GROSS_MESSAGE,
  RETURN_ADJUSTMENT_EXCEEDS_REMAINING_NET_MESSAGE,
  quoteCreateSchema,
  quoteLineCreateSchema,
  quoteLineUpdateSchema,
  quoteAdjustmentCreateSchema,
  orderCreateSchema,
  ORDER_PAYMENT_LEDGER_WARNING_CODE,
  resolveSuppliedOrderPaymentLedgerFields,
  amountsModeSchema,
  documentCreationKeyRetireSchema,
  type DocumentCreationKeyRetireInput,
  orderLineCreateSchema,
  orderLineUpdateSchema,
  orderLineBulkUpsertSchema,
  orderHeaderTotalsSchema,
  primaryAddressCustomFields,
  orderAdjustmentCreateSchema,
  invoiceCreateSchema,
  invoiceCreateInputSchema,
  invoiceUpdateSchema,
  invoiceUpdateInputSchema,
  creditMemoCreateSchema,
  creditMemoUpdateSchema,
  customerSnapshotSchema,
  recurrenceInputSchema,
  type QuoteCreateInput,
  type QuoteCreateCommandInput,
  type QuoteApprovalClaim,
  type QuoteLineCreateInput,
  type QuoteAdjustmentCreateInput,
  type OrderCreateInput,
  type OrderPaymentLedgerWarning,
  type OrderLineCreateInput,
  type OrderAdjustmentCreateInput,
  type InvoiceCreateInput,
  type InvoiceLineInput,
  type CreditMemoCreateInput,
} from "../data/validators";
import {
  ensureOrganizationScope,
  ensureTenantScope,
  extractUndoPayload,
  toNumericString,
  exactAmountString,
  reconcileLinePersistedTotals,
  deriveExactLineNetFromGross,
  resolveOrderPaymentTotals,
  enforceSalesDocumentOptimisticLock,
  lockSalesDocumentRow,
  INVOICE_LINES_HELD_BY_PAYMENT_CODE,
  SALES_RESOURCE_KIND_CREDIT_MEMO,
  SALES_RESOURCE_KIND_INVOICE,
  SALES_RESOURCE_KIND_ORDER,
  SALES_RESOURCE_KIND_QUOTE,
} from "./shared";
import {
  buildShipmentSnapshots,
  restoreShipmentSnapshot,
  type ShipmentSnapshot,
} from "./shipments";
import {
  buildPaymentSnapshots,
  restorePaymentSnapshot,
  type PaymentSnapshot,
} from "./payments";
import { resolveConvertedOrderFeeTotals } from "../lib/convertedOrderTotals";
import { retireOrderPaymentOperationKeys } from "../lib/paymentOperationKeys";
import {
  documentCreationKeyConflictError,
  answerRecordedDocumentCreationKey,
  findDocumentCreationKey,
  isDocumentCreationKeyViolation,
  markDocumentCreationKeysRemoved,
  recordDocumentCreationKey,
  restoreDocumentCreationKey,
} from "../lib/paymentOperationKeys";
import {
  findOrderRecurrenceRow,
  hasRecurringPeriods,
  loadOrderRecurrenceSnapshot,
  loadQuoteRecurrenceSnapshot,
  orderRecurrenceChanges,
  persistOrderRecurrence,
  restoreOrderRecurrence,
  retireOrderRecurrence,
  restoreQuoteRecurrence,
  sameRecurrenceState,
  schedulesEqual,
  writeOrderRecurrence,
  writeQuoteRecurrence,
  type OrderRecurrenceSnapshot,
  type QuoteRecurrenceSnapshot,
} from "../lib/recurrenceStore";
import {
  assertOrderRecurrenceUnlocked,
  assertRecurringOrderDeletable,
  assertRecurringOrderStatusAllowed,
  assertRecurringQuoteConvertible,
} from "../lib/recurringOrderGuard";
import { resequenceLinesForUpsert } from "../lib/lineOrdering";
import type { SalesCalculationService } from "../services/salesCalculationService";
import {
  DEFAULT_AMOUNT_DECIMAL_PLACES,
  FX_DECIMAL_PLACES,
  absDecimal,
  addDecimals,
  countDecimalPlaces,
  decimalToNumber,
  decimalToString,
  decimalsEqual,
  divideDecimals,
  isZeroDecimal,
  maxDecimal,
  multiplyDecimals,
  parseDecimal,
  resolveExactDecimal,
  roundDecimal,
  subtractDecimals,
  toDecimal,
  withExactAmounts,
  withExactListAmounts,
  type WithExactAmounts,
} from "@open-mercato/shared/lib/decimal";
import { resolveCurrencyAmountDecimalPlaces } from "@open-mercato/shared/lib/currencyPrecision";
import type { TaxCalculationService } from "../services/taxCalculationService";
import type {
  PaymentMethodContext,
  ShippingMethodContext,
} from "../lib/providers";
import {
  type SalesAmountsMode,
  type SalesLineSnapshot,
  type SalesLineUomSnapshot,
  type SalesAdjustmentDraft,
  type SalesDocumentAmounts,
  type SalesLineCalculationResult,
  type SalesDocumentCalculationResult,
} from "../lib/types";
import {
  mapOrderLineEntityToSnapshot,
  mapQuoteLineEntityToSnapshot,
  resolveUpsertDiscountFields,
  resolveUpsertTotalsOrigin,
  resolveUpsertCalculatedAmounts,
  type SalesPersistedLineSnapshot,
} from "../lib/lineSnapshots";
import { assertLineReferencesConsistent } from "../lib/lineReferences";
import {
  buildLineUomInput,
  canConvertLineUnitPrices,
  isCarriedOverLineUnit,
  normalizeWithCarriedUnitFallback,
} from "../lib/lineUomInput";
import {
  assertLineServicesExistInScope,
  changedLineServiceReference,
  type LineServiceReference,
} from "../lib/serviceReferences";
import {
  assertAmountsModeUnsupportedOnQuote,
  assertExternalHeaderComplete,
  assertExternalLineComplete,
  assertUniformAmountsMode,
  buildExternalHeaderTotals,
  hasAnySuppliedHeaderTotal,
  readPersistedHeaderTotals,
  refuseOnExternalOrder,
  requireOrderTotalsForExternalWrite,
} from "../lib/externalAmounts";
import { deriveGrossUnitPriceForDiscountedLine, EXTERNAL_HEADER_FIELDS, isExternalAmountsMode } from "../lib/calculations";
import { loadShippedQuantityByLine } from "../lib/shipments/snapshots";
import { requireSalesStatusValue, resolveDictionaryEntryValue, resolveSalesStatusValue } from "../lib/dictionaries";
import { assertOrderCanBeCancelled, assertOrderCancellationSnapshot, isCancelledOrderStatus } from "../lib/orderCancellationGuard";
import {
  applyOrderStatusTransitionState,
  emitOrderCancelledReplay,
  emitOrderDeletedEvent,
  emitOrderLifecycleEventsForTransition,
  notifyStaffOfCreatedOrder,
} from "../lib/orderLifecycleEvents";
import type { CacheStrategy } from "@open-mercato/cache";
import { resolveStatusEntryIdByValue } from "../lib/statusHelpers";
import {
  ADJUSTMENT_EXACT_AMOUNT_FIELDS,
  DOCUMENT_TOTAL_EXACT_AMOUNT_FIELDS,
  LINE_EXACT_AMOUNT_FIELDS,
} from "../lib/exactAmountFields";
import { SalesDocumentNumberGenerator } from "../services/salesDocumentNumberGenerator";
import { ensureDocumentNumberEditPermission } from "../lib/documentNumberPermissions";
import type { SalesDocumentNumberKind } from "../lib/documentNumberTokens";
import { loadSalesSettings } from "./settings";
import {
  hasPrimaryAddressCustomEdit,
  readPrimaryAddressValues,
  resolvePrimaryAddressValues,
  sealPrimaryAddressValues,
} from "../lib/addressCustomValues";
import { readAddressCustomValues, sealAddressCustomValues } from "@open-mercato/core/modules/entities/lib/addressCustomFields";
import { notificationTypes } from "../notifications";
import {
  isValidReferenceUnitCode,
  type ReferenceUnitCode,
  canonicalizeUnitCode,
  toUnitLookupKey,
} from "@open-mercato/shared/lib/units/unitCodes";
import type { AuthContext } from "@open-mercato/shared/lib/auth/server";
import type { TranslateWithFallbackFn } from "@open-mercato/shared/lib/i18n/translate";
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  buildQuoteApprovalRequirement,
  createQuoteApprovalLookup,
  readTrustedQuoteApprovalClaim,
} from "../lib/publicQuoteTenantScope";

const logger = createLogger('sales')
const documentCreateReplay = Symbol('sales.documentCreateReplay');
const documentCreateLineIds = new WeakMap<object, string[]>();
type DocumentCreateReplay = {
  id: string;
  documentNumber: string;
  tenantId: string;
  organizationId: string;
  lines: Array<{ id: string; snapshot: OmnibusSnapshotTarget }>;
  approvalRequirement?: Record<string, unknown> | null;
};
type DocumentCreateReplayContext = CommandRuntimeContext & {
  [documentCreateReplay]?: DocumentCreateReplay;
};

function readDocumentCreateReplay(ctx: CommandRuntimeContext, scope: { tenantId: string; organizationId: string }) {
  const replay = (ctx as DocumentCreateReplayContext)[documentCreateReplay];
  if (replay && (replay.tenantId !== scope.tenantId || replay.organizationId !== scope.organizationId)) {
    throw badRequest("[internal] sales document redo scope mismatch");
  }
  return replay;
}

type DocumentCreationKeyLookup = { tenantId: string; organizationId: string; creationKey: string };

/** A shortcut only: the ledger insert in the document's own transaction is the guard. */
async function findRecordedDocumentCreation(
  ctx: CommandRuntimeContext,
  lookup: DocumentCreationKeyLookup,
  documentKind: "order" | "quote",
): Promise<string | null> {
  const fresh = (ctx.container.resolve("em") as EntityManager).fork();
  const recorded = await findDocumentCreationKey(fresh, lookup, { disableIdentityMap: true });
  return recorded ? answerRecordedDocumentCreationKey(recorded, documentKind) : null;
}

async function writeDocumentCreationKey(
  em: EntityManager,
  lookup: DocumentCreationKeyLookup,
  document: { kind: "order" | "quote"; id: string },
  replayed: boolean,
): Promise<void> {
  await em.flush();
  const scope = { tenantId: lookup.tenantId, organizationId: lookup.organizationId };
  if (replayed) {
    await restoreDocumentCreationKey(em, { ...scope, documentKind: document.kind, documentId: document.id });
    return;
  }
  await recordDocumentCreationKey(em, { ...lookup, documentKind: document.kind, documentId: document.id });
}

/**
 * A create that lost the ledger insert to a concurrent create with the same key has
 * rolled back in full; it answers from the ledger row the winner committed.
 */
async function runKeyedDocumentCreate(
  ctx: CommandRuntimeContext,
  creationKey: DocumentCreationKeyLookup | null,
  replayed: boolean,
  documentKind: "order" | "quote",
  write: () => Promise<void>,
): Promise<string | null> {
  try {
    await write();
    return null;
  } catch (err) {
    if (!creationKey || replayed || !isDocumentCreationKeyViolation(err)) throw err;
    const recordedId = await findRecordedDocumentCreation(ctx, creationKey, documentKind);
    if (!recordedId) throw err;
    return recordedId;
  }
}

function buildDocumentCreateReplay(
  document: { id: string; tenantId: string; organizationId: string },
  documentNumber: string,
  lines: OrderGraphSnapshot['lines'],
  inputLines: Array<Partial<OrderLineCreateInput>>,
  lineIds?: string[],
): DocumentCreateReplay {
  if (lines.length !== inputLines.length || (lineIds !== undefined && (!Array.isArray(lineIds) || lineIds.length !== lines.length))) {
    throw badRequest("[internal] sales document redo line count mismatch");
  }
  const uuid = z.string().uuid();
  const validIds = (ids: string[]) => ids.every((id) => uuid.safeParse(id).success)
    && new Set(ids.map((id) => id.toLowerCase())).size === ids.length;
  if (!validIds(lines.map((line) => line.id)) || (lineIds && !validIds(lineIds))) {
    throw badRequest("[internal] sales document redo line unavailable");
  }
  if (lineIds) {
    const byId = new Map(lines.map((line) => [line.id.toLowerCase(), line]));
    const replayLines = lineIds.map((id) => {
      const line = byId.get(id.toLowerCase());
      if (!line) throw badRequest("[internal] sales document redo line unavailable");
      return { id: line.id, snapshot: snapshotForReplay(line) };
    });
    return { id: document.id, documentNumber, tenantId: document.tenantId, organizationId: document.organizationId, lines: replayLines };
  }
  const orderedLines = [...lines].sort((left, right) => left.id.localeCompare(right.id));
  const snapshots = orderedLines.map(snapshotForReplay);
  const candidates = inputLines.map((inputLine, index) => {
    const positions = orderedLines.flatMap((line, rowIndex) => line.lineNumber === (inputLine.lineNumber ?? index + 1) ? [rowIndex] : []);
    if (positions.length <= 1) return positions;
    const fields = ['kind', 'statusEntryId', 'productId', 'productVariantId', 'name', 'description', 'comment', 'quantityUnit', 'currencyCode', 'promotionCode', 'customFieldSetId', 'configuration', 'promotionSnapshot', 'metadata', 'customFields'] as const;
    const amounts = ['quantity', 'unitPriceNet', 'unitPriceGross', 'discountPercent', 'taxRate'] as const;
    const exactInput = inputLine as Partial<OrderLineCreateInput> & Record<string, unknown>;
    return positions.filter((rowIndex) => {
      const line = orderedLines[rowIndex];
      return fields.every((field) => inputLine[field] === undefined || (field === 'quantityUnit'
        ? canonicalizeUnitCode(inputLine[field]) === canonicalizeUnitCode(line[field])
        : isDeepStrictEqual(inputLine[field], line[field])))
        && amounts.every((field) => inputLine[field] === undefined || decimalsEqual(resolveExactDecimal(exactInput[`${field}Exact`], inputLine[field]), line[field]));
    });
  });
  const assignment = matchDocumentCreateReplayLines(candidates, snapshots);
  const replayLines = assignment.map((rowIndex) => ({ id: orderedLines[rowIndex].id, snapshot: snapshots[rowIndex] }));
  return { id: document.id, documentNumber, tenantId: document.tenantId, organizationId: document.organizationId, lines: replayLines };
}

function matchDocumentCreateReplayLines(candidates: number[][], snapshots: OmnibusSnapshotTarget[]): number[] {
  const rowForInput = Array<number>(candidates.length).fill(-1);
  const inputForRow = Array<number>(snapshots.length).fill(-1);
  for (let inputIndex = 0; inputIndex < candidates.length; inputIndex += 1) {
    const predecessorInputForRow = Array<number>(snapshots.length).fill(-1);
    const pending = [inputIndex];
    let availableRow = -1;
    for (let cursor = 0; cursor < pending.length && availableRow < 0; cursor += 1) {
      const currentInput = pending[cursor];
      for (const rowIndex of candidates[currentInput]) {
        if (predecessorInputForRow[rowIndex] >= 0) continue;
        predecessorInputForRow[rowIndex] = currentInput;
        if (inputForRow[rowIndex] < 0) {
          availableRow = rowIndex;
          break;
        }
        pending.push(inputForRow[rowIndex]);
      }
    }
    if (availableRow < 0) throw badRequest("[internal] sales document redo line unavailable");
    while (availableRow >= 0) {
      const matchedInput = predecessorInputForRow[availableRow];
      const previousRow = rowForInput[matchedInput];
      rowForInput[matchedInput] = availableRow;
      inputForRow[availableRow] = matchedInput;
      availableRow = previousRow;
    }
  }
  const predecessors = candidates.map(() => [] as number[]);
  candidates.forEach((rows, inputIndex) => {
    for (const rowIndex of rows) predecessors[inputForRow[rowIndex]].push(inputIndex);
  });
  candidates.forEach((rows, inputIndex) => {
    const snapshot = snapshots[rowForInput[inputIndex]];
    const differentRows = rows.filter((rowIndex) => !isDeepStrictEqual(snapshots[rowIndex], snapshot));
    if (!differentRows.length) return;
    const nextInput = replayAlternatingPaths(predecessors, inputIndex);
    if (differentRows.some((rowIndex) => nextInput[inputForRow[rowIndex]] >= 0)) {
      throw badRequest("[internal] sales document redo line correspondence is ambiguous");
    }
  });
  for (let inputIndex = 0; inputIndex < candidates.length; inputIndex += 1) {
    const earlierRows = candidates[inputIndex].filter((rowIndex) => rowIndex < rowForInput[inputIndex] && inputForRow[rowIndex] >= inputIndex);
    if (!earlierRows.length) continue;
    const remainingPredecessors = candidates.map(() => [] as number[]);
    for (let remainingInput = inputIndex; remainingInput < candidates.length; remainingInput += 1) {
      for (const rowIndex of candidates[remainingInput]) {
        if (inputForRow[rowIndex] >= inputIndex) remainingPredecessors[inputForRow[rowIndex]].push(remainingInput);
      }
    }
    const nextInput = replayAlternatingPaths(remainingPredecessors, inputIndex);
    const earlierRow = earlierRows.find((rowIndex) => nextInput[inputForRow[rowIndex]] >= 0);
    if (earlierRow === undefined) continue;
    const updates = [{ inputIndex, rowIndex: earlierRow }];
    for (let displacedInput = inputForRow[earlierRow]; displacedInput !== inputIndex; displacedInput = nextInput[displacedInput]) {
      updates.push({ inputIndex: displacedInput, rowIndex: rowForInput[nextInput[displacedInput]] });
    }
    for (const update of updates) {
      rowForInput[update.inputIndex] = update.rowIndex;
      inputForRow[update.rowIndex] = update.inputIndex;
    }
  }
  return rowForInput;
}

function replayAlternatingPaths(predecessors: number[][], inputIndex: number): number[] {
  const nextInput = Array<number>(predecessors.length).fill(-1);
  nextInput[inputIndex] = inputIndex;
  const pending = [inputIndex];
  for (let cursor = 0; cursor < pending.length; cursor += 1) {
    for (const predecessor of predecessors[pending[cursor]]) {
      if (nextInput[predecessor] >= 0) continue;
      nextInput[predecessor] = pending[cursor];
      pending.push(predecessor);
    }
  }
  return nextInput;
}

const omnibusReplaySnapshots = Symbol('sales.omnibusReplaySnapshots');
type OmnibusReplayContext = CommandRuntimeContext & {
  [omnibusReplaySnapshots]?: Map<string, OmnibusSnapshotTarget>;
};

function readOmnibusReplaySnapshots(ctx: CommandRuntimeContext) {
  return (ctx as OmnibusReplayContext)[omnibusReplaySnapshots];
}

function replayLineInput<TInput extends { body?: Record<string, unknown> }>(input: TInput, body: Record<string, unknown>): TInput {
  const replayInput = { ...input, body };
  if (lockedGraphWriteInputs.has(input)) markLockedGraphWrite(replayInput);
  return replayInput;
}

async function normalizeLoggedOmnibusLines<T extends { currencyCode: string; omnibusReferenceNet?: MoneySnapshot | null; omnibusReferenceGross?: MoneySnapshot | null }>(
  ctx: CommandRuntimeContext,
  scope: { tenantId: string; organizationId: string; currencyCode: string },
  lines: T[],
): Promise<T[]> {
  const { tenantId, organizationId } = scope;
  const currencies = new Map<string, Currency>();
  const normalized: T[] = [];
  for (const line of lines) {
    const net: unknown = line.omnibusReferenceNet;
    const gross: unknown = line.omnibusReferenceGross;
    if (typeof net !== "string" && typeof gross !== "string") {
      normalized.push(line);
      continue;
    }
    ensureTenantScope(ctx, tenantId);
    ensureOrganizationScope(ctx, organizationId);
    const code = line.currencyCode || scope.currencyCode;
    let currency = currencies.get(code);
    if (!currency) {
      currency = await resolveCurrency(ctx.container, { tenantId, organizationId, code });
      currencies.set(code, currency);
    }
    normalized.push({
      ...line,
      omnibusReferenceNet: typeof net === "string" ? snapshotMoney(createMoney(net, currency)) : line.omnibusReferenceNet,
      omnibusReferenceGross: typeof gross === "string" ? snapshotMoney(createMoney(gross, currency)) : line.omnibusReferenceGross,
    });
  }
  return normalized;
}

function snapshotForReplay(line: OrderGraphSnapshot['lines'][number]): OmnibusSnapshotTarget {
  return {
    omnibusReferenceNet: line.omnibusReferenceNet ? moneyToColumns(restoreMoney(line.omnibusReferenceNet)) : null,
    omnibusReferenceGross: line.omnibusReferenceGross ? moneyToColumns(restoreMoney(line.omnibusReferenceGross)) : null,
    omnibusPromotionAnchorAt: line.omnibusPromotionAnchorAt ? new Date(line.omnibusPromotionAnchorAt) : null,
    omnibusApplicabilityReason: line.omnibusApplicabilityReason ?? null,
    isPersonalized: line.isPersonalized ?? null,
    personalizationReason: line.personalizationReason ?? null,
  };
}

let warnedDeprecatedOrderPaymentLedgerInput = false

// CRUD events configuration for workflow triggers
const orderCrudEvents: CrudEventsConfig<SalesOrder> = {
  module: "sales",
  entity: "order",
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
    userId: ctx.actorUserId ?? null,
  }),
};

const quoteCrudEvents: CrudEventsConfig<SalesQuote> = {
  module: "sales",
  entity: "quote",
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
    userId: ctx.actorUserId ?? null,
  }),
};

type DocumentAddressSnapshot = {
  id: string;
  organizationId: string;
  tenantId: string;
  documentId: string;
  documentKind: "order" | "quote";
  customerAddressId: string | null;
  addressCustomValues?: Record<string, unknown>;
  name: string | null;
  purpose: string | null;
  companyName: string | null;
  addressLine1: string;
  addressLine2: string | null;
  city: string | null;
  region: string | null;
  postalCode: string | null;
  country: string | null;
  buildingNumber: string | null;
  flatNumber: string | null;
  latitude: number | null;
  longitude: number | null;
};

type NoteSnapshot = {
  id: string;
  organizationId: string;
  tenantId: string;
  contextType: "order" | "quote";
  contextId: string;
  orderId: string | null;
  quoteId: string | null;
  body: string;
  authorUserId: string | null;
  appearanceIcon: string | null;
  appearanceColor: string | null;
};

type TagAssignmentSnapshot = {
  id: string;
  tagId: string;
  organizationId: string;
  tenantId: string;
  documentId: string;
  documentKind: "order" | "quote";
};

type QuoteGraphSnapshot = {
  quote: {
    id: string;
    organizationId: string;
    tenantId: string;
    quoteNumber: string;
    externalReference?: string | null;
    customerReference?: string | null;
    statusEntryId: string | null;
    status: string | null;
    customerEntityId: string | null;
    customerContactId: string | null;
    customerSnapshot: Record<string, unknown> | null;
    billingAddressId: string | null;
    shippingAddressId: string | null;
    billingAddressSnapshot: Record<string, unknown> | null;
    shippingAddressSnapshot: Record<string, unknown> | null;
    addressCustomValues?: NonNullable<ReturnType<typeof readPrimaryAddressValues>>;
    currencyCode: string;
    validFrom: string | null;
    validUntil: string | null;
    comments: string | null;
    taxInfo: Record<string, unknown> | null;
    shippingMethodId: string | null;
    shippingMethodCode: string | null;
    deliveryWindowId: string | null;
    deliveryWindowCode: string | null;
    paymentMethodId: string | null;
    paymentMethodCode: string | null;
    channelId: string | null;
    shippingMethodSnapshot: Record<string, unknown> | null;
    deliveryWindowSnapshot: Record<string, unknown> | null;
    paymentMethodSnapshot: Record<string, unknown> | null;
    metadata: Record<string, unknown> | null;
    approvalRequirement?: Record<string, unknown> | null;
    customFieldSetId: string | null;
    customFields: Record<string, unknown> | null;
    subtotalNetAmount: string;
    subtotalGrossAmount: string;
    discountTotalAmount: string;
    taxTotalAmount: string;
    grandTotalNetAmount: string;
    grandTotalGrossAmount: string;
    totalsSnapshot: Record<string, unknown> | null;
    lineItemCount: number;
  };
  lines: QuoteLineSnapshot[];
  adjustments: QuoteAdjustmentSnapshot[];
  addresses: DocumentAddressSnapshot[];
  notes: NoteSnapshot[];
  tags: TagAssignmentSnapshot[];
  recurrence?: QuoteRecurrenceSnapshot | null;
};

type QuoteLineSnapshot = {
  id: string;
  lineNumber: number;
  kind: string;
  statusEntryId: string | null;
  status: string | null;
  productId: string | null;
  productVariantId: string | null;
  serviceId: string | null;
  catalogSnapshot: Record<string, unknown> | null;
  name: string | null;
  description: string | null;
  comment: string | null;
  quantity: string;
  quantityUnit: string | null;
  normalizedQuantity: string;
  normalizedUnit: string | null;
  uomSnapshot: SalesLineUomSnapshot | null;
  currencyCode: string;
  unitPriceNet: string;
  unitPriceGross: string;
  discountAmount: string;
  discountPercent: string;
  taxRate: string;
  taxAmount: string;
  totalNetAmount: string;
  totalGrossAmount: string;
  configuration: Record<string, unknown> | null;
  promotionCode: string | null;
  promotionSnapshot: Record<string, unknown> | null;
  metadata: Record<string, unknown> | null;
  customFieldSetId: string | null;
  customFields: Record<string, unknown> | null;
  omnibusReferenceNet?: MoneySnapshot | null;
  omnibusReferenceGross?: MoneySnapshot | null;
  omnibusPromotionAnchorAt: string | null;
  omnibusApplicabilityReason: string | null;
  isPersonalized: boolean | null;
  personalizationReason: string | null;
};

type QuoteAdjustmentSnapshot = {
  id: string;
  scope: "order" | "line";
  kind: string;
  code: string | null;
  label: string | null;
  calculatorKey: string | null;
  promotionId: string | null;
  rate: string;
  amountNet: string;
  amountGross: string;
  currencyCode: string | null;
  metadata: Record<string, unknown> | null;
  position: number;
  quoteLineId: string | null;
  customFields: Record<string, unknown> | null;
};

type OrderGraphSnapshot = {
  order: {
    id: string;
    updatedAt?: string;
    organizationId: string;
    tenantId: string;
    orderNumber: string;
    externalReference?: string | null;
    customerReference?: string | null;
    statusEntryId: string | null;
    status: string | null;
    fulfillmentStatusEntryId: string | null;
    fulfillmentStatus: string | null;
    paymentStatusEntryId: string | null;
    paymentStatus: string | null;
    customerEntityId: string | null;
    customerContactId: string | null;
    customerSnapshot: Record<string, unknown> | null;
    billingAddressId: string | null;
    shippingAddressId: string | null;
    billingAddressSnapshot: Record<string, unknown> | null;
    shippingAddressSnapshot: Record<string, unknown> | null;
    addressCustomValues?: NonNullable<ReturnType<typeof readPrimaryAddressValues>>;
    currencyCode: string;
    exchangeRate: string | null;
    taxStrategyKey: string | null;
    discountStrategyKey: string | null;
    taxInfo: Record<string, unknown> | null;
    shippingMethodId: string | null;
    shippingMethodCode: string | null;
    deliveryWindowId: string | null;
    deliveryWindowCode: string | null;
    paymentMethodId: string | null;
    paymentMethodCode: string | null;
    channelId: string | null;
    placedAt: string | null;
    expectedDeliveryAt: string | null;
    dueAt: string | null;
    comments: string | null;
    internalNotes: string | null;
    shippingMethodSnapshot: Record<string, unknown> | null;
    deliveryWindowSnapshot: Record<string, unknown> | null;
    paymentMethodSnapshot: Record<string, unknown> | null;
    metadata: Record<string, unknown> | null;
    customFieldSetId: string | null;
    customFields: Record<string, unknown> | null;
    subtotalNetAmount: string;
    subtotalGrossAmount: string;
    discountTotalAmount: string;
    taxTotalAmount: string;
    shippingNetAmount: string;
    shippingGrossAmount: string;
    surchargeTotalAmount: string;
    grandTotalNetAmount: string;
    grandTotalGrossAmount: string;
    paidTotalAmount: string;
    refundedTotalAmount: string;
    outstandingAmount: string;
    totalsSnapshot: Record<string, unknown> | null;
    lineItemCount: number;
    totalsMode: SalesAmountsMode;
    cancellationTransitionId?: string | null;
    staffNotificationDeferred?: boolean;
  };
  lines: OrderLineSnapshot[];
  adjustments: OrderAdjustmentSnapshot[];
  addresses: DocumentAddressSnapshot[];
  notes: NoteSnapshot[];
  tags: TagAssignmentSnapshot[];
  shipments: ShipmentSnapshot[];
  payments: PaymentSnapshot[];
  recurrence?: OrderRecurrenceSnapshot | null;
};

type OrderLineSnapshot = {
  id: string;
  lineNumber: number;
  kind: string;
  statusEntryId: string | null;
  status: string | null;
  productId: string | null;
  productVariantId: string | null;
  serviceId: string | null;
  catalogSnapshot: Record<string, unknown> | null;
  name: string | null;
  description: string | null;
  comment: string | null;
  quantity: string;
  quantityUnit: string | null;
  normalizedQuantity: string;
  normalizedUnit: string | null;
  uomSnapshot: SalesLineUomSnapshot | null;
  reservedQuantity: string;
  fulfilledQuantity: string;
  invoicedQuantity: string;
  returnedQuantity: string;
  currencyCode: string;
  unitPriceNet: string;
  unitPriceGross: string;
  discountAmount: string;
  discountPercent: string;
  taxRate: string;
  taxAmount: string;
  totalNetAmount: string;
  totalGrossAmount: string;
  amountsMode: SalesAmountsMode;
  configuration: Record<string, unknown> | null;
  promotionCode: string | null;
  promotionSnapshot: Record<string, unknown> | null;
  metadata: Record<string, unknown> | null;
  customFieldSetId: string | null;
  customFields: Record<string, unknown> | null;
  omnibusReferenceNet?: MoneySnapshot | null;
  omnibusReferenceGross?: MoneySnapshot | null;
  omnibusPromotionAnchorAt: string | null;
  omnibusApplicabilityReason: string | null;
  isPersonalized: boolean | null;
  personalizationReason: string | null;
};

type OrderAdjustmentSnapshot = {
  id: string;
  scope: "order" | "line";
  kind: string;
  code: string | null;
  label: string | null;
  calculatorKey: string | null;
  promotionId: string | null;
  rate: string;
  amountNet: string;
  amountGross: string;
  currencyCode: string | null;
  metadata: Record<string, unknown> | null;
  position: number;
  orderLineId: string | null;
  customFields: Record<string, unknown> | null;
};

type OrderUndoPayload = {
  before?: OrderGraphSnapshot | null;
  after?: OrderGraphSnapshot | null;
};

type OrderLineBulkUndoPayload = OrderUndoPayload & { lineIds?: string[] };
type OrderCreateUndoPayload = OrderUndoPayload & { lineIds?: string[] };

type QuoteUndoPayload = {
  before?: QuoteGraphSnapshot | null;
  after?: QuoteGraphSnapshot | null;
};
type QuoteCreateUndoPayload = QuoteUndoPayload & { lineIds?: string[] };

type QuoteConvertUndoPayload = {
  quote?: QuoteGraphSnapshot | null;
  order?: OrderGraphSnapshot | null;
};

type InvoiceGraphSnapshot = {
  invoice: {
    id: string;
    organizationId: string;
    tenantId: string;
    invoiceNumber: string;
    orderId: string | null;
    statusEntryId: string | null;
    status: string | null;
    issueDate: string | Date | null;
    dueDate: string | Date | null;
    currencyCode: string;
    subtotalNetAmount: string;
    subtotalGrossAmount: string;
    discountTotalAmount: string;
    taxTotalAmount: string;
    grandTotalNetAmount: string;
    grandTotalGrossAmount: string;
    paidTotalAmount: string;
    outstandingAmount: string;
    metadata: Record<string, unknown> | null;
    customFieldSetId: string | null;
    customFields: Record<string, unknown> | null;
  };
  lines: InvoiceLineSnapshot[];
};

type InvoiceLineSnapshot = {
  id: string;
  orderLineId: string | null;
  lineNumber: number;
  kind: string;
  serviceId?: string | null;
  name: string | null;
  sku: string | null;
  description: string | null;
  quantity: string;
  quantityUnit: string | null;
  normalizedQuantity: string;
  normalizedUnit: string | null;
  uomSnapshot: Record<string, unknown> | null;
  currencyCode: string;
  unitPriceNet: string;
  unitPriceGross: string;
  discountAmount: string;
  discountPercent: string;
  taxRate: string;
  taxAmount: string;
  totalNetAmount: string;
  totalGrossAmount: string;
  metadata: Record<string, unknown> | null;
};

type CreditMemoGraphSnapshot = {
  creditMemo: {
    id: string;
    organizationId: string;
    tenantId: string;
    creditMemoNumber: string;
    orderId: string | null;
    invoiceId: string | null;
    statusEntryId: string | null;
    status: string | null;
    reason: string | null;
    issueDate: string | Date | null;
    currencyCode: string;
    subtotalNetAmount: string;
    subtotalGrossAmount: string;
    taxTotalAmount: string;
    grandTotalNetAmount: string;
    grandTotalGrossAmount: string;
    metadata: Record<string, unknown> | null;
    customFieldSetId: string | null;
    customFields: Record<string, unknown> | null;
    updatedAt?: string | Date | null;
  };
  lines: CreditMemoLineSnapshot[];
};

type CreditMemoLineSnapshot = {
  id: string;
  orderLineId: string | null;
  lineNumber: number;
  kind?: string;
  serviceId?: string | null;
  name: string | null;
  sku: string | null;
  description: string | null;
  quantity: string;
  quantityUnit: string | null;
  normalizedQuantity: string;
  normalizedUnit: string | null;
  uomSnapshot: Record<string, unknown> | null;
  currencyCode: string;
  unitPriceNet: string;
  unitPriceGross: string;
  taxRate: string;
  taxAmount: string;
  totalNetAmount: string;
  totalGrossAmount: string;
  metadata: Record<string, unknown> | null;
};

type InvoiceUndoPayload = {
  before?: InvoiceGraphSnapshot | null;
  after?: InvoiceGraphSnapshot | null;
};

type CreditMemoUndoPayload = {
  before?: CreditMemoGraphSnapshot | null;
  after?: CreditMemoGraphSnapshot | null;
};

const currencyCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{3}$/, { message: "currency_code_invalid" });

const dateOnlySchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, { message: "invalid_date" })
  .refine((value) => !Number.isNaN(new Date(value).getTime()), {
    message: "invalid_date",
  });

const addressSnapshotSchema = z
  .record(z.string(), z.unknown())
  .nullable()
  .optional();

// Reuses the create schema's `decimal({ min: 0 })` (data/validators.ts). `null`
// comes first in the union below because the coercion accepts it — `Number(null)`
// is 0 — and would turn a clear into a written zero.
const exchangeRateSchema = orderCreateSchema.shape.exchangeRate.unwrap();

const documentUpdateFieldsSchema = z
  .object({
    id: z.string().uuid(),
    customerEntityId: z.string().uuid().nullable().optional(),
    customerContactId: z.string().uuid().nullable().optional(),
    customerSnapshot: customerSnapshotSchema.nullable().optional(),
    metadata: z.record(z.string(), z.unknown()).nullable().optional(),
    customerReference: z.string().nullable().optional(),
    externalReference: z.string().nullable().optional(),
    comment: z.string().nullable().optional(),
    // Same names and limits as the create schema (data/validators.ts), so a
    // caller can send one payload shape to create and update. Nullable here
    // because an update — unlike a create — has an existing value to clear.
    comments: z.string().trim().max(4000).nullable().optional(),
    internalNotes: z.string().trim().max(4000).nullable().optional(),
    orderNumber: z.string().trim().min(1).max(191).optional(),
    quoteNumber: z.string().trim().min(1).max(191).optional(),
    currencyCode: currencyCodeSchema.optional(),
    // Order-only columns — SalesQuote declares none of them. Declared here
    // because the create schema declares them and a caller reusing its create
    // payload on an update otherwise lost them silently. `applyDocumentUpdate`
    // rejects them on a quote, except `totalsMode`, which is ignored to preserve
    // quote-create compatibility without enabling external quote amounts.
    exchangeRate: z.union([z.null(), exchangeRateSchema]).optional(),
    paymentStatusEntryId: z.string().uuid().nullable().optional(),
    fulfillmentStatusEntryId: z.string().uuid().nullable().optional(),
    channelId: z.string().uuid().nullable().optional(),
    statusEntryId: z.string().uuid().nullable().optional(),
    expectedStatusEntryId: z
      .string()
      .uuid()
      .optional()
      .describe('Orders only. The status entry the caller expects the order to be in; checked under the order row lock and answered 409 order_status_conflict when the order has moved. Not an edit on its own.'),
    placedAt: z.union([dateOnlySchema, z.null()]).optional(),
    expectedDeliveryAt: z.union([dateOnlySchema, z.null()]).optional(),
    shippingAddressId: z.string().uuid().nullable().optional(),
    billingAddressId: z.string().uuid().nullable().optional(),
    shippingAddressSnapshot: addressSnapshotSchema,
    billingAddressSnapshot: addressSnapshotSchema,
    ...primaryAddressCustomFields,
    shippingMethodId: z.string().uuid().nullable().optional(),
    shippingMethodCode: z.string().nullable().optional(),
    shippingMethodSnapshot: z
      .record(z.string(), z.unknown())
      .nullable()
      .optional(),
    paymentMethodId: z.string().uuid().nullable().optional(),
    paymentMethodCode: z.string().nullable().optional(),
    paymentMethodSnapshot: z
      .record(z.string(), z.unknown())
      .nullable()
      .optional(),
    tags: z.array(z.string().uuid()).optional(),
    customFields: z.record(z.string(), z.unknown()).optional(),
    customFieldSetId: z.string().uuid().nullable().optional(),
    recurrence: recurrenceInputSchema.nullable().optional(),
    totalsMode: amountsModeSchema.optional(),
    ...orderHeaderTotalsSchema.shape,
  });

type DocumentUpdateFields = z.infer<typeof documentUpdateFieldsSchema>;

function carriesDocumentEdit(input: DocumentUpdateFields): boolean {
  return (
    typeof input.currencyCode === "string" ||
    input.placedAt !== undefined ||
    input.expectedDeliveryAt !== undefined ||
    input.channelId !== undefined ||
    input.statusEntryId !== undefined ||
    input.exchangeRate !== undefined ||
    input.paymentStatusEntryId !== undefined ||
    input.fulfillmentStatusEntryId !== undefined ||
    input.shippingAddressId !== undefined ||
    input.billingAddressId !== undefined ||
    input.customerEntityId !== undefined ||
    input.customerContactId !== undefined ||
    input.customerSnapshot !== undefined ||
    input.metadata !== undefined ||
    input.customerReference !== undefined ||
    input.externalReference !== undefined ||
    input.comment !== undefined ||
    input.comments !== undefined ||
    input.internalNotes !== undefined ||
    input.orderNumber !== undefined ||
    input.quoteNumber !== undefined ||
    input.shippingAddressSnapshot !== undefined ||
    input.billingAddressSnapshot !== undefined ||
    hasPrimaryAddressCustomEdit(input) ||
    input.shippingMethodId !== undefined ||
    input.shippingMethodCode !== undefined ||
    input.shippingMethodSnapshot !== undefined ||
    input.paymentMethodId !== undefined ||
    input.paymentMethodCode !== undefined ||
    input.paymentMethodSnapshot !== undefined ||
    input.tags !== undefined ||
    input.customFields !== undefined ||
    input.customFieldSetId !== undefined ||
    input.recurrence !== undefined
  );
}

// The route cannot see an order's persisted mode, so it lets header totals count
// as an edit; each command re-applies `documentEditSchema` once it can. An empty
// update must not reach a quote: execution reverts a `sent` quote to draft.
export const documentUpdateSchema = documentUpdateFieldsSchema.refine(
  (input) =>
    carriesDocumentEdit(input) ||
    input.totalsMode !== undefined ||
    hasAnySuppliedHeaderTotal(input),
  { message: "update_payload_empty" },
);

const documentEditSchema = documentUpdateFieldsSchema.refine(carriesDocumentEdit, {
  message: "update_payload_empty",
});

export type DocumentUpdateInput = z.infer<typeof documentUpdateSchema>;

const RECURRING_LOCKED_ORDER_FIELDS = [
  "currencyCode",
  "channelId",
  "customerEntityId",
  "customerContactId",
  "customerSnapshot",
  "shippingMethodId",
  "shippingMethodCode",
  "shippingMethodSnapshot",
  "paymentMethodId",
  "paymentMethodCode",
  "paymentMethodSnapshot",
] as const satisfies ReadonlyArray<keyof DocumentUpdateInput>;

type DocumentLineCreateInput = QuoteLineCreateInput | OrderLineCreateInput;
type DocumentAdjustmentCreateInput =
  | QuoteAdjustmentCreateInput
  | OrderAdjustmentCreateInput;

function cloneJson<T>(value: T): T {
  if (value === null || value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Graph snapshots load custom fields through `loadCustomFieldValues`, which keys
 * them `cf_<key>`. Writing those keys back verbatim stores a new `cf_<key>` row
 * instead of restoring `<key>`, so restores strip the prefix first.
 */
function toSnapshotCustomFieldWriteValues(
  values: Record<string, unknown>,
): ReturnType<typeof normalizeCustomFieldValues> {
  return normalizeCustomFieldValues(normalizeCustomFieldResponse(values) ?? {});
}

/**
 * Persists document-level custom fields supplied on a create input.
 *
 * Order and quote creates used to accept `customFields` at the HTTP boundary
 * (`splitCustomFieldPayload` folds `cf_*` keys into it) and then drop the values
 * on the floor, because the create schemas never declared the key and the
 * handlers never wrote it — only updates did. Callers therefore had to create,
 * then immediately update, to get custom fields to stick.
 */
async function setDocumentCustomFieldsIfSupplied(
  em: EntityManager,
  params: {
    entityId: string;
    recordId: string;
    organizationId: string;
    tenantId: string;
    customFields: unknown;
  },
): Promise<void> {
  const { customFields } = params;
  if (customFields === undefined || customFields === null) return;
  const values =
    typeof customFields === "object" && !Array.isArray(customFields)
      ? (customFields as Record<string, unknown>)
      : {};
  if (!Object.keys(values).length) return;
  await setRecordCustomFields(em, {
    entityId: params.entityId,
    recordId: params.recordId,
    organizationId: params.organizationId,
    tenantId: params.tenantId,
    values: normalizeCustomFieldValues(values),
  });
}

async function resolveCustomerSnapshot(
  container: CommandRuntimeContext["container"],
  em: EntityManager,
  organizationId: string,
  tenantId: string,
  customerEntityId?: string | null,
  customerContactId?: string | null,
): Promise<Record<string, unknown> | null | undefined> {
  const reader = container.resolve<CustomerReferenceReader>(
    "customerReferenceReader",
    { allowUnregistered: true },
  );
  if (!reader) return undefined;
  if (!customerEntityId) return null;
  return reader.resolveCustomerSnapshot(
    em, { organizationId, tenantId }, customerEntityId, customerContactId,
  );
}

async function resolveAddressSnapshot(
  container: CommandRuntimeContext["container"],
  em: EntityManager,
  organizationId: string,
  tenantId: string,
  addressId?: string | null,
): Promise<Record<string, unknown> | null | undefined> {
  const reader = container.resolve<CustomerReferenceReader>(
    "customerReferenceReader",
    { allowUnregistered: true },
  );
  if (!reader) return undefined;
  if (!addressId) return null;
  return reader.resolveAddressSnapshot(em, { organizationId, tenantId }, addressId);
}

async function resolveDocumentReferences(
  container: CommandRuntimeContext["container"],
  em: EntityManager,
  parsed: {
    organizationId: string;
    tenantId: string;
    customerEntityId?: string | null;
    customerContactId?: string | null;
    customerSnapshot?: Record<string, unknown> | null;
    billingAddressId?: string | null;
    shippingAddressId?: string | null;
    billingAddressSnapshot?: Record<string, unknown> | null;
    shippingAddressSnapshot?: Record<string, unknown> | null;
    shippingMethodId?: string | null;
    deliveryWindowId?: string | null;
    paymentMethodId?: string | null;
  },
): Promise<{
  customerSnapshot: Record<string, unknown> | null;
  billingAddressSnapshot: Record<string, unknown> | null;
  shippingAddressSnapshot: Record<string, unknown> | null;
  shippingMethod: SalesShippingMethod | null;
  deliveryWindow: SalesDeliveryWindow | null;
  paymentMethod: SalesPaymentMethod | null;
}> {
  const [
    resolvedCustomerSnapshot,
    resolvedBillingSnapshot,
    resolvedShippingSnapshot,
    shippingMethod,
    deliveryWindow,
    paymentMethod,
  ] = await Promise.all([
    parsed.customerSnapshot
      ? Promise.resolve(cloneJson(parsed.customerSnapshot))
      : resolveCustomerSnapshot(
          container,
          em,
          parsed.organizationId,
          parsed.tenantId,
          parsed.customerEntityId ?? null,
          parsed.customerContactId ?? null,
        ),
    parsed.billingAddressSnapshot
      ? Promise.resolve(cloneJson(parsed.billingAddressSnapshot))
      : resolveAddressSnapshot(
          container,
          em,
          parsed.organizationId,
          parsed.tenantId,
          parsed.billingAddressId ?? null,
        ),
    parsed.shippingAddressSnapshot
      ? Promise.resolve(cloneJson(parsed.shippingAddressSnapshot))
      : resolveAddressSnapshot(
          container,
          em,
          parsed.organizationId,
          parsed.tenantId,
          parsed.shippingAddressId ?? null,
        ),
    parsed.shippingMethodId
      ? em.findOne(SalesShippingMethod, {
          id: parsed.shippingMethodId,
          organizationId: parsed.organizationId,
          tenantId: parsed.tenantId,
        })
      : Promise.resolve(null),
    parsed.deliveryWindowId
      ? em.findOne(SalesDeliveryWindow, {
          id: parsed.deliveryWindowId,
          organizationId: parsed.organizationId,
          tenantId: parsed.tenantId,
        })
      : Promise.resolve(null),
    parsed.paymentMethodId
      ? em.findOne(SalesPaymentMethod, {
          id: parsed.paymentMethodId,
          organizationId: parsed.organizationId,
          tenantId: parsed.tenantId,
        })
      : Promise.resolve(null),
  ]);

  return {
    customerSnapshot: resolvedCustomerSnapshot
      ? cloneJson(resolvedCustomerSnapshot)
      : null,
    billingAddressSnapshot: resolvedBillingSnapshot
      ? cloneJson(resolvedBillingSnapshot)
      : null,
    shippingAddressSnapshot: resolvedShippingSnapshot
      ? cloneJson(resolvedShippingSnapshot)
      : null,
    shippingMethod: shippingMethod ?? null,
    deliveryWindow: deliveryWindow ?? null,
    paymentMethod: paymentMethod ?? null,
  };
}

function normalizeStatusValue(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length ? trimmed : null;
}

function resolveNoteAuthorFromAuth(auth: AuthContext | null): string | null {
  if (!auth || auth.isApiKey) return null;
  const sub = typeof auth.sub === "string" ? auth.sub.trim() : "";
  const uuidRegex =
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/;
  return uuidRegex.test(sub) ? sub : null;
}

function resolveStatusChangeActor(auth: AuthContext | null, translate: TranslateWithFallbackFn): string {
  const unknownLabel = translate(
    "sales.orders.status_change.actor_unknown",
    "unknown user",
  );
  if (!auth) return unknownLabel;
  if (auth.isApiKey) {
    const keyName = typeof auth.keyName === "string" ? auth.keyName.trim() : "";
    const keyId = typeof auth.keyId === "string" ? auth.keyId.trim() : "";
    const label =
      keyName || keyId || (typeof auth.sub === "string" ? auth.sub : "");
    return label
      ? translate(
          "sales.orders.status_change.actor_api_key",
          "API key {name}",
          { name: label },
        )
      : unknownLabel;
  }
  const email = typeof auth.email === "string" ? auth.email.trim() : "";
  if (email) return email;
  const sub = typeof auth.sub === "string" ? auth.sub.trim() : "";
  if (sub) return sub;
  return unknownLabel;
}

function formatStatusLabel(status: string | null, translate: TranslateWithFallbackFn): string {
  if (status && status.trim().length) return status.trim();
  return translate("sales.orders.status_change.empty", "unset");
}

async function appendOrderStatusChangeNote({
  em,
  order,
  previousStatus,
  auth,
}: {
  em: EntityManager;
  order: SalesOrder;
  previousStatus: string | null;
  auth: AuthContext | null;
}): Promise<SalesNote | null> {
  const nextStatus = normalizeStatusValue(order.status);
  if (previousStatus === nextStatus) return null;
  const { translate } = await resolveTranslations();
  const body = translate(
    "sales.orders.status_change.note",
    "Status changed from {from} to {to} by {actor}.",
    {
      from: formatStatusLabel(previousStatus, translate),
      to: formatStatusLabel(nextStatus, translate),
      actor: resolveStatusChangeActor(auth, translate),
    },
  );
  const note = em.create(SalesNote, {
    organizationId: order.organizationId,
    tenantId: order.tenantId,
    contextType: "order",
    contextId: order.id,
    order,
    authorUserId: resolveNoteAuthorFromAuth(auth),
    appearanceIcon: null,
    appearanceColor: null,
    body,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  em.persist(note);
  return note;
}

async function applyDocumentUpdate({
  kind,
  entity,
  input,
  em,
  ctx,
  redoLogEntry,
  ignoreMissingTags,
  container,
}: {
  container: CommandRuntimeContext["container"];
  kind: "order" | "quote";
  entity: SalesOrder | SalesQuote;
  input: DocumentUpdateInput;
  em: EntityManager;
  ctx: CommandRuntimeContext;
  redoLogEntry?: CommandUndoLogEntry;
  ignoreMissingTags: boolean;
}): Promise<void> {
  const organizationId = (entity as any).organizationId as string;
  const tenantId = (entity as any).tenantId as string;
  const status =
    typeof (entity as any).status === "string" ? (entity as any).status : null;
  const { translate } = await resolveTranslations();

  const hasCustomerInput = input.customerEntityId !== undefined;
  const previousCustomerId = entity.customerEntityId ?? null;
  const nextCustomerEntityId = hasCustomerInput
    ? (input.customerEntityId ?? null)
    : previousCustomerId;
  const customerChanged =
    hasCustomerInput &&
    (nextCustomerEntityId?.toLowerCase() ?? null) !==
      (previousCustomerId?.toLowerCase() ?? null);
  const wantsCustomerChange =
    input.customerEntityId !== undefined ||
    input.customerContactId !== undefined ||
    input.customerSnapshot !== undefined ||
    input.metadata !== undefined;
  const wantsAddressChange =
    input.shippingAddressId !== undefined ||
    input.billingAddressId !== undefined ||
    input.shippingAddressSnapshot !== undefined ||
    input.billingAddressSnapshot !== undefined ||
    hasPrimaryAddressCustomEdit(input) ||
    (customerChanged &&
      (entity.billingAddressId != null ||
        entity.shippingAddressId != null ||
        entity.billingAddressSnapshot != null ||
        entity.shippingAddressSnapshot != null ||
        entity.addressCustomValues != null));
  const previousAddresses = {
    billingAddressId: entity.billingAddressId,
    shippingAddressId: entity.shippingAddressId,
    billingAddressSnapshot: entity.billingAddressSnapshot,
    shippingAddressSnapshot: entity.shippingAddressSnapshot,
    addressCustomValues: entity.addressCustomValues,
  };

  let settings: SalesSettings | null = null;
  if (kind === "order" && (wantsCustomerChange || wantsAddressChange)) {
    settings = await loadSalesSettings(em, { organizationId, tenantId });
  }

  const guardStatus = (
    allowed: string[] | null | undefined,
    errorKey: string,
    fallback: string,
  ) => {
    if (!Array.isArray(allowed)) return;
    if (allowed.length === 0) {
      throw new CrudHttpError(400, { error: translate(errorKey, fallback) });
    }
    if (!status || !allowed.includes(status)) {
      throw new CrudHttpError(400, { error: translate(errorKey, fallback) });
    }
  };

  if (kind === "order" && wantsCustomerChange) {
    guardStatus(
      settings?.orderCustomerEditableStatuses ?? null,
      "sales.orders.edit_customer_blocked",
      "Editing the customer is blocked for this status.",
    );
  }
  if (kind === "order" && wantsAddressChange) {
    guardStatus(
      settings?.orderAddressEditableStatuses ?? null,
      "sales.orders.edit_addresses_blocked",
      "Editing addresses is blocked for this status.",
    );
  }

  if (kind === "order" && typeof input.orderNumber === "string") {
    (entity as SalesOrder).orderNumber = input.orderNumber;
  }
  if (kind === "quote" && typeof input.quoteNumber === "string") {
    (entity as SalesQuote).quoteNumber = input.quoteNumber;
  }

  const hasContactInput = input.customerContactId !== undefined;
  if (hasCustomerInput || hasContactInput) {
    const previousContactId = entity.customerContactId ?? null;
    const nextContactId = hasContactInput
      ? (input.customerContactId ?? null)
      : customerChanged
        ? null
        : previousContactId;
    const contactChanged =
      (nextContactId?.toLowerCase() ?? null) !==
      (previousContactId?.toLowerCase() ?? null);

    if (customerChanged) {
      entity.customerEntityId = nextCustomerEntityId;
      entity.customerContactId = nextContactId;
      entity.billingAddressId = null;
      entity.shippingAddressId = null;
      entity.billingAddressSnapshot = null;
      entity.shippingAddressSnapshot = null;
      if (input.customerSnapshot === undefined) {
        if (!nextCustomerEntityId) {
          entity.customerSnapshot = null;
        } else {
          const snapshot = await resolveCustomerSnapshot(
            container,
            em,
            organizationId,
            tenantId,
            nextCustomerEntityId,
            nextContactId,
          );
          entity.customerSnapshot = snapshot ?? null;
        }
      }
    } else if (contactChanged) {
      entity.customerContactId = nextContactId;
      if (input.customerSnapshot === undefined) {
        const existingSnapshot =
          entity.customerSnapshot &&
          typeof entity.customerSnapshot === "object"
            ? cloneJson(entity.customerSnapshot)
            : null;
        if (entity.customerEntityId) {
          const snapshot = await resolveCustomerSnapshot(
            container,
            em,
            organizationId,
            tenantId,
            entity.customerEntityId,
            nextContactId,
          );
          if (snapshot) {
            entity.customerSnapshot =
              existingSnapshot && existingSnapshot.customer
                ? {
                    ...snapshot,
                    ...existingSnapshot,
                    contact: snapshot.contact ?? null,
                  }
                : snapshot;
          } else if (
            existingSnapshot &&
            (nextContactId === null ||
              Object.prototype.hasOwnProperty.call(existingSnapshot, "contact"))
          ) {
            entity.customerSnapshot = {
              ...existingSnapshot,
              contact: null,
            };
          }
        } else if (
          existingSnapshot &&
          Object.prototype.hasOwnProperty.call(existingSnapshot, "contact")
        ) {
          entity.customerSnapshot = {
            ...existingSnapshot,
            contact: null,
          };
        }
      }
    }
  }
  if (input.customerSnapshot !== undefined) {
    entity.customerSnapshot = input.customerSnapshot ?? null;
  }
  if (input.metadata !== undefined) {
    entity.metadata = input.metadata ?? null;
  }
  if (input.externalReference !== undefined) {
    const normalized =
      typeof input.externalReference === "string"
        ? input.externalReference.trim()
        : "";
    entity.externalReference = normalized.length ? normalized : null;
  }
  if (input.customerReference !== undefined) {
    const normalized =
      typeof input.customerReference === "string"
        ? input.customerReference.trim()
        : "";
    entity.customerReference = normalized.length ? normalized : null;
  }
  if (input.comment !== undefined) {
    const normalized =
      typeof input.comment === "string" ? input.comment.trim() : "";
    entity.comments = normalized.length ? normalized : null;
  }
  // After `comment`, so the canonical name wins when a payload carries both.
  if (input.comments !== undefined) {
    const normalized =
      typeof input.comments === "string" ? input.comments.trim() : "";
    entity.comments = normalized.length ? normalized : null;
  }
  // Orders only — SalesQuote has no internalNotes column. Reject rather than
  // ignore it on a quote: the field now satisfies the schema's refine on its
  // own, so silently dropping it would let an otherwise-empty payload run the
  // update, and a quote in `sent` status loses its acceptance token and reverts
  // to draft on any update that reaches execution.
  if (kind === "quote" && input.internalNotes !== undefined) {
    throw new CrudHttpError(400, {
      error: translate(
        "sales.quotes.internal_notes_unsupported",
        "Internal notes are not available on quotes.",
      ),
    });
  }
  if (kind === "order" && input.internalNotes !== undefined) {
    const normalized =
      typeof input.internalNotes === "string" ? input.internalNotes.trim() : "";
    (entity as SalesOrder).internalNotes = normalized.length
      ? normalized
      : null;
  }
  if (typeof input.currencyCode === "string") {
    entity.currencyCode = input.currencyCode;
  }
  // Orders only — SalesQuote has no exchange_rate column, so the field is
  // rejected rather than ignored for the same reason as internalNotes above.
  if (kind === "quote" && input.exchangeRate !== undefined) {
    throw new CrudHttpError(400, {
      error: translate(
        "sales.quotes.exchange_rate_unsupported",
        "Exchange rate is not available on quotes.",
      ),
    });
  }
  if (kind === "order" && input.exchangeRate !== undefined) {
    (entity as SalesOrder).exchangeRate = exactAmountString(
      (input as { exchangeRateExact?: string | null }).exchangeRateExact,
      input.exchangeRate,
    );
  }
  if (input.channelId !== undefined) {
    if (input.channelId === null) {
      entity.channelId = null;
    } else {
      const channel = await findOneWithDecryption(
        em,
        SalesChannel,
        {
          id: input.channelId,
          organizationId,
          tenantId,
          deletedAt: null,
        },
        {},
        { tenantId, organizationId },
      );
      if (!channel) {
        throw new CrudHttpError(400, {
          error: translate(
            "sales.documents.detail.channelInvalid",
            "Selected channel could not be found.",
          ),
        });
      }
      entity.channelId = channel.id;
    }
  }
  if (input.statusEntryId !== undefined) {
    const statusValue = await resolveSalesStatusValue(
      em,
      input.statusEntryId,
      { tenantId, organizationId },
    );
    (entity as any).statusEntryId = input.statusEntryId ?? null;
    (entity as any).status = statusValue;
  }
  // Orders only — SalesQuote has neither the entry-id nor the derived text
  // column for payment and fulfillment status, so both are rejected on a quote.
  if (kind === "quote" && input.expectedStatusEntryId !== undefined) {
    throw new CrudHttpError(400, {
      error: translate(
        "sales.quotes.expected_status_unsupported",
        "A status check is not available on quotes.",
      ),
    });
  }
  if (kind === "quote" && input.paymentStatusEntryId !== undefined) {
    throw new CrudHttpError(400, {
      error: translate(
        "sales.quotes.payment_status_unsupported",
        "Payment status is not available on quotes.",
      ),
    });
  }
  if (kind === "order" && input.paymentStatusEntryId !== undefined) {
    const paymentStatusValue = await resolveSalesStatusValue(
      em,
      input.paymentStatusEntryId,
      { tenantId, organizationId },
    );
    // Both columns, like the statusEntryId branch above and like order create:
    // moving the id without its derived text leaves a self-contradicting row.
    (entity as SalesOrder).paymentStatusEntryId =
      input.paymentStatusEntryId ?? null;
    (entity as SalesOrder).paymentStatus = paymentStatusValue;
  }
  if (kind === "quote" && input.fulfillmentStatusEntryId !== undefined) {
    throw new CrudHttpError(400, {
      error: translate(
        "sales.quotes.fulfillment_status_unsupported",
        "Fulfillment status is not available on quotes.",
      ),
    });
  }
  if (kind === "order" && input.fulfillmentStatusEntryId !== undefined) {
    const fulfillmentStatusValue = await resolveSalesStatusValue(
      em,
      input.fulfillmentStatusEntryId,
      { tenantId, organizationId },
    );
    (entity as SalesOrder).fulfillmentStatusEntryId =
      input.fulfillmentStatusEntryId ?? null;
    (entity as SalesOrder).fulfillmentStatus = fulfillmentStatusValue;
  }
  if (input.placedAt !== undefined) {
    if (input.placedAt === null) {
      entity.placedAt = null;
    } else {
      const parsed = new Date(input.placedAt);
      entity.placedAt = Number.isNaN(parsed.getTime())
        ? entity.placedAt
        : parsed;
    }
  }
  if (
    input.expectedDeliveryAt !== undefined &&
    "expectedDeliveryAt" in entity
  ) {
    if (input.expectedDeliveryAt === null) {
      (entity as SalesOrder).expectedDeliveryAt = null;
    } else {
      const parsed = new Date(input.expectedDeliveryAt);
      (entity as SalesOrder).expectedDeliveryAt = Number.isNaN(parsed.getTime())
        ? (entity as SalesOrder).expectedDeliveryAt
        : parsed;
    }
  }
  if (input.shippingAddressId !== undefined) {
    const addressChanged =
      input.shippingAddressId?.toLowerCase() !== entity.shippingAddressId?.toLowerCase();
    entity.shippingAddressId = input.shippingAddressId ?? null;
    if (input.shippingAddressSnapshot === undefined) {
      const snapshot = await resolveAddressSnapshot(
        container,
        em,
        organizationId,
        tenantId,
        input.shippingAddressId,
      );
      if (snapshot !== undefined || addressChanged) {
        entity.shippingAddressSnapshot = snapshot ?? null;
      }
    }
  }
  if (input.billingAddressId !== undefined) {
    const addressChanged =
      input.billingAddressId?.toLowerCase() !== entity.billingAddressId?.toLowerCase();
    entity.billingAddressId = input.billingAddressId ?? null;
    if (input.billingAddressSnapshot === undefined) {
      const snapshot = await resolveAddressSnapshot(
        container,
        em,
        organizationId,
        tenantId,
        input.billingAddressId,
      );
      if (snapshot !== undefined || addressChanged) {
        entity.billingAddressSnapshot = snapshot ?? null;
      }
    }
  }
  if (input.shippingAddressSnapshot !== undefined) {
    entity.shippingAddressSnapshot = input.shippingAddressSnapshot ?? null;
  }
  if (input.billingAddressSnapshot !== undefined) {
    entity.billingAddressSnapshot = input.billingAddressSnapshot ?? null;
  }
  if (wantsAddressChange || (input.customerEntityId !== undefined && (previousAddresses.addressCustomValues != null || redoLogEntry))) {
    const addressCustomValues = await resolvePrimaryAddressValues(
      em.fork({ keepTransactionContext: true }),
      ctx,
      {
        kind,
        tenantId,
        organizationId,
        customerId: entity.customerEntityId,
        customerChanged: (entity.customerEntityId?.toLowerCase() ?? null) !== (previousCustomerId?.toLowerCase() ?? null),
        previous: previousAddresses,
        redoLogEntry,
        recordId: entity.id,
        current: entity,
        input,
      },
    );
    if (addressCustomValues !== undefined) entity.addressCustomValues = addressCustomValues;
  }
  if (
    input.shippingMethodId !== undefined ||
    input.shippingMethodSnapshot !== undefined ||
    input.shippingMethodCode !== undefined
  ) {
    let shippingMethod: SalesShippingMethod | null = null;
    if (input.shippingMethodId) {
      shippingMethod = await em.findOne(SalesShippingMethod, {
        id: input.shippingMethodId,
        organizationId,
        tenantId,
        deletedAt: null,
      });
      if (!shippingMethod) {
        throw new CrudHttpError(400, {
          error: translate(
            "sales.documents.detail.shippingMethodInvalid",
            "Selected shipping method could not be found.",
          ),
        });
      }
    }
    if (input.shippingMethodId !== undefined) {
      entity.shippingMethodId = input.shippingMethodId ?? null;
      entity.shippingMethod = shippingMethod ?? null;
    }
    if (
      input.shippingMethodId !== undefined ||
      input.shippingMethodCode !== undefined
    ) {
      entity.shippingMethodCode =
        input.shippingMethodCode ?? shippingMethod?.code ?? null;
    }
    if (input.shippingMethodSnapshot !== undefined) {
      (entity as any).shippingMethodSnapshot = input.shippingMethodSnapshot
        ? sanitizeMethodSnapshot("shipping", input.shippingMethodSnapshot)
        : null;
    } else if (input.shippingMethodId !== undefined) {
      (entity as any).shippingMethodSnapshot =
        buildShippingMethodSnapshotFromEntity(shippingMethod);
    }
  }
  if (
    input.paymentMethodId !== undefined ||
    input.paymentMethodSnapshot !== undefined ||
    input.paymentMethodCode !== undefined
  ) {
    let paymentMethod: SalesPaymentMethod | null = null;
    if (input.paymentMethodId) {
      paymentMethod = await em.findOne(SalesPaymentMethod, {
        id: input.paymentMethodId,
        organizationId,
        tenantId,
        deletedAt: null,
      });
      if (!paymentMethod) {
        throw new CrudHttpError(400, {
          error: translate(
            "sales.documents.detail.paymentMethodInvalid",
            "Selected payment method could not be found.",
          ),
        });
      }
    }
    if (input.paymentMethodId !== undefined) {
      entity.paymentMethodId = input.paymentMethodId ?? null;
      entity.paymentMethod = paymentMethod ?? null;
    }
    if (
      input.paymentMethodId !== undefined ||
      input.paymentMethodCode !== undefined
    ) {
      entity.paymentMethodCode =
        input.paymentMethodCode ?? paymentMethod?.code ?? null;
    }
    if (input.paymentMethodSnapshot !== undefined) {
      (entity as any).paymentMethodSnapshot = input.paymentMethodSnapshot
        ? sanitizeMethodSnapshot("payment", input.paymentMethodSnapshot)
        : null;
    } else if (input.paymentMethodId !== undefined) {
      (entity as any).paymentMethodSnapshot =
        buildPaymentMethodSnapshotFromEntity(paymentMethod);
    }
  }

  if (input.tags !== undefined) {
    await syncSalesDocumentTags(em, {
      documentId: entity.id,
      kind,
      organizationId,
      tenantId,
      tagIds: input.tags,
      ignoreMissing: ignoreMissingTags,
    });
  }

  if (input.customFieldSetId !== undefined) {
    (entity as any).customFieldSetId = input.customFieldSetId ?? null;
  }

  if (input.customFields !== undefined) {
    const values =
      input.customFields &&
      typeof input.customFields === "object" &&
      !Array.isArray(input.customFields)
        ? (input.customFields as Record<string, unknown>)
        : {};
    // Same normalize path as create (`setDocumentCustomFieldsIfSupplied`) so
    // update and create agree on key/value shapes written to EAV.
    await setRecordCustomFields(em, {
      entityId: kind === "order" ? E.sales.sales_order : E.sales.sales_quote,
      recordId: entity.id,
      organizationId,
      tenantId,
      values: normalizeCustomFieldValues(values),
    });
  }
}

async function loadQuoteSnapshot(
  em: EntityManager,
  id: string,
  recurrence?: QuoteRecurrenceSnapshot | null,
): Promise<QuoteGraphSnapshot | null> {
  const quote = await findOneWithDecryption(em, SalesQuote, { id, deletedAt: null });
  if (!quote) return null;
  const decryptionScope = { tenantId: quote.tenantId, organizationId: quote.organizationId };
  const lines = await findWithDecryption(
    em,
    SalesQuoteLine,
    { quote },
    { orderBy: { lineNumber: "asc" } },
    decryptionScope,
  );
  const adjustments = await findWithDecryption(
    em,
    SalesQuoteAdjustment,
    { quote },
    { orderBy: { position: "asc" } },
    decryptionScope,
  );
  const [
    addresses,
    notes,
    tags,
    quoteCustomFields,
    lineCustomFields,
    adjustmentCustomFields,
  ] = await Promise.all([
    findWithDecryption(
      em,
      SalesDocumentAddress,
      { documentId: id, documentKind: "quote", ...decryptionScope },
      undefined,
      { tenantId: quote.tenantId, organizationId: quote.organizationId },
    ),
    findWithDecryption(
      em,
      SalesNote,
      { contextType: "quote", contextId: id },
      undefined,
      { tenantId: quote.tenantId, organizationId: quote.organizationId },
    ),
    findWithDecryption(
      em,
      SalesDocumentTagAssignment,
      { documentId: id, documentKind: "quote" },
      { populate: ["tag"] },
      { tenantId: quote.tenantId, organizationId: quote.organizationId },
    ),
    loadCustomFieldValues({
      em,
      entityId: E.sales.sales_quote,
      recordIds: [quote.id],
      tenantIdByRecord: { [quote.id]: quote.tenantId },
      organizationIdByRecord: { [quote.id]: quote.organizationId },
    }),
    lines.length
      ? loadCustomFieldValues({
          em,
          entityId: E.sales.sales_quote_line,
          recordIds: lines.map((line) => line.id),
          tenantIdByRecord: Object.fromEntries(
            lines.map((line) => [line.id, quote.tenantId]),
          ),
          organizationIdByRecord: Object.fromEntries(
            lines.map((line) => [line.id, quote.organizationId]),
          ),
        })
      : Promise.resolve({}),
    adjustments.length
      ? loadCustomFieldValues({
          em,
          entityId: E.sales.sales_quote_adjustment,
          recordIds: adjustments.map((adj) => adj.id),
          tenantIdByRecord: Object.fromEntries(
            adjustments.map((adj) => [adj.id, quote.tenantId]),
          ),
          organizationIdByRecord: Object.fromEntries(
            adjustments.map((adj) => [adj.id, quote.organizationId]),
          ),
        })
      : Promise.resolve({}),
  ]);
  const addressSnapshots: DocumentAddressSnapshot[] = addresses.map(
    (entry) => ({
      id: entry.id,
      organizationId: entry.organizationId,
      tenantId: entry.tenantId,
      documentId: entry.documentId,
      documentKind: "quote",
      customerAddressId: entry.customerAddressId ?? null,
      ...(entry.customValues == null ? {} : { addressCustomValues: readAddressCustomValues(entry.customValues) ?? undefined }),
      name: entry.name ?? null,
      purpose: entry.purpose ?? null,
      companyName: entry.companyName ?? null,
      addressLine1: entry.addressLine1,
      addressLine2: entry.addressLine2 ?? null,
      city: entry.city ?? null,
      region: entry.region ?? null,
      postalCode: entry.postalCode ?? null,
      country: entry.country ?? null,
      buildingNumber: entry.buildingNumber ?? null,
      flatNumber: entry.flatNumber ?? null,
      latitude: entry.latitude ?? null,
      longitude: entry.longitude ?? null,
    }),
  );
  const noteSnapshots: NoteSnapshot[] = notes.map((entry) => ({
    id: entry.id,
    organizationId: entry.organizationId,
    tenantId: entry.tenantId,
    contextType: entry.contextType as "order" | "quote",
    contextId: entry.contextId,
    orderId: entry.order
      ? typeof entry.order === "string"
        ? entry.order
        : entry.order.id
      : null,
    quoteId: entry.quote
      ? typeof entry.quote === "string"
        ? entry.quote
        : entry.quote.id
      : null,
    body: entry.body,
    authorUserId: entry.authorUserId ?? null,
    appearanceIcon: entry.appearanceIcon ?? null,
    appearanceColor: entry.appearanceColor ?? null,
  }));
  const tagSnapshots: TagAssignmentSnapshot[] = tags
    .map((assignment) => {
      const tagId =
        typeof assignment.tag === "string"
          ? assignment.tag
          : (assignment.tag?.id ?? (assignment as any)?.tag_id ?? null);
      if (!tagId) return null;
      return {
        id: assignment.id,
        tagId,
        organizationId: assignment.organizationId,
        tenantId: assignment.tenantId,
        documentId: assignment.documentId,
        documentKind: "quote",
      };
    })
    .filter((entry): entry is TagAssignmentSnapshot => !!entry);

  return {
    quote: {
      id: quote.id,
      organizationId: quote.organizationId,
      tenantId: quote.tenantId,
      quoteNumber: quote.quoteNumber,
      externalReference: quote.externalReference ?? null,
      customerReference: quote.customerReference ?? null,
      statusEntryId: quote.statusEntryId ?? null,
      status: quote.status ?? null,
      customerEntityId: quote.customerEntityId ?? null,
      customerContactId: quote.customerContactId ?? null,
      customerSnapshot: quote.customerSnapshot
        ? cloneJson(quote.customerSnapshot)
        : null,
      billingAddressId: quote.billingAddressId ?? null,
      shippingAddressId: quote.shippingAddressId ?? null,
      billingAddressSnapshot: quote.billingAddressSnapshot
        ? cloneJson(quote.billingAddressSnapshot)
        : null,
      shippingAddressSnapshot: quote.shippingAddressSnapshot
        ? cloneJson(quote.shippingAddressSnapshot)
        : null,
      ...(quote.addressCustomValues == null ? {} : {
        addressCustomValues: readPrimaryAddressValues(quote.addressCustomValues) ?? undefined,
      }),
      currencyCode: quote.currencyCode,
      validFrom: quote.validFrom ? quote.validFrom.toISOString() : null,
      validUntil: quote.validUntil ? quote.validUntil.toISOString() : null,
      comments: quote.comments ?? null,
      taxInfo: quote.taxInfo ? cloneJson(quote.taxInfo) : null,
      shippingMethodId: quote.shippingMethodId ?? null,
      shippingMethodCode: quote.shippingMethodCode ?? null,
      deliveryWindowId: quote.deliveryWindowId ?? null,
      deliveryWindowCode: quote.deliveryWindowCode ?? null,
      paymentMethodId: quote.paymentMethodId ?? null,
      paymentMethodCode: quote.paymentMethodCode ?? null,
      channelId: quote.channelId ?? null,
      shippingMethodSnapshot: quote.shippingMethodSnapshot
        ? sanitizeMethodSnapshot("shipping", quote.shippingMethodSnapshot)
        : null,
      deliveryWindowSnapshot: quote.deliveryWindowSnapshot
        ? cloneJson(quote.deliveryWindowSnapshot)
        : null,
      paymentMethodSnapshot: quote.paymentMethodSnapshot
        ? sanitizeMethodSnapshot("payment", quote.paymentMethodSnapshot)
        : null,
      metadata: quote.metadata ? cloneJson(quote.metadata) : null,
      approvalRequirement: quote.approvalRequirement
        ? cloneJson(quote.approvalRequirement)
        : null,
      customFieldSetId: quote.customFieldSetId ?? null,
      customFields: quoteCustomFields[quote.id]
        ? cloneJson(quoteCustomFields[quote.id])
        : null,
      subtotalNetAmount: quote.subtotalNetAmount,
      subtotalGrossAmount: quote.subtotalGrossAmount,
      discountTotalAmount: quote.discountTotalAmount,
      taxTotalAmount: quote.taxTotalAmount,
      grandTotalNetAmount: quote.grandTotalNetAmount,
      grandTotalGrossAmount: quote.grandTotalGrossAmount,
      totalsSnapshot: quote.totalsSnapshot
        ? cloneJson(quote.totalsSnapshot)
        : null,
      lineItemCount: quote.lineItemCount,
    },
    lines: lines.map((line) => ({
      id: line.id,
      lineNumber: line.lineNumber,
      kind: line.kind,
      statusEntryId: line.statusEntryId ?? null,
      status: line.status ?? null,
      productId: line.productId ?? null,
      productVariantId: line.productVariantId ?? null,
      serviceId: line.serviceId ?? null,
      catalogSnapshot: line.catalogSnapshot
        ? cloneJson(line.catalogSnapshot)
        : null,
      name: line.name ?? null,
      description: line.description ?? null,
      comment: line.comment ?? null,
      quantity: line.quantity,
      quantityUnit: line.quantityUnit ?? null,
      normalizedQuantity: line.normalizedQuantity ?? line.quantity,
      normalizedUnit: line.normalizedUnit ?? line.quantityUnit ?? null,
      uomSnapshot: line.uomSnapshot ? cloneJson(line.uomSnapshot) : null,
      currencyCode: line.currencyCode,
      unitPriceNet: line.unitPriceNet,
      unitPriceGross: line.unitPriceGross,
      discountAmount: line.discountAmount,
      discountPercent: line.discountPercent,
      taxRate: line.taxRate,
      taxAmount: line.taxAmount,
      totalNetAmount: line.totalNetAmount,
      totalGrossAmount: line.totalGrossAmount,
      configuration: line.configuration ? cloneJson(line.configuration) : null,
      promotionCode: line.promotionCode ?? null,
      promotionSnapshot: line.promotionSnapshot
        ? cloneJson(line.promotionSnapshot)
        : null,
      metadata: line.metadata ? cloneJson(line.metadata) : null,
      customFieldSetId: line.customFieldSetId ?? null,
      customFields: lineCustomFields[line.id]
        ? cloneJson(lineCustomFields[line.id])
        : null,
      omnibusReferenceNet: line.omnibusReferenceNet ? snapshotMoney(moneyFromColumns(line.omnibusReferenceNet)) : null,
      omnibusReferenceGross: line.omnibusReferenceGross ? snapshotMoney(moneyFromColumns(line.omnibusReferenceGross)) : null,
      omnibusPromotionAnchorAt: line.omnibusPromotionAnchorAt
        ? line.omnibusPromotionAnchorAt.toISOString()
        : null,
      omnibusApplicabilityReason: line.omnibusApplicabilityReason ?? null,
      isPersonalized: line.isPersonalized ?? null,
      personalizationReason: line.personalizationReason ?? null,
    })),
    adjustments: adjustments.map((adj) => ({
      id: adj.id,
      scope: adj.scope,
      kind: adj.kind,
      code: adj.code ?? null,
      label: adj.label ?? null,
      calculatorKey: adj.calculatorKey ?? null,
      promotionId: adj.promotionId ?? null,
      rate: adj.rate,
      amountNet: adj.amountNet,
      amountGross: adj.amountGross,
      currencyCode: adj.currencyCode ?? null,
      metadata: adj.metadata
        ? sanitizeProviderAdjustmentMetadata(adj.calculatorKey ?? null, cloneJson(adj.metadata))
        : null,
      position: adj.position,
      quoteLineId:
        typeof adj.quoteLine === "string"
          ? adj.quoteLine
          : (adj.quoteLine?.id ?? null),
      customFields: adjustmentCustomFields[adj.id]
        ? cloneJson(adjustmentCustomFields[adj.id])
        : null,
    })),
    addresses: addressSnapshots,
    notes: noteSnapshots,
    tags: tagSnapshots,
    recurrence: recurrence === undefined ? await loadQuoteRecurrenceSnapshot(em, quote) : recurrence,
  };
}

async function loadOrderSnapshot(
  em: EntityManager,
  id: string,
  recurrence?: OrderRecurrenceSnapshot | null,
): Promise<OrderGraphSnapshot | null> {
  const order = await findOneWithDecryption(em, SalesOrder, { id, deletedAt: null });
  if (!order) return null;
  const decryptionScope = { tenantId: order.tenantId, organizationId: order.organizationId };
  const lines = await findWithDecryption(
    em,
    SalesOrderLine,
    { order },
    { orderBy: { lineNumber: "asc" } },
    decryptionScope,
  );
  const adjustments = await findWithDecryption(
    em,
    SalesOrderAdjustment,
    { order },
    { orderBy: { position: "asc" } },
    decryptionScope,
  );
  const [
    addresses,
    notes,
    tags,
    shipments,
    payments,
    orderCustomFields,
    lineCustomFields,
    adjustmentCustomFields,
  ] = await Promise.all([
    findWithDecryption(
      em,
      SalesDocumentAddress,
      { documentId: id, documentKind: "order", ...decryptionScope },
      undefined,
      { tenantId: order.tenantId, organizationId: order.organizationId },
    ),
    findWithDecryption(
      em,
      SalesNote,
      { contextType: "order", contextId: id },
      undefined,
      { tenantId: order.tenantId, organizationId: order.organizationId },
    ),
    findWithDecryption(
      em,
      SalesDocumentTagAssignment,
      { documentId: id, documentKind: "order" },
      { populate: ["tag"] },
      { tenantId: order.tenantId, organizationId: order.organizationId },
    ),
    findWithDecryption(em, SalesShipment, { order, ...decryptionScope },
      { populate: ["order", "items", "items.orderLine"] }, decryptionScope),
    findWithDecryption(em, SalesPayment, { order, ...decryptionScope },
      { populate: ["order", "allocations", "allocations.order", "allocations.invoice"] }, decryptionScope),
    loadCustomFieldValues({
      em,
      entityId: E.sales.sales_order,
      recordIds: [order.id],
      tenantIdByRecord: { [order.id]: order.tenantId },
      organizationIdByRecord: { [order.id]: order.organizationId },
    }),
    lines.length
      ? loadCustomFieldValues({
          em,
          entityId: E.sales.sales_order_line,
          recordIds: lines.map((line) => line.id),
          tenantIdByRecord: Object.fromEntries(
            lines.map((line) => [line.id, order.tenantId]),
          ),
          organizationIdByRecord: Object.fromEntries(
            lines.map((line) => [line.id, order.organizationId]),
          ),
        })
      : Promise.resolve({}),
    adjustments.length
      ? loadCustomFieldValues({
          em,
          entityId: E.sales.sales_order_adjustment,
          recordIds: adjustments.map((adj) => adj.id),
          tenantIdByRecord: Object.fromEntries(
            adjustments.map((adj) => [adj.id, order.tenantId]),
          ),
          organizationIdByRecord: Object.fromEntries(
            adjustments.map((adj) => [adj.id, order.organizationId]),
          ),
        })
      : Promise.resolve({}),
  ]);
  const shipmentSnapshots = await buildShipmentSnapshots(em, shipments);
  const paymentSnapshots = await buildPaymentSnapshots(em, payments);
  const addressSnapshots: DocumentAddressSnapshot[] = addresses.map(
    (entry) => ({
      id: entry.id,
      organizationId: entry.organizationId,
      tenantId: entry.tenantId,
      documentId: entry.documentId,
      documentKind: "order",
      customerAddressId: entry.customerAddressId ?? null,
      ...(entry.customValues == null ? {} : { addressCustomValues: readAddressCustomValues(entry.customValues) ?? undefined }),
      name: entry.name ?? null,
      purpose: entry.purpose ?? null,
      companyName: entry.companyName ?? null,
      addressLine1: entry.addressLine1,
      addressLine2: entry.addressLine2 ?? null,
      city: entry.city ?? null,
      region: entry.region ?? null,
      postalCode: entry.postalCode ?? null,
      country: entry.country ?? null,
      buildingNumber: entry.buildingNumber ?? null,
      flatNumber: entry.flatNumber ?? null,
      latitude: entry.latitude ?? null,
      longitude: entry.longitude ?? null,
    }),
  );
  const noteSnapshots: NoteSnapshot[] = notes.map((entry) => ({
    id: entry.id,
    organizationId: entry.organizationId,
    tenantId: entry.tenantId,
    contextType: entry.contextType as "order" | "quote",
    contextId: entry.contextId,
    orderId: entry.order
      ? typeof entry.order === "string"
        ? entry.order
        : entry.order.id
      : null,
    quoteId: entry.quote
      ? typeof entry.quote === "string"
        ? entry.quote
        : entry.quote.id
      : null,
    body: entry.body,
    authorUserId: entry.authorUserId ?? null,
    appearanceIcon: entry.appearanceIcon ?? null,
    appearanceColor: entry.appearanceColor ?? null,
  }));
  const tagSnapshots: TagAssignmentSnapshot[] = tags
    .map((assignment) => {
      const tagId =
        typeof assignment.tag === "string"
          ? assignment.tag
          : (assignment.tag?.id ?? (assignment as any)?.tag_id ?? null);
      if (!tagId) return null;
      return {
        id: assignment.id,
        tagId,
        organizationId: assignment.organizationId,
        tenantId: assignment.tenantId,
        documentId: assignment.documentId,
        documentKind: "order",
      };
    })
    .filter((entry): entry is TagAssignmentSnapshot => !!entry);

  return {
    order: {
      id: order.id,
      updatedAt: order.updatedAt?.toISOString(),
      organizationId: order.organizationId,
      tenantId: order.tenantId,
      orderNumber: order.orderNumber,
      externalReference: order.externalReference ?? null,
      customerReference: order.customerReference ?? null,
      statusEntryId: order.statusEntryId ?? null,
      status: order.status ?? null,
      fulfillmentStatusEntryId: order.fulfillmentStatusEntryId ?? null,
      fulfillmentStatus: order.fulfillmentStatus ?? null,
      paymentStatusEntryId: order.paymentStatusEntryId ?? null,
      paymentStatus: order.paymentStatus ?? null,
      customerEntityId: order.customerEntityId ?? null,
      customerContactId: order.customerContactId ?? null,
      customerSnapshot: order.customerSnapshot
        ? cloneJson(order.customerSnapshot)
        : null,
      billingAddressId: order.billingAddressId ?? null,
      shippingAddressId: order.shippingAddressId ?? null,
      billingAddressSnapshot: order.billingAddressSnapshot
        ? cloneJson(order.billingAddressSnapshot)
        : null,
      shippingAddressSnapshot: order.shippingAddressSnapshot
        ? cloneJson(order.shippingAddressSnapshot)
        : null,
      ...(order.addressCustomValues == null ? {} : {
        addressCustomValues: readPrimaryAddressValues(order.addressCustomValues) ?? undefined,
      }),
      currencyCode: order.currencyCode,
      exchangeRate: order.exchangeRate ?? null,
      taxStrategyKey: order.taxStrategyKey ?? null,
      discountStrategyKey: order.discountStrategyKey ?? null,
      taxInfo: order.taxInfo ? cloneJson(order.taxInfo) : null,
      shippingMethodId: order.shippingMethodId ?? null,
      shippingMethodCode: order.shippingMethodCode ?? null,
      deliveryWindowId: order.deliveryWindowId ?? null,
      deliveryWindowCode: order.deliveryWindowCode ?? null,
      paymentMethodId: order.paymentMethodId ?? null,
      paymentMethodCode: order.paymentMethodCode ?? null,
      channelId: order.channelId ?? null,
      placedAt: order.placedAt ? order.placedAt.toISOString() : null,
      expectedDeliveryAt: order.expectedDeliveryAt
        ? order.expectedDeliveryAt.toISOString()
        : null,
      dueAt: order.dueAt ? order.dueAt.toISOString() : null,
      comments: order.comments ?? null,
      internalNotes: order.internalNotes ?? null,
      shippingMethodSnapshot: order.shippingMethodSnapshot
        ? sanitizeMethodSnapshot("shipping", order.shippingMethodSnapshot)
        : null,
      deliveryWindowSnapshot: order.deliveryWindowSnapshot
        ? cloneJson(order.deliveryWindowSnapshot)
        : null,
      paymentMethodSnapshot: order.paymentMethodSnapshot
        ? sanitizeMethodSnapshot("payment", order.paymentMethodSnapshot)
        : null,
      metadata: order.metadata ? cloneJson(order.metadata) : null,
      customFieldSetId: order.customFieldSetId ?? null,
      customFields: orderCustomFields[order.id]
        ? cloneJson(orderCustomFields[order.id])
        : null,
      subtotalNetAmount: order.subtotalNetAmount,
      subtotalGrossAmount: order.subtotalGrossAmount,
      discountTotalAmount: order.discountTotalAmount,
      taxTotalAmount: order.taxTotalAmount,
      shippingNetAmount: order.shippingNetAmount,
      shippingGrossAmount: order.shippingGrossAmount,
      surchargeTotalAmount: order.surchargeTotalAmount,
      grandTotalNetAmount: order.grandTotalNetAmount,
      grandTotalGrossAmount: order.grandTotalGrossAmount,
      paidTotalAmount: order.paidTotalAmount,
      refundedTotalAmount: order.refundedTotalAmount,
      outstandingAmount: order.outstandingAmount,
      totalsSnapshot: order.totalsSnapshot
        ? cloneJson(order.totalsSnapshot)
        : null,
      lineItemCount: order.lineItemCount,
      totalsMode: order.totalsMode ?? "computed",
      cancellationTransitionId: order.cancellationTransitionId ?? null,
      staffNotificationDeferred: order.staffNotificationDeferred === true,
    },
    lines: lines.map((line) => ({
      id: line.id,
      lineNumber: line.lineNumber,
      kind: line.kind,
      statusEntryId: line.statusEntryId ?? null,
      status: line.status ?? null,
      productId: line.productId ?? null,
      productVariantId: line.productVariantId ?? null,
      serviceId: line.serviceId ?? null,
      catalogSnapshot: line.catalogSnapshot
        ? cloneJson(line.catalogSnapshot)
        : null,
      name: line.name ?? null,
      description: line.description ?? null,
      comment: line.comment ?? null,
      quantity: line.quantity,
      quantityUnit: line.quantityUnit ?? null,
      normalizedQuantity: line.normalizedQuantity ?? line.quantity,
      normalizedUnit: line.normalizedUnit ?? line.quantityUnit ?? null,
      uomSnapshot: line.uomSnapshot ? cloneJson(line.uomSnapshot) : null,
      reservedQuantity: line.reservedQuantity,
      fulfilledQuantity: line.fulfilledQuantity,
      invoicedQuantity: line.invoicedQuantity,
      returnedQuantity: line.returnedQuantity,
      currencyCode: line.currencyCode,
      unitPriceNet: line.unitPriceNet,
      unitPriceGross: line.unitPriceGross,
      discountAmount: line.discountAmount,
      discountPercent: line.discountPercent,
      taxRate: line.taxRate,
      taxAmount: line.taxAmount,
      totalNetAmount: line.totalNetAmount,
      totalGrossAmount: line.totalGrossAmount,
      amountsMode: line.amountsMode ?? "computed",
      configuration: line.configuration ? cloneJson(line.configuration) : null,
      promotionCode: line.promotionCode ?? null,
      promotionSnapshot: line.promotionSnapshot
        ? cloneJson(line.promotionSnapshot)
        : null,
      metadata: line.metadata ? cloneJson(line.metadata) : null,
      customFieldSetId: line.customFieldSetId ?? null,
      customFields: lineCustomFields[line.id]
        ? cloneJson(lineCustomFields[line.id])
        : null,
      omnibusReferenceNet: line.omnibusReferenceNet ? snapshotMoney(moneyFromColumns(line.omnibusReferenceNet)) : null,
      omnibusReferenceGross: line.omnibusReferenceGross ? snapshotMoney(moneyFromColumns(line.omnibusReferenceGross)) : null,
      omnibusPromotionAnchorAt: line.omnibusPromotionAnchorAt
        ? line.omnibusPromotionAnchorAt.toISOString()
        : null,
      omnibusApplicabilityReason: line.omnibusApplicabilityReason ?? null,
      isPersonalized: line.isPersonalized ?? null,
      personalizationReason: line.personalizationReason ?? null,
    })),
    adjustments: adjustments.map((adj) => ({
      id: adj.id,
      scope: adj.scope,
      kind: adj.kind,
      code: adj.code ?? null,
      label: adj.label ?? null,
      calculatorKey: adj.calculatorKey ?? null,
      promotionId: adj.promotionId ?? null,
      rate: adj.rate,
      amountNet: adj.amountNet,
      amountGross: adj.amountGross,
      currencyCode: adj.currencyCode ?? null,
      metadata: adj.metadata
        ? sanitizeProviderAdjustmentMetadata(adj.calculatorKey ?? null, cloneJson(adj.metadata))
        : null,
      position: adj.position,
      orderLineId:
        typeof adj.orderLine === "string"
          ? adj.orderLine
          : (adj.orderLine?.id ?? null),
      customFields: adjustmentCustomFields[adj.id]
        ? cloneJson(adjustmentCustomFields[adj.id])
        : null,
    })),
    addresses: addressSnapshots,
    notes: noteSnapshots,
    tags: tagSnapshots,
    shipments: shipmentSnapshots,
    payments: paymentSnapshots,
    recurrence: recurrence === undefined ? await loadOrderRecurrenceSnapshot(em, order) : recurrence,
  };
}

async function loadInvoiceSnapshot(
  em: EntityManager,
  id: string,
): Promise<InvoiceGraphSnapshot | null> {
  const invoice = await em.findOne(SalesInvoice, { id, deletedAt: null });
  if (!invoice) return null;
  const lines = await em.find(
    SalesInvoiceLine,
    { invoice: invoice, organizationId: invoice.organizationId, tenantId: invoice.tenantId },
    { orderBy: { lineNumber: "asc" } },
  );
  const [invoiceCustomFields] = await Promise.all([
    loadCustomFieldValues({
      em,
      entityId: E.sales.sales_invoice,
      recordIds: [invoice.id],
      tenantIdByRecord: { [invoice.id]: invoice.tenantId },
      organizationIdByRecord: { [invoice.id]: invoice.organizationId },
    }),
  ]);
  return {
    invoice: {
      id: invoice.id,
      organizationId: invoice.organizationId,
      tenantId: invoice.tenantId,
      invoiceNumber: invoice.invoiceNumber,
      orderId: invoice.order?.id ?? null,
      statusEntryId: invoice.statusEntryId ?? null,
      status: invoice.status ?? null,
      issueDate: invoice.issueDate ? new Date(invoice.issueDate) : null,
      dueDate: invoice.dueDate ? new Date(invoice.dueDate) : null,
      currencyCode: invoice.currencyCode,
      subtotalNetAmount: String(invoice.subtotalNetAmount),
      subtotalGrossAmount: String(invoice.subtotalGrossAmount),
      discountTotalAmount: String(invoice.discountTotalAmount),
      taxTotalAmount: String(invoice.taxTotalAmount),
      grandTotalNetAmount: String(invoice.grandTotalNetAmount),
      grandTotalGrossAmount: String(invoice.grandTotalGrossAmount),
      paidTotalAmount: String(invoice.paidTotalAmount),
      outstandingAmount: String(invoice.outstandingAmount),
      metadata: cloneJson(invoice.metadata ?? null),
      customFieldSetId: invoice.customFieldSetId ?? null,
      customFields: invoiceCustomFields[invoice.id] ?? null,
    },
    lines: lines.map((line) => ({
      id: line.id,
      orderLineId: line.orderLine?.id ?? null,
      lineNumber: line.lineNumber,
      kind: line.kind ?? "product",
      serviceId: line.serviceId ?? null,
      name: line.name ?? null,
      sku: line.sku ?? null,
      description: line.description ?? null,
      quantity: String(line.quantity),
      quantityUnit: line.quantityUnit ?? null,
      normalizedQuantity: String(line.normalizedQuantity),
      normalizedUnit: line.normalizedUnit ?? null,
      uomSnapshot: cloneJson(line.uomSnapshot ?? null),
      currencyCode: line.currencyCode,
      unitPriceNet: String(line.unitPriceNet),
      unitPriceGross: String(line.unitPriceGross),
      discountAmount: String(line.discountAmount),
      discountPercent: String(line.discountPercent),
      taxRate: String(line.taxRate),
      taxAmount: String(line.taxAmount),
      totalNetAmount: String(line.totalNetAmount),
      totalGrossAmount: String(line.totalGrossAmount),
      metadata: cloneJson(line.metadata ?? null),
    })),
  };
}

async function loadCreditMemoSnapshot(
  em: EntityManager,
  id: string,
): Promise<CreditMemoGraphSnapshot | null> {
  const creditMemo = await em.findOne(SalesCreditMemo, { id, deletedAt: null });
  return creditMemo ? snapshotCreditMemoGraph(em, creditMemo) : null;
}

function snapshotCreditMemoHeader(
  creditMemo: SalesCreditMemo,
  customFields: CreditMemoGraphSnapshot["creditMemo"]["customFields"],
): CreditMemoGraphSnapshot["creditMemo"] {
  return {
    id: creditMemo.id,
    organizationId: creditMemo.organizationId,
    tenantId: creditMemo.tenantId,
    creditMemoNumber: creditMemo.creditMemoNumber,
    orderId: creditMemo.order?.id ?? null,
    invoiceId: creditMemo.invoice?.id ?? null,
    statusEntryId: creditMemo.statusEntryId ?? null,
    status: creditMemo.status ?? null,
    reason: creditMemo.reason ?? null,
    issueDate: creditMemo.issueDate ?? null,
    currencyCode: creditMemo.currencyCode,
    subtotalNetAmount: String(creditMemo.subtotalNetAmount),
    subtotalGrossAmount: String(creditMemo.subtotalGrossAmount),
    taxTotalAmount: String(creditMemo.taxTotalAmount),
    grandTotalNetAmount: String(creditMemo.grandTotalNetAmount),
    grandTotalGrossAmount: String(creditMemo.grandTotalGrossAmount),
    metadata: cloneJson(creditMemo.metadata ?? null),
    customFieldSetId: creditMemo.customFieldSetId ?? null,
    customFields,
    updatedAt: creditMemo.updatedAt ?? null,
  };
}

async function snapshotCreditMemoGraph(
  em: EntityManager,
  creditMemo: SalesCreditMemo,
): Promise<CreditMemoGraphSnapshot> {
  const scope = { tenantId: creditMemo.tenantId, organizationId: creditMemo.organizationId };
  const lines = await findWithDecryption(
    em,
    SalesCreditMemoLine,
    { creditMemo, ...scope },
    { orderBy: { lineNumber: "asc" } },
    scope,
  );
  const customFields = await loadCustomFieldValues({
    em,
    entityId: E.sales.sales_credit_memo,
    recordIds: [creditMemo.id],
    tenantIdByRecord: { [creditMemo.id]: scope.tenantId },
    organizationIdByRecord: { [creditMemo.id]: scope.organizationId },
  });
  return {
    creditMemo: snapshotCreditMemoHeader(creditMemo, customFields[creditMemo.id] ?? null),
    lines: lines.map((line) => ({
      id: line.id,
      orderLineId: line.orderLineId ?? null,
      lineNumber: line.lineNumber,
      kind: line.kind ?? "product",
      serviceId: line.serviceId ?? null,
      name: line.name ?? null,
      sku: line.sku ?? null,
      description: line.description ?? null,
      quantity: String(line.quantity),
      quantityUnit: line.quantityUnit ?? null,
      normalizedQuantity: String(line.normalizedQuantity),
      normalizedUnit: line.normalizedUnit ?? null,
      uomSnapshot: line.uomSnapshot ?? null,
      currencyCode: line.currencyCode,
      unitPriceNet: String(line.unitPriceNet),
      unitPriceGross: String(line.unitPriceGross),
      taxRate: String(line.taxRate),
      taxAmount: String(line.taxAmount),
      totalNetAmount: String(line.totalNetAmount),
      totalGrossAmount: String(line.totalGrossAmount),
      metadata: line.metadata ?? null,
    })),
  };
}

type DeletableEntity = {
  id?: string;
  organizationId?: string | null;
  tenantId?: string | null;
};

async function queueDeletionSideEffects(
  dataEngine: DataEngine,
  entities: DeletableEntity[] | DeletableEntity | null | undefined,
  entityType: string,
): Promise<void> {
  if (!entities) return;
  const list = Array.isArray(entities) ? entities : [entities];
  const tasks: Array<Promise<void>> = [];
  for (const entity of list) {
    if (!entity) continue;
    const id = typeof entity.id === "string" ? entity.id : null;
    if (!id) continue;
    tasks.push(
      emitCrudSideEffects({
        dataEngine,
        action: "deleted",
        entity,
        identifiers: {
          id,
          organizationId: entity.organizationId ?? null,
          tenantId: entity.tenantId ?? null,
        },
        indexer: { entityType },
      }),
    );
  }
  if (tasks.length) await Promise.all(tasks);
}

function toNumeric(value: string | number | null | undefined): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim().length) {
    const parsed = Number(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

const UNIT_DICTIONARY_KEYS = ["unit", "units", "measurement_units"] as const;
const UOM_NORMALIZED_SCALE = 6;
const UOM_NORMALIZED_MAX = 1_000_000_000_000;
const UNIT_PRICE_AUTOCONVERT_SCALE = 4;

type ProductUomState = {
  productId: string;
  baseUnitCode: string | null;
  defaultSalesUnit: string | null;
  unitPriceEnabled: boolean;
  unitPriceReferenceUnit: ReferenceUnitCode | null;
  unitPriceBaseQuantity: string | null;
  conversionsByUnitKey: Map<string, CatalogUnitConversion>;
};

type UomResolver = {
  container: CommandRuntimeContext["container"];
  dictionaryPromise: Promise<Dictionary | null> | null;
  unitExistsCache: Map<string, boolean>;
  productCache: Map<string, ProductUomState | null>;
};

type NormalizeLineUomInput = {
  em: EntityManager;
  resolver: UomResolver;
  organizationId: string;
  tenantId: string;
  amountDecimalPlaces?: number;
  line: {
    productId?: string | null;
    productVariantId?: string | null;
    quantity?: number | string | null;
    quantityUnit?: string | null;
    unitPriceNet?: number | null;
    unitPriceNetExact?: string | null;
    unitPriceGross?: number | null;
    unitPriceGrossExact?: string | null;
    normalizedQuantity?: number | string | null;
    normalizedUnit?: string | null;
    uomSnapshot?: Record<string, unknown> | null;
  };
};

function createUomResolver(container: CommandRuntimeContext["container"]): UomResolver {
  return {
    container,
    dictionaryPromise: null,
    unitExistsCache: new Map<string, boolean>(),
    productCache: new Map<string, ProductUomState | null>(),
  };
}

function normalizeUnitCode(value: unknown): string | null {
  return canonicalizeUnitCode(value);
}

function unitLookupKey(value: string | null | undefined): string | null {
  return toUnitLookupKey(value);
}

function roundNormalizedQuantity(value: number): number {
  const factor = 10 ** UOM_NORMALIZED_SCALE;
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * factor) / factor;
}

function assertNormalizedPrecision(value: number) {
  if (!Number.isFinite(value) || Math.abs(value) >= UOM_NORMALIZED_MAX) {
    throw new CrudHttpError(422, { error: "uom.precision_overflow" });
  }
}

function toOptionalNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim().length) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function resolveSnapshotToBaseFactor(snapshot: unknown): number {
  if (!snapshot || typeof snapshot !== "object") return 1;
  const payload = snapshot as Record<string, unknown>;
  const factor = toOptionalNumber(payload.toBaseFactor ?? payload.to_base_factor);
  if (!Number.isFinite(factor) || !factor || factor <= 0) return 1;
  return factor;
}

function roundAutoConvertedUnitPrice(
  value: string,
  amountDecimalPlaces?: number,
): string | null {
  const parsed = parseDecimal(value);
  if (!parsed || parsed.lt(0)) return null;
  const decimalPlaces = Math.max(UNIT_PRICE_AUTOCONVERT_SCALE, amountDecimalPlaces ?? 0);
  return decimalToString(roundDecimal(parsed, decimalPlaces));
}

export function convertLineUnitPricesOnUnitChange(params: {
  existingSnapshot: SalesLineSnapshot | null;
  nextQuantityUnit: string | null;
  nextUomSnapshot: SalesLineUomSnapshot | Record<string, unknown> | null;
  unitPriceNet: number | null;
  unitPriceNetExact?: string | null;
  unitPriceGross: number | null;
  unitPriceGrossExact?: string | null;
  amountDecimalPlaces?: number;
}): {
  unitPriceNet: number | null;
  unitPriceNetExact?: string | null;
  unitPriceGross: number | null;
  unitPriceGrossExact?: string | null;
  didConvert: boolean;
} {
  if (!params.existingSnapshot) {
    return {
      unitPriceNet: params.unitPriceNet,
      unitPriceGross: params.unitPriceGross,
      didConvert: false,
    };
  }
  const existingUnitPriceNet =
    typeof params.existingSnapshot.unitPriceNet === "number" &&
    Number.isFinite(params.existingSnapshot.unitPriceNet)
      ? params.existingSnapshot.unitPriceNet
      : null;
  const existingUnitPriceGross =
    typeof params.existingSnapshot.unitPriceGross === "number" &&
    Number.isFinite(params.existingSnapshot.unitPriceGross)
      ? params.existingSnapshot.unitPriceGross
      : null;
  const samePrice = (
    next: number | null,
    nextExact: string | null | undefined,
    existing: number | null,
    existingExact: string | null | undefined,
  ): boolean => {
    if (next === null || existing === null) return next === existing;
    return decimalsEqual(exactFor(next, nextExact) ?? next, exactFor(existing, existingExact) ?? existing);
  };
  const shouldConvertNet =
    params.unitPriceNet === null ||
    samePrice(
      params.unitPriceNet,
      params.unitPriceNetExact,
      existingUnitPriceNet,
      params.existingSnapshot.unitPriceNetExact,
    );
  const shouldConvertGross =
    params.unitPriceGross === null ||
    samePrice(
      params.unitPriceGross,
      params.unitPriceGrossExact,
      existingUnitPriceGross,
      params.existingSnapshot.unitPriceGrossExact,
    );
  if (!shouldConvertNet && !shouldConvertGross) {
    return {
      unitPriceNet: params.unitPriceNet,
      unitPriceGross: params.unitPriceGross,
      didConvert: false,
    };
  }
  const previousUnit = normalizeUnitCode(params.existingSnapshot?.quantityUnit ?? null);
  const nextUnit = normalizeUnitCode(params.nextQuantityUnit);
  if (!previousUnit || !nextUnit || previousUnit === nextUnit) {
    return {
      unitPriceNet: params.unitPriceNet,
      unitPriceGross: params.unitPriceGross,
      didConvert: false,
    };
  }
  const previousFactor = resolveSnapshotToBaseFactor(
    params.existingSnapshot?.uomSnapshot ?? null,
  );
  const nextFactor = resolveSnapshotToBaseFactor(params.nextUomSnapshot);
  if (
    !Number.isFinite(previousFactor) ||
    previousFactor <= 0 ||
    !Number.isFinite(nextFactor) ||
    nextFactor <= 0
  ) {
    return {
      unitPriceNet: params.unitPriceNet,
      unitPriceGross: params.unitPriceGross,
      didConvert: false,
    };
  }
  const convertAmount = (
    value: number | null,
    exact: string | null | undefined,
    shouldConvert: boolean,
  ): string | null => {
    if (value === null || !Number.isFinite(value)) return null;
    const source = exactFor(value, exact) ?? "0";
    if (!shouldConvert) return source;
    const converted = roundAutoConvertedUnitPrice(
      decimalToString(
        divideDecimals(source, previousFactor, FX_DECIMAL_PLACES).times(nextFactor),
      ),
      params.amountDecimalPlaces,
    );
    return converted ?? source;
  };
  const nextUnitPriceNetExact = convertAmount(
    params.unitPriceNet,
    params.unitPriceNetExact,
    shouldConvertNet,
  );
  const nextUnitPriceGrossExact = convertAmount(
    params.unitPriceGross,
    params.unitPriceGrossExact,
    shouldConvertGross,
  );
  const nextUnitPriceNet =
    nextUnitPriceNetExact === null ? params.unitPriceNet : decimalToNumber(nextUnitPriceNetExact);
  const nextUnitPriceGross =
    nextUnitPriceGrossExact === null ? params.unitPriceGross : decimalToNumber(nextUnitPriceGrossExact);
  const didConvert =
    nextUnitPriceNet !== params.unitPriceNet ||
    nextUnitPriceGross !== params.unitPriceGross;
  return {
    unitPriceNet: nextUnitPriceNet,
    unitPriceNetExact: nextUnitPriceNetExact,
    unitPriceGross: nextUnitPriceGross,
    unitPriceGrossExact: nextUnitPriceGrossExact,
    didConvert,
  };
}

function resolveReferenceUnit(
  value: unknown,
): ReferenceUnitCode | null {
  const normalized = toUnitLookupKey(value);
  if (!normalized) return null;
  if (!isValidReferenceUnitCode(normalized)) return null;
  return normalized;
}

async function resolveUnitDictionaryScoped(
  em: EntityManager,
  organizationId: string,
  tenantId: string,
): Promise<Dictionary | null> {
  return findOneWithDecryption(
    em,
    Dictionary,
    {
      organizationId,
      tenantId,
      key: { $in: [...UNIT_DICTIONARY_KEYS] },
      deletedAt: null,
      isActive: true,
    },
    { orderBy: { createdAt: "asc" } },
  );
}

async function assertUnitExists(
  em: EntityManager,
  resolver: UomResolver,
  organizationId: string,
  tenantId: string,
  unitCode: string,
): Promise<void> {
  const normalizedCode = unitLookupKey(unitCode);
  if (!normalizedCode) return;
  const rawUnitCode = unitCode.trim();
  if (!resolver.dictionaryPromise) {
    resolver.dictionaryPromise = resolveUnitDictionaryScoped(
      em,
      organizationId,
      tenantId,
    );
  }
  const dictionary = await resolver.dictionaryPromise;
  if (!dictionary) {
    throw new CrudHttpError(400, { error: "uom.unit_not_found" });
  }
  const cacheKey = `${dictionary.id}:${normalizedCode}`;
  if (resolver.unitExistsCache.has(cacheKey)) {
    if (!resolver.unitExistsCache.get(cacheKey)) {
      throw new CrudHttpError(400, { error: "uom.unit_not_found" });
    }
    return;
  }
  const entry = await findOneWithDecryption(em, DictionaryEntry, {
    dictionary,
    organizationId: dictionary.organizationId,
    tenantId: dictionary.tenantId,
    $or: [{ normalizedValue: normalizedCode }, { value: rawUnitCode }],
  });
  const exists = !!entry;
  resolver.unitExistsCache.set(cacheKey, exists);
  if (!exists) {
    throw new CrudHttpError(400, { error: "uom.unit_not_found" });
  }
}

async function resolveProductUomState(
  em: EntityManager,
  resolver: UomResolver,
  organizationId: string,
  tenantId: string,
  productId: string,
): Promise<ProductUomState | null> {
  if (resolver.productCache.has(productId)) {
    return resolver.productCache.get(productId) ?? null;
  }
  const reader = resolver.container.resolve<CatalogReferenceReader>(
    "catalogReferenceReader",
    { allowUnregistered: true },
  );
  const product = await reader?.loadProductUnits(em, { organizationId, tenantId }, productId);
  if (!product) {
    resolver.productCache.set(productId, null);
    return null;
  }
  const conversionsByUnitKey = new Map<string, CatalogUnitConversion>();
  for (const conversion of product.conversions) {
    const key = unitLookupKey(conversion.unitCode);
    if (!key) continue;
    conversionsByUnitKey.set(key, conversion);
  }
  const state: ProductUomState = {
    productId: product.id,
    baseUnitCode: normalizeUnitCode(product.defaultUnit ?? null),
    defaultSalesUnit: normalizeUnitCode(product.defaultSalesUnit ?? null),
    unitPriceEnabled: Boolean(product.unitPriceEnabled),
    unitPriceReferenceUnit: resolveReferenceUnit(
      product.unitPriceReferenceUnit,
    ),
    unitPriceBaseQuantity: product.unitPriceBaseQuantity ?? null,
    conversionsByUnitKey,
  };
  resolver.productCache.set(productId, state);
  return state;
}

export function buildUnitPriceReferenceSnapshot(params: {
  product: ProductUomState;
  toBaseFactor: number;
  unitPriceNet: string | null;
  unitPriceGross: string | null;
  amountDecimalPlaces?: number;
}) {
  if (!params.product.unitPriceEnabled) return undefined;
  const baseQuantity = parseDecimal(params.product.unitPriceBaseQuantity);
  const output: NonNullable<SalesLineUomSnapshot["unitPriceReference"]> = {
    enabled: true,
    referenceUnitCode: params.product.unitPriceReferenceUnit ?? null,
    baseQuantity: params.product.unitPriceBaseQuantity ?? null,
  };
  if (
    !params.product.unitPriceReferenceUnit ||
    params.toBaseFactor <= 0 ||
    baseQuantity === null ||
    baseQuantity.lte(0)
  ) {
    return output;
  }
  const decimalPlaces = params.amountDecimalPlaces ?? DEFAULT_AMOUNT_DECIMAL_PLACES;
  const perReference = (unitPrice: string) =>
    decimalToString(
      roundDecimal(
        divideDecimals(multiplyDecimals(unitPrice, baseQuantity), params.toBaseFactor, FX_DECIMAL_PLACES),
        decimalPlaces,
      ),
    );
  if (params.unitPriceGross !== null) {
    output.grossPerReference = perReference(params.unitPriceGross);
  }
  if (params.unitPriceNet !== null) {
    output.netPerReference = perReference(params.unitPriceNet);
  }
  return output;
}

async function normalizeLineUom(input: NormalizeLineUomInput): Promise<{
  quantity: number;
  quantityUnit: string | null;
  normalizedQuantity: number;
  normalizedUnit: string | null;
  uomSnapshot: SalesLineUomSnapshot | null;
}> {
  const quantity = toNumeric(input.line.quantity);
  const existingSnapshot =
    input.line.uomSnapshot && typeof input.line.uomSnapshot === "object"
      ? (cloneJson(input.line.uomSnapshot) as SalesLineUomSnapshot)
      : null;
  const productId =
    typeof input.line.productId === "string" ? input.line.productId : null;
  const variantId =
    typeof input.line.productVariantId === "string"
      ? input.line.productVariantId
      : null;
  const enteredUnitInput = normalizeUnitCode(input.line.quantityUnit);
  if (!productId) {
    if (enteredUnitInput) {
      await assertUnitExists(
        input.em,
        input.resolver,
        input.organizationId,
        input.tenantId,
        enteredUnitInput,
      );
    }
    const normalizedQuantity = toNumeric(
      input.line.normalizedQuantity ?? quantity,
    );
    assertNormalizedPrecision(normalizedQuantity);
    return {
      quantity,
      quantityUnit: enteredUnitInput ?? null,
      normalizedQuantity,
      normalizedUnit:
        normalizeUnitCode(input.line.normalizedUnit) ??
        enteredUnitInput ??
        null,
      uomSnapshot: existingSnapshot ?? {
        version: 1,
        productId: null,
        productVariantId: variantId,
        baseUnitCode:
          normalizeUnitCode(input.line.normalizedUnit) ??
          enteredUnitInput ??
          null,
        enteredUnitCode: enteredUnitInput,
        enteredQuantity: toNumericString(quantity) ?? "0",
        toBaseFactor: "1",
        normalizedQuantity: toNumericString(normalizedQuantity) ?? "0",
        rounding: { mode: "half_up", scale: UOM_NORMALIZED_SCALE },
        source: { conversionId: null, resolvedAt: new Date().toISOString() },
      },
    };
  }

  const productState = await resolveProductUomState(
    input.em,
    input.resolver,
    input.organizationId,
    input.tenantId,
    productId,
  );
  if (!productState) {
    if (enteredUnitInput) {
      await assertUnitExists(
        input.em,
        input.resolver,
        input.organizationId,
        input.tenantId,
        enteredUnitInput,
      );
    }
    const normalizedQuantity = toNumeric(
      input.line.normalizedQuantity ?? quantity,
    );
    assertNormalizedPrecision(normalizedQuantity);
    return {
      quantity,
      quantityUnit: enteredUnitInput ?? null,
      normalizedQuantity,
      normalizedUnit:
        normalizeUnitCode(input.line.normalizedUnit) ??
        enteredUnitInput ??
        null,
      uomSnapshot: existingSnapshot,
    };
  }

  const baseUnitCode = productState.baseUnitCode;
  const enteredUnitCode =
    enteredUnitInput ??
    productState.defaultSalesUnit ??
    baseUnitCode ??
    normalizeUnitCode(input.line.normalizedUnit);
  if (enteredUnitCode) {
    await assertUnitExists(
      input.em,
      input.resolver,
      input.organizationId,
      input.tenantId,
      enteredUnitCode,
    );
  }
  if (baseUnitCode) {
    await assertUnitExists(
      input.em,
      input.resolver,
      input.organizationId,
      input.tenantId,
      baseUnitCode,
    );
  }

  if (!baseUnitCode) {
    const requiresBase =
      Boolean(enteredUnitCode) ||
      productState.conversionsByUnitKey.size > 0 ||
      Boolean(productState.defaultSalesUnit);
    if (requiresBase) {
      throw new CrudHttpError(400, { error: "uom.default_unit_missing" });
    }
    const normalizedQuantity = toNumeric(
      input.line.normalizedQuantity ?? quantity,
    );
    assertNormalizedPrecision(normalizedQuantity);
    return {
      quantity,
      quantityUnit: enteredUnitCode ?? null,
      normalizedQuantity,
      normalizedUnit:
        normalizeUnitCode(input.line.normalizedUnit) ?? enteredUnitCode ?? null,
      uomSnapshot: existingSnapshot,
    };
  }

  const resolvedEnteredUnit = enteredUnitCode ?? baseUnitCode;
  const enteredKey = unitLookupKey(resolvedEnteredUnit);
  const baseKey = unitLookupKey(baseUnitCode);
  let toBaseFactor = 1;
  let conversionId: string | null = null;
  if (enteredKey && baseKey && enteredKey !== baseKey) {
    const conversion = productState.conversionsByUnitKey.get(enteredKey);
    if (!conversion) {
      throw new CrudHttpError(400, { error: "uom.conversion_not_found" });
    }
    toBaseFactor = toNumeric(conversion.toBaseFactor);
    conversionId = conversion.id;
  }
  if (!Number.isFinite(toBaseFactor) || toBaseFactor <= 0) {
    throw new CrudHttpError(400, { error: "uom.invalid_factor" });
  }
  const normalizedQuantity = roundNormalizedQuantity(quantity * toBaseFactor);
  assertNormalizedPrecision(normalizedQuantity);
  const unitPriceReference = buildUnitPriceReferenceSnapshot({
    product: productState,
    toBaseFactor,
    unitPriceNet: resolveExactDecimal(input.line.unitPriceNetExact, toOptionalNumber(input.line.unitPriceNet)),
    unitPriceGross: resolveExactDecimal(input.line.unitPriceGrossExact, toOptionalNumber(input.line.unitPriceGross)),
    amountDecimalPlaces: input.amountDecimalPlaces,
  });
  const snapshot: SalesLineUomSnapshot = {
    version: 1,
    productId,
    productVariantId: variantId,
    baseUnitCode,
    enteredUnitCode: resolvedEnteredUnit,
    enteredQuantity: toNumericString(quantity) ?? "0",
    toBaseFactor: toNumericString(toBaseFactor) ?? "1",
    normalizedQuantity: toNumericString(normalizedQuantity) ?? "0",
    rounding: {
      mode: "half_up",
      scale: UOM_NORMALIZED_SCALE,
    },
    source: {
      conversionId,
      resolvedAt: new Date().toISOString(),
    },
    ...(unitPriceReference ? { unitPriceReference } : {}),
  };

  return {
    quantity,
    quantityUnit: resolvedEnteredUnit,
    normalizedQuantity,
    normalizedUnit: baseUnitCode,
    uomSnapshot: snapshot,
  };
}

function normalizeShippingMethodContext(
  snapshot: Record<string, unknown> | null | undefined,
  id?: string | null,
  code?: string | null,
  currencyCode?: string,
): ShippingMethodContext | null {
  const sanitized = sanitizeMethodSnapshot("shipping", snapshot);
  if (!sanitized) return null;
  const providerSettings = sanitized.providerSettings ?? null;
  return {
    id: (sanitized.id as string | undefined) ?? id ?? null,
    code: typeof sanitized.code === "string" ? sanitized.code : (code ?? null),
    name: typeof sanitized.name === "string" ? sanitized.name : null,
    providerKey:
      typeof sanitized.providerKey === "string" ? sanitized.providerKey : null,
    currencyCode:
      typeof sanitized.currencyCode === "string"
        ? sanitized.currencyCode
        : (currencyCode ?? null),
    baseRateNet: toNumeric(
      (sanitized.baseRateNet ?? sanitized.base_rate_net) as
        | string
        | number
        | null,
    ),
    baseRateGross: toNumeric(
      (sanitized.baseRateGross ?? sanitized.base_rate_gross) as
        | string
        | number
        | null,
    ),
    baseRateNetExact: toNumericString(
      (sanitized.baseRateNet ?? sanitized.base_rate_net) as
        | string
        | number
        | null,
    ),
    baseRateGrossExact: toNumericString(
      (sanitized.baseRateGross ?? sanitized.base_rate_gross) as
        | string
        | number
        | null,
    ),
    metadata: null,
    providerSettings:
      providerSettings && typeof providerSettings === "object"
        ? cloneJson(providerSettings as Record<string, unknown>)
        : null,
  };
}

function normalizePaymentMethodContext(
  snapshot: Record<string, unknown> | null | undefined,
  id?: string | null,
  code?: string | null,
): PaymentMethodContext | null {
  const sanitized = sanitizeMethodSnapshot("payment", snapshot);
  if (!sanitized) return null;
  const providerSettings = sanitized.providerSettings ?? null;
  return {
    id: (sanitized.id as string | undefined) ?? id ?? null,
    code: typeof sanitized.code === "string" ? sanitized.code : (code ?? null),
    name: typeof sanitized.name === "string" ? sanitized.name : null,
    providerKey:
      typeof sanitized.providerKey === "string" ? sanitized.providerKey : null,
    terms: typeof sanitized.terms === "string" ? sanitized.terms : null,
    metadata: null,
    providerSettings:
      providerSettings && typeof providerSettings === "object"
        ? cloneJson(providerSettings as Record<string, unknown>)
        : null,
  };
}

function buildProviderContext(params: {
  shippingSnapshot?: Record<string, unknown> | null;
  paymentSnapshot?: Record<string, unknown> | null;
  shippingMethodId?: string | null;
  paymentMethodId?: string | null;
  shippingMethodCode?: string | null;
  paymentMethodCode?: string | null;
  currencyCode: string;
}) {
  return {
    shippingMethod: normalizeShippingMethodContext(
      params.shippingSnapshot,
      params.shippingMethodId,
      params.shippingMethodCode,
      params.currencyCode,
    ),
    paymentMethod: normalizePaymentMethodContext(
      params.paymentSnapshot,
      params.paymentMethodId,
      params.paymentMethodCode,
    ),
  };
}

function buildCalculationContext(params: {
  tenantId: string;
  organizationId: string;
  currencyCode: string;
  shippingSnapshot?: Record<string, unknown> | null;
  paymentSnapshot?: Record<string, unknown> | null;
  shippingMethodId?: string | null;
  paymentMethodId?: string | null;
  shippingMethodCode?: string | null;
  paymentMethodCode?: string | null;
}) {
  return {
    tenantId: params.tenantId,
    organizationId: params.organizationId,
    currencyCode: params.currencyCode,
    metadata: buildProviderContext({
      shippingSnapshot: params.shippingSnapshot,
      paymentSnapshot: params.paymentSnapshot,
      shippingMethodId: params.shippingMethodId,
      paymentMethodId: params.paymentMethodId,
      shippingMethodCode: params.shippingMethodCode,
      paymentMethodCode: params.paymentMethodCode,
      currencyCode: params.currencyCode,
    }),
  };
}

function mapOrderAdjustmentToDraft(
  adjustment: SalesOrderAdjustment,
): SalesAdjustmentDraft {
  return {
    id: adjustment.id,
    scope: adjustment.scope ?? "order",
    kind: adjustment.kind,
    code: adjustment.code ?? null,
    label: adjustment.label ?? null,
    calculatorKey: adjustment.calculatorKey ?? null,
    promotionId: adjustment.promotionId ?? null,
    rate: toNumeric(adjustment.rate),
    amountNet: toNumeric(adjustment.amountNet),
    amountNetExact: toNumericString(adjustment.amountNet) ?? "0",
    amountGross: toNumeric(adjustment.amountGross),
    amountGrossExact: toNumericString(adjustment.amountGross) ?? "0",
    currencyCode: adjustment.currencyCode ?? null,
    metadata: adjustment.metadata
      ? sanitizeProviderAdjustmentMetadata(adjustment.calculatorKey ?? null, cloneJson(adjustment.metadata))
      : null,
    position: adjustment.position ?? 0,
  };
}

function mapQuoteAdjustmentToDraft(
  adjustment: SalesQuoteAdjustment,
): SalesAdjustmentDraft {
  return {
    id: adjustment.id,
    scope: adjustment.scope ?? "order",
    kind: adjustment.kind,
    code: adjustment.code ?? null,
    label: adjustment.label ?? null,
    calculatorKey: adjustment.calculatorKey ?? null,
    promotionId: adjustment.promotionId ?? null,
    rate: toNumeric(adjustment.rate),
    amountNet: toNumeric(adjustment.amountNet),
    amountNetExact: toNumericString(adjustment.amountNet) ?? "0",
    amountGross: toNumeric(adjustment.amountGross),
    amountGrossExact: toNumericString(adjustment.amountGross) ?? "0",
    currencyCode: adjustment.currencyCode ?? null,
    metadata: adjustment.metadata
      ? sanitizeProviderAdjustmentMetadata(adjustment.calculatorKey ?? null, cloneJson(adjustment.metadata))
      : null,
    position: adjustment.position ?? 0,
  };
}

export async function emitTotalsCalculated(
  eventBus: EventBus | null | undefined,
  payload: {
    documentKind: SalesDocumentKind;
    documentId: string;
    organizationId: string;
    tenantId: string;
    customerId?: string | null;
    totals: SalesDocumentCalculationResult["totals"];
    lineCount: number;
  },
): Promise<void> {
  if (!eventBus) return;
  // Trusted scope (#7174): pass the document's own tenantId/organizationId as EmitOptions, not
  // just in the payload. Subscribers (e.g. outbound webhook dispatch) read ctx.tenantId, which
  // the bus populates from options — never from payload — for a non-broadcast event like this.
  await eventBus.emitEvent("sales.document.totals.calculated", payload, {
    tenantId: payload.tenantId,
    organizationId: payload.organizationId,
  });
}

function isStoredRowSourcedLine(line: DocumentLineCreateInput): boolean {
  return (
    (line as Pick<SalesLineSnapshot, "discountAmountFromStoredRow">)
      .discountAmountFromStoredRow === true
  );
}

function isStoredRowSourcedTotalsLine(line: DocumentLineCreateInput): boolean {
  return (
    (line as Pick<SalesLineSnapshot, "totalsFromStoredRow">)
      .totalsFromStoredRow === true
  );
}

/**
 * Exact decimal string for `value`: the first candidate whose float equals it
 * (so digits beyond float precision survive), else `value` itself.
 */
function exactFor(value: number | null | undefined, ...candidates: unknown[]): string | null {
  if (value === null || value === undefined) return null;
  for (const candidate of candidates) {
    const exact = parseDecimal(candidate);
    if (exact && decimalToNumber(exact) === value) return decimalToString(exact);
  }
  return toNumericString(value);
}

function rawListItem(raw: unknown, key: string, index: number): unknown {
  if (!raw || typeof raw !== "object") return undefined;
  const list = (raw as Record<string, unknown>)[key];
  return Array.isArray(list) ? list[index] : undefined;
}

function createLineSnapshotFromInput(
  line: DocumentLineCreateInput,
  lineNumber: number,
): SalesLineSnapshot {
  const quantity = Number(line.quantity ?? 0);
  const normalizedQuantity = toNumeric(
    line.normalizedQuantity ?? quantity,
  );
  const lineId = (line as { id?: unknown }).id;
  return {
    ...(typeof lineId === "string" && lineId.length > 0 ? { id: lineId } : {}),
    lineNumber,
    kind: line.kind ?? "product",
    productId: line.productId ?? null,
    productVariantId: line.productVariantId ?? null,
    serviceId: line.serviceId ?? null,
    name: line.name ?? null,
    description: line.description ?? null,
    comment: line.comment ?? null,
    quantity,
    quantityUnit: line.quantityUnit ?? null,
    normalizedQuantity,
    normalizedUnit:
      typeof line.normalizedUnit === "string"
        ? line.normalizedUnit
        : (line.quantityUnit ?? null),
    uomSnapshot:
      line.uomSnapshot && typeof line.uomSnapshot === "object"
        ? cloneJson(line.uomSnapshot as Record<string, unknown>)
        : null,
    currencyCode: line.currencyCode,
    unitPriceNet: line.unitPriceNet ?? null,
    unitPriceNetExact: exactAmountString(line.unitPriceNetExact, line.unitPriceNet),
    unitPriceGross: line.unitPriceGross ?? null,
    unitPriceGrossExact: exactAmountString(line.unitPriceGrossExact, line.unitPriceGross),
    discountAmount: line.discountAmount ?? null,
    discountAmountExact: exactAmountString(line.discountAmountExact, line.discountAmount),
    // Several callers re-run an already-mapped snapshot through here — the line
    // upsert and delete paths rebuild every line of the document, not just the
    // one being edited. Those inputs already carry a line total from a stored
    // row, so their origin must survive rather than be overwritten with the
    // caller default, or the untouched lines get re-inflated by quantity on
    // every write. Exactly one of the two origin fields is ever set, which is
    // the invariant the calculation engine relies on.
    ...(isStoredRowSourcedLine(line)
      ? { discountAmountFromStoredRow: true }
      : { discountAmountBasis: line.discountAmountBasis ?? "unit" }),
    // Carried independently of the discount origin above: a line upsert can
    // take its discount from the caller while its totals still come off the
    // stored row, and only the caller half is worth reconciling (#5644).
    ...(isStoredRowSourcedTotalsLine(line) ? { totalsFromStoredRow: true } : {}),
    discountPercent: line.discountPercent ?? null,
    taxRate: line.taxRate ?? null,
    taxAmount: line.taxAmount ?? null,
    taxAmountExact: exactAmountString(line.taxAmountExact, line.taxAmount),
    totalNetAmount: line.totalNetAmount ?? null,
    totalNetAmountExact: exactAmountString(line.totalNetAmountExact, line.totalNetAmount),
    totalGrossAmount: line.totalGrossAmount ?? null,
    totalGrossAmountExact: exactAmountString(line.totalGrossAmountExact, line.totalGrossAmount),
    configuration: line.configuration ? cloneJson(line.configuration) : null,
    promotionCode: line.promotionCode ?? null,
    metadata: line.metadata ? cloneJson(line.metadata) : null,
    customFieldSetId:
      "customFieldSetId" in line
        ? ((line as any).customFieldSetId ?? null)
        : null,
    customFields:
      "customFields" in line && line.customFields
        ? cloneJson((line as any).customFields)
        : null,
    amountsMode: (line as { amountsMode?: SalesAmountsMode | null }).amountsMode ?? null,
  };
}

function createAdjustmentDraftFromInput(
  adjustment: DocumentAdjustmentCreateInput & { id?: string | null },
): SalesAdjustmentDraft {
  const lineRef =
    "quoteLineId" in adjustment
      ? (adjustment as any).quoteLineId
      : (adjustment as any).orderLineId;
  if (adjustment.scope === "line" && lineRef) {
    throw new CrudHttpError(400, {
      error: "Line-scoped adjustments are not supported yet.",
    });
  }
  return {
    id: typeof adjustment.id === "string" ? adjustment.id : undefined,
    scope: adjustment.scope ?? "order",
    kind: adjustment.kind ?? "custom",
    code: adjustment.code ?? null,
    label: adjustment.label ?? null,
    calculatorKey: adjustment.calculatorKey ?? null,
    promotionId: adjustment.promotionId ?? null,
    rate: adjustment.rate ?? null,
    amountNet: adjustment.amountNet ?? null,
    amountNetExact: exactAmountString(adjustment.amountNetExact, adjustment.amountNet),
    amountGross: adjustment.amountGross ?? null,
    amountGrossExact: exactAmountString(adjustment.amountGrossExact, adjustment.amountGross),
    currencyCode: adjustment.currencyCode ?? null,
    metadata: adjustment.metadata ? cloneJson(adjustment.metadata) : null,
    position: adjustment.position ?? 0,
  };
}

function deriveUnitAmount(
  totalExact: string | null | undefined,
  total: number,
  quantity: number | null | undefined,
  amountDecimalPlaces?: number,
): string {
  const divisor = Math.max(quantity || 1, 1);
  const totalAmount = exactAmountString(totalExact, total) ?? "0";
  const decimalPlaces = Math.max(
    DEFAULT_AMOUNT_DECIMAL_PLACES,
    amountDecimalPlaces ?? 0,
    countDecimalPlaces(totalAmount),
  );
  return decimalToString(
    roundDecimal(divideDecimals(totalAmount, divisor, FX_DECIMAL_PLACES), decimalPlaces),
  );
}

function convertLineCalculationToEntityInput(
  lineResult: SalesLineCalculationResult,
  sourceLine: DocumentLineCreateInput,
  document: { organizationId: string; tenantId: string },
  index: number,
) {
  const line = lineResult.line;
  const unitPriceNet = exactAmountString(line.unitPriceNetExact, line.unitPriceNet);
  const unitPriceGross = exactAmountString(line.unitPriceGrossExact, line.unitPriceGross);
  const amountsAreExternal = isExternalAmountsMode(line.amountsMode);
  // The gross-derived net repair heals core-owned rows; on an external line a
  // zero net is the caller's figure, not a defect to correct.
  const persistTotals = amountsAreExternal
    ? <T,>(payload: T): T => payload
    : reconcileLinePersistedTotals;
  return persistTotals({
    lineNumber: line.lineNumber ?? index + 1,
    kind: line.kind ?? "product",
    statusEntryId: sourceLine.statusEntryId ?? null,
    productId: sourceLine.productId ?? null,
    productVariantId: sourceLine.productVariantId ?? null,
    serviceId: sourceLine.serviceId ?? null,
    catalogSnapshot: sourceLine.catalogSnapshot
      ? cloneJson(sourceLine.catalogSnapshot)
      : null,
    name: line.name ?? null,
    description: line.description ?? null,
    comment: line.comment ?? null,
    quantity: toNumericString(line.quantity) ?? "0",
    quantityUnit: line.quantityUnit ?? null,
    normalizedQuantity:
      toNumericString(line.normalizedQuantity ?? line.quantity) ?? "0",
    normalizedUnit: line.normalizedUnit ?? line.quantityUnit ?? null,
    uomSnapshot:
      line.uomSnapshot && typeof line.uomSnapshot === "object"
        ? cloneJson(line.uomSnapshot as Record<string, unknown>)
        : null,
    currencyCode: line.currencyCode,
    unitPriceNet:
      unitPriceNet ??
      (line.unitPriceGross !== null && line.unitPriceGross !== undefined
        ? deriveExactLineNetFromGross(
            null,
            unitPriceGross,
            line.taxRate,
            lineResult.amountDecimalPlaces,
          )
        : deriveUnitAmount(lineResult.netAmountExact, lineResult.netAmount, line.quantity, lineResult.amountDecimalPlaces)),
    unitPriceGross:
      unitPriceGross ??
      (unitPriceNet !== null && !amountsAreExternal ? deriveGrossUnitPriceForDiscountedLine(unitPriceNet, lineResult) : null) ??
      deriveUnitAmount(lineResult.grossAmountExact, lineResult.grossAmount, line.quantity, lineResult.amountDecimalPlaces),
    discountAmount: exactAmountString(lineResult.discountAmountExact, lineResult.discountAmount) ?? "0",
    discountPercent: toNumericString(line.discountPercent) ?? "0",
    taxRate: toNumericString(line.taxRate) ?? "0",
    taxAmount: exactAmountString(lineResult.taxAmountExact, lineResult.taxAmount) ?? "0",
    totalNetAmount: exactAmountString(lineResult.netAmountExact, lineResult.netAmount) ?? "0",
    totalGrossAmount: exactAmountString(lineResult.grossAmountExact, lineResult.grossAmount) ?? "0",
    // Conditional: this converter also serves quote lines, which have no column.
    ...(line.amountsMode ? { amountsMode: line.amountsMode } : {}),
    configuration: line.configuration ? cloneJson(line.configuration) : null,
    promotionCode: line.promotionCode ?? null,
    promotionSnapshot: sourceLine.promotionSnapshot
      ? cloneJson(sourceLine.promotionSnapshot)
      : null,
    metadata: line.metadata ? cloneJson(line.metadata) : null,
    customFieldSetId: sourceLine.customFieldSetId ?? null,
    organizationId: document.organizationId,
    tenantId: document.tenantId,
  });
}

function convertAdjustmentResultToEntityInput(
  adjustment: SalesAdjustmentDraft,
  sourceAdjustment: DocumentAdjustmentCreateInput | null,
  document: { organizationId: string; tenantId: string },
  index: number,
) {
  const metadata = adjustment.metadata
    ? sanitizeProviderAdjustmentMetadata(adjustment.calculatorKey ?? null, cloneJson(adjustment.metadata))
    : null;
  const resolvedPosition =
    sourceAdjustment?.position ??
    (adjustment.position !== null && adjustment.position !== undefined
      ? adjustment.position
      : index);
  return {
    scope: adjustment.scope ?? "order",
    kind: adjustment.kind ?? "custom",
    code: adjustment.code ?? null,
    label: adjustment.label ?? null,
    calculatorKey: adjustment.calculatorKey ?? null,
    promotionId: adjustment.promotionId ?? null,
    rate: toNumericString(adjustment.rate) ?? "0",
    amountNet: exactAmountString(adjustment.amountNetExact, adjustment.amountNet) ?? "0",
    amountGross:
      exactAmountString(adjustment.amountGrossExact, adjustment.amountGross) ??
      exactAmountString(adjustment.amountNetExact, adjustment.amountNet) ??
      "0",
    currencyCode: adjustment.currencyCode ?? null,
    metadata,
    position: resolvedPosition,
    organizationId: document.organizationId,
    tenantId: document.tenantId,
  };
}

async function applyOrderLineResults(params: {
  em: EntityManager;
  order: SalesOrder;
  calculation: SalesDocumentCalculationResult;
  sourceLines: Array<DocumentLineCreateInput & { id?: string }>;
  existingLines: SalesOrderLine[];
  omnibusContext?: CommandRuntimeContext;
  replaySnapshots?: Map<string, OmnibusSnapshotTarget>;
}): Promise<void> {
  const {
    em,
    order,
    calculation,
    sourceLines,
    existingLines,
    omnibusContext,
    replaySnapshots,
  } = params;
  const existingMap = new Map(existingLines.map((line) => [line.id, line]));
  const persisted = new Set<string>();
  const snapshotLines: Array<{ line: OmnibusSnapshotTarget; sourceLine: OmnibusSourceLine }> = [];
  const statusCache = new Map<string, string | null>();
  const resolveStatus = async (entryId?: string | null) => {
    if (!entryId) return null;
    if (statusCache.has(entryId)) return statusCache.get(entryId) ?? null;
    const value = await resolveDictionaryEntryValue(em, entryId, { tenantId: order.tenantId, organizationId: order.organizationId });
    statusCache.set(entryId, value);
    return value;
  };
  for (let index = 0; index < calculation.lines.length; index += 1) {
    const lineResult = calculation.lines[index];
    const sourceLine = sourceLines[index];
    const statusEntryId = sourceLine.statusEntryId ?? null;
    const payload = convertLineCalculationToEntityInput(
      lineResult,
      sourceLine,
      order,
      index,
    );
    const existing = sourceLine.id
      ? (existingMap.get(sourceLine.id) ?? null)
      : null;
    const resolvedStatus = await resolveStatus(statusEntryId);
    const statusValue = existing && (existing.statusEntryId ?? null) === statusEntryId
      ? resolvedStatus ?? existing.status ?? null
      : await requireSalesStatusValue(statusEntryId, resolvedStatus);
    const lineEntity =
      existing ??
      em.create(SalesOrderLine, {
        order,
        id: sourceLine.id ?? undefined,
        reservedQuantity: existing?.reservedQuantity ?? "0",
        fulfilledQuantity: existing?.fulfilledQuantity ?? "0",
        invoicedQuantity: existing?.invoicedQuantity ?? "0",
        returnedQuantity: existing?.returnedQuantity ?? "0",
        createdAt: existing?.createdAt ?? new Date(),
        updatedAt: new Date(),
      });
    Object.assign(lineEntity, {
      ...payload,
      order,
      statusEntryId,
      status: statusValue,
    });
    if (!existing) {
      const replaySnapshot = replaySnapshots?.get(lineEntity.id);
      if (replaySnapshot) Object.assign(lineEntity, replaySnapshot);
      else if (omnibusContext && (sourceLine.productId || sourceLine.productVariantId)) snapshotLines.push({ line: lineEntity, sourceLine });
    }
    em.persist(lineEntity);
    const rawCustomFields = (sourceLine as any).customFields;
    if (rawCustomFields !== undefined && rawCustomFields !== null) {
      const customValues =
        rawCustomFields && typeof rawCustomFields === "object"
          ? (rawCustomFields as Record<string, unknown>)
          : {};
      await setRecordCustomFields(em, {
        entityId: E.sales.sales_order_line,
        recordId: lineEntity.id,
        organizationId: order.organizationId,
        tenantId: order.tenantId,
        values: normalizeCustomFieldValues(customValues),
      });
    }
    persisted.add(lineEntity.id);
  }
  if (omnibusContext && snapshotLines.length) {
    await applyOmnibusSnapshotsToLines({
      em: em.fork(), ctx: omnibusContext, lines: snapshotLines, document: order, documentKind: "order",
    });
  }
  for (const [id, line] of existingMap.entries()) {
    if (!persisted.has(id)) {
      em.remove(line);
    }
  }
}

async function applyQuoteLineResults(params: {
  em: EntityManager;
  quote: SalesQuote;
  calculation: SalesDocumentCalculationResult;
  sourceLines: Array<DocumentLineCreateInput & { id?: string }>;
  existingLines: SalesQuoteLine[];
  omnibusContext?: CommandRuntimeContext;
  replaySnapshots?: Map<string, OmnibusSnapshotTarget>;
}): Promise<void> {
  const {
    em,
    quote,
    calculation,
    sourceLines,
    existingLines,
    omnibusContext,
    replaySnapshots,
  } = params;
  const existingMap = new Map(existingLines.map((line) => [line.id, line]));
  const persisted = new Set<string>();
  const snapshotLines: Array<{ line: OmnibusSnapshotTarget; sourceLine: OmnibusSourceLine }> = [];
  const statusCache = new Map<string, string | null>();
  const resolveStatus = async (entryId?: string | null) => {
    if (!entryId) return null;
    if (statusCache.has(entryId)) return statusCache.get(entryId) ?? null;
    const value = await resolveDictionaryEntryValue(em, entryId, { tenantId: quote.tenantId, organizationId: quote.organizationId });
    statusCache.set(entryId, value);
    return value;
  };
  for (let index = 0; index < calculation.lines.length; index += 1) {
    const lineResult = calculation.lines[index];
    const sourceLine = sourceLines[index];
    const statusEntryId = sourceLine.statusEntryId ?? null;
    const payload = convertLineCalculationToEntityInput(
      lineResult,
      sourceLine,
      quote,
      index,
    );
    const existing = sourceLine.id
      ? (existingMap.get(sourceLine.id) ?? null)
      : null;
    const resolvedStatus = await resolveStatus(statusEntryId);
    const statusValue = existing && (existing.statusEntryId ?? null) === statusEntryId
      ? resolvedStatus ?? existing.status ?? null
      : await requireSalesStatusValue(statusEntryId, resolvedStatus);
    const lineEntity =
      existing ??
      em.create(SalesQuoteLine, {
        quote,
        id: sourceLine.id ?? undefined,
        createdAt: existing?.createdAt ?? new Date(),
        updatedAt: new Date(),
      });
    Object.assign(lineEntity, {
      ...payload,
      quote,
      statusEntryId,
      status: statusValue,
    });
    if (!existing) {
      const replaySnapshot = replaySnapshots?.get(lineEntity.id);
      if (replaySnapshot) Object.assign(lineEntity, replaySnapshot);
      else if (omnibusContext && (sourceLine.productId || sourceLine.productVariantId)) snapshotLines.push({ line: lineEntity, sourceLine });
    }
    em.persist(lineEntity);
    const rawCustomFields = (sourceLine as any).customFields;
    if (rawCustomFields !== undefined && rawCustomFields !== null) {
      const customValues =
        rawCustomFields && typeof rawCustomFields === "object"
          ? (rawCustomFields as Record<string, unknown>)
          : {};
      await setRecordCustomFields(em, {
        entityId: E.sales.sales_quote_line,
        recordId: lineEntity.id,
        organizationId: quote.organizationId,
        tenantId: quote.tenantId,
        values: normalizeCustomFieldValues(customValues),
      });
    }
    persisted.add(lineEntity.id);
  }
  if (omnibusContext && snapshotLines.length) {
    await applyOmnibusSnapshotsToLines({
      em: em.fork(), ctx: omnibusContext, lines: snapshotLines, document: quote, documentKind: "quote",
    });
  }
  for (const [id, line] of existingMap.entries()) {
    if (!persisted.has(id)) {
      em.remove(line);
    }
  }
}

async function queueCreatedLineIndexes(
  dataEngine: DataEngine,
  lines: Array<SalesOrderLine | SalesQuoteLine>,
  entityType: string,
): Promise<void> {
  for (const line of lines) {
    await emitCrudSideEffects({
      dataEngine,
      action: "created",
      entity: line,
      identifiers: { id: line.id, organizationId: line.organizationId, tenantId: line.tenantId },
      indexer: { entityType },
    });
  }
}

async function replaceQuoteLines(
  em: EntityManager,
  quote: SalesQuote,
  calculation: SalesDocumentCalculationResult,
  lineInputs: QuoteLineCreateInput[],
  omnibusContext: CommandRuntimeContext,
  replay?: DocumentCreateReplay,
): Promise<{ createdLines: SalesQuoteLine[]; linesWithCustomFields: SalesQuoteLine[] }> {
  const linesWithCustomFields: SalesQuoteLine[] = [];
  if (replay && replay.lines.length !== calculation.lines.length) {
    throw badRequest("[internal] sales document redo line count mismatch");
  }
  await em.nativeDelete(SalesQuoteLine, { quote: quote.id });
  const createdLines: SalesQuoteLine[] = [];
  const snapshotLines: Array<{ line: OmnibusSnapshotTarget; sourceLine: OmnibusSourceLine }> = [];
  const statusCache = new Map<string, string | null>();
  const resolveStatus = async (entryId?: string | null) => {
    if (!entryId) return null;
    if (statusCache.has(entryId)) return statusCache.get(entryId) ?? null;
    const value = await resolveSalesStatusValue(em, entryId, { tenantId: quote.tenantId, organizationId: quote.organizationId });
    statusCache.set(entryId, value);
    return value;
  };
  for (let index = 0; index < calculation.lines.length; index += 1) {
    const lineResult = calculation.lines[index];
    const sourceLine = lineInputs[index];
    const entityInput = convertLineCalculationToEntityInput(
      lineResult,
      sourceLine,
      quote,
      index,
    );
    const statusValue = await resolveStatus(sourceLine.statusEntryId ?? null);
    const lineEntity = em.create(SalesQuoteLine, {
      id: replay?.lines[index].id ?? randomUUID(),
      quote,
      ...entityInput,
      status: statusValue,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    if (replay) Object.assign(lineEntity, replay.lines[index].snapshot);
    else if (omnibusContext && (sourceLine.productId || sourceLine.productVariantId)) snapshotLines.push({ line: lineEntity, sourceLine });
    createdLines.push(lineEntity);
    em.persist(lineEntity);
    const { customFields } = sourceLine;
    if (customFields && Object.keys(customFields).length > 0) {
      await setRecordCustomFields(em, {
        entityId: E.sales.sales_quote_line,
        recordId: lineEntity.id,
        organizationId: quote.organizationId,
        tenantId: quote.tenantId,
        values: normalizeCustomFieldValues(customFields),
      });
      linesWithCustomFields.push(lineEntity);
    }
  }
  if (omnibusContext && snapshotLines.length) {
    await applyOmnibusSnapshotsToLines({
      em: em.fork(), ctx: omnibusContext, lines: snapshotLines, document: quote, documentKind: "quote",
    });
  }
  return { createdLines, linesWithCustomFields };
}

async function replaceQuoteAdjustments(
  em: EntityManager,
  quote: SalesQuote,
  calculation: SalesDocumentCalculationResult,
  adjustmentInputs: QuoteAdjustmentCreateInput[] | null,
): Promise<void> {
  const existing = await em.find(
    SalesQuoteAdjustment,
    { quote },
    { orderBy: { position: "asc" } },
  );
  const existingMap = new Map<string, SalesQuoteAdjustment>();
  existing.forEach((adj) => existingMap.set(adj.id, adj));
  const seen = new Set<string>();
  const adjustmentDrafts = calculation.adjustments;
  for (let index = 0; index < adjustmentDrafts.length; index += 1) {
    const draft = adjustmentDrafts[index];
    const sourceById =
      adjustmentInputs?.find((adj) => (adj as any).id === draft.id) ?? null;
    const source =
      sourceById ??
      (adjustmentInputs ? (adjustmentInputs[index] ?? null) : null);
    const entityInput = convertAdjustmentResultToEntityInput(
      draft,
      source,
      quote,
      index,
    );
    const adjustmentId =
      (draft as any).id ?? (source as any)?.id ?? randomUUID();
    const existingEntity = existingMap.get(adjustmentId);
    const entity =
      existingEntity ??
      em.create(SalesQuoteAdjustment, {
        id: adjustmentId,
        quote,
        organizationId: quote.organizationId,
        tenantId: quote.tenantId,
        createdAt: new Date(),
      });
    entity.scope = entityInput.scope;
    entity.kind = entityInput.kind;
    entity.code = entityInput.code ?? null;
    entity.label = entityInput.label ?? null;
    entity.calculatorKey = entityInput.calculatorKey ?? null;
    entity.promotionId = entityInput.promotionId ?? null;
    entity.rate = entityInput.rate ?? "0";
    entity.amountNet = entityInput.amountNet ?? "0";
    entity.amountGross =
      entityInput.amountGross ?? entityInput.amountNet ?? "0";
    entity.currencyCode = entityInput.currencyCode ?? quote.currencyCode;
    entity.metadata = entityInput.metadata ?? null;
    entity.position = entityInput.position ?? index;
    entity.updatedAt = new Date();
    entity.quoteLine = null;
    seen.add(adjustmentId);
    if (source?.customFields !== undefined) {
      await setRecordCustomFields(em, {
        entityId: E.sales.sales_quote_adjustment,
        recordId: adjustmentId,
        organizationId: quote.organizationId,
        tenantId: quote.tenantId,
        values:
          source.customFields && typeof source.customFields === "object"
            ? (source.customFields as Record<string, unknown>)
            : {},
      });
    }
    em.persist(entity);
  }

  existing.forEach((adj) => {
    if (!seen.has(adj.id)) {
      em.remove(adj);
    }
  });
}

async function replaceOrderLines(
  em: EntityManager,
  order: SalesOrder,
  calculation: SalesDocumentCalculationResult,
  lineInputs: OrderLineCreateInput[],
  omnibusContext: CommandRuntimeContext,
  replay?: DocumentCreateReplay,
): Promise<{ createdLines: SalesOrderLine[]; linesWithCustomFields: SalesOrderLine[] }> {
  const linesWithCustomFields: SalesOrderLine[] = [];
  if (replay && replay.lines.length !== calculation.lines.length) {
    throw badRequest("[internal] sales document redo line count mismatch");
  }
  await em.nativeDelete(SalesOrderLine, { order: order.id });
  const createdLines: SalesOrderLine[] = [];
  const snapshotLines: Array<{ line: OmnibusSnapshotTarget; sourceLine: OmnibusSourceLine }> = [];
  const statusCache = new Map<string, string | null>();
  const resolveStatus = async (entryId?: string | null) => {
    if (!entryId) return null;
    if (statusCache.has(entryId)) return statusCache.get(entryId) ?? null;
    const value = await resolveSalesStatusValue(em, entryId, { tenantId: order.tenantId, organizationId: order.organizationId });
    statusCache.set(entryId, value);
    return value;
  };
  for (let index = 0; index < calculation.lines.length; index += 1) {
    const lineResult = calculation.lines[index];
    const sourceLine = lineInputs[index];
    const entityInput = convertLineCalculationToEntityInput(
      lineResult,
      sourceLine,
      order,
      index,
    );
    const statusValue = await resolveStatus(sourceLine.statusEntryId ?? null);
    const lineEntity = em.create(SalesOrderLine, {
      id: replay?.lines[index].id ?? randomUUID(),
      order,
      ...entityInput,
      reservedQuantity: "0",
      fulfilledQuantity: "0",
      invoicedQuantity: "0",
      returnedQuantity: "0",
      status: statusValue,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    if (replay) Object.assign(lineEntity, replay.lines[index].snapshot);
    else if (omnibusContext && (sourceLine.productId || sourceLine.productVariantId)) snapshotLines.push({ line: lineEntity, sourceLine });
    createdLines.push(lineEntity);
    em.persist(lineEntity);
    const { customFields } = sourceLine;
    if (customFields && Object.keys(customFields).length > 0) {
      await setRecordCustomFields(em, {
        entityId: E.sales.sales_order_line,
        recordId: lineEntity.id,
        organizationId: order.organizationId,
        tenantId: order.tenantId,
        values: normalizeCustomFieldValues(customFields),
      });
      linesWithCustomFields.push(lineEntity);
    }
  }
  if (omnibusContext && snapshotLines.length) {
    await applyOmnibusSnapshotsToLines({
      em: em.fork(), ctx: omnibusContext, lines: snapshotLines, document: order, documentKind: "order",
    });
  }
  return { createdLines, linesWithCustomFields };
}

async function replaceOrderAdjustments(
  em: EntityManager,
  order: SalesOrder,
  calculation: SalesDocumentCalculationResult,
  adjustmentInputs: OrderAdjustmentCreateInput[] | null,
): Promise<void> {
  const existing = await em.find(
    SalesOrderAdjustment,
    { order },
    { orderBy: { position: "asc" } },
  );
  const existingMap = new Map<string, SalesOrderAdjustment>();
  existing.forEach((adj) => existingMap.set(adj.id, adj));
  const seen = new Set<string>();
  const adjustmentDrafts = calculation.adjustments;
  for (let index = 0; index < adjustmentDrafts.length; index += 1) {
    const draft = adjustmentDrafts[index];
    const sourceById =
      adjustmentInputs?.find((adj) => (adj as any).id === draft.id) ?? null;
    const source =
      sourceById ??
      (adjustmentInputs ? (adjustmentInputs[index] ?? null) : null);
    const entityInput = convertAdjustmentResultToEntityInput(
      draft,
      source,
      order,
      index,
    );
    const adjustmentId =
      (draft as any).id ?? (source as any)?.id ?? randomUUID();
    const existingEntity = existingMap.get(adjustmentId);
    const entity =
      existingEntity ??
      em.create(SalesOrderAdjustment, {
        id: adjustmentId,
        order,
        organizationId: order.organizationId,
        tenantId: order.tenantId,
        createdAt: new Date(),
      });
    entity.scope = entityInput.scope;
    entity.kind = entityInput.kind;
    entity.code = entityInput.code ?? null;
    entity.label = entityInput.label ?? null;
    entity.calculatorKey = entityInput.calculatorKey ?? null;
    entity.promotionId = entityInput.promotionId ?? null;
    entity.rate = entityInput.rate ?? "0";
    entity.amountNet = entityInput.amountNet ?? "0";
    entity.amountGross =
      entityInput.amountGross ?? entityInput.amountNet ?? "0";
    entity.currencyCode = entityInput.currencyCode ?? order.currencyCode;
    entity.metadata = entityInput.metadata ?? null;
    entity.position = entityInput.position ?? index;
    entity.updatedAt = new Date();
    entity.orderLine = null;
    seen.add(adjustmentId);
    if (source?.customFields !== undefined) {
      await setRecordCustomFields(em, {
        entityId: E.sales.sales_order_adjustment,
        recordId: adjustmentId,
        organizationId: order.organizationId,
        tenantId: order.tenantId,
        values:
          source.customFields && typeof source.customFields === "object"
            ? (source.customFields as Record<string, unknown>)
            : {},
      });
    }
    em.persist(entity);
  }

  existing.forEach((adj) => {
    if (!seen.has(adj.id)) {
      em.remove(adj);
    }
  });
}

function applyQuoteTotals(
  quote: SalesQuote,
  totals: SalesDocumentCalculationResult["totals"],
  lineCount: number,
): void {
  quote.subtotalNetAmount = exactAmountString(totals.subtotalNetAmountExact, totals.subtotalNetAmount) ?? "0";
  quote.subtotalGrossAmount =
    exactAmountString(totals.subtotalGrossAmountExact, totals.subtotalGrossAmount) ?? "0";
  quote.discountTotalAmount =
    exactAmountString(totals.discountTotalAmountExact, totals.discountTotalAmount) ?? "0";
  quote.taxTotalAmount = exactAmountString(totals.taxTotalAmountExact, totals.taxTotalAmount) ?? "0";
  quote.grandTotalNetAmount =
    exactAmountString(totals.grandTotalNetAmountExact, totals.grandTotalNetAmount) ?? "0";
  quote.grandTotalGrossAmount =
    exactAmountString(totals.grandTotalGrossAmountExact, totals.grandTotalGrossAmount) ?? "0";
  quote.totalsSnapshot = cloneJson(totals);
  quote.lineItemCount = lineCount;
}

function applyOrderTotals(
  order: SalesOrder,
  totals: SalesDocumentCalculationResult["totals"],
  lineCount: number,
): void {
  order.subtotalNetAmount = exactAmountString(totals.subtotalNetAmountExact, totals.subtotalNetAmount) ?? "0";
  order.subtotalGrossAmount =
    exactAmountString(totals.subtotalGrossAmountExact, totals.subtotalGrossAmount) ?? "0";
  order.discountTotalAmount =
    exactAmountString(totals.discountTotalAmountExact, totals.discountTotalAmount) ?? "0";
  order.taxTotalAmount = exactAmountString(totals.taxTotalAmountExact, totals.taxTotalAmount) ?? "0";
  order.shippingNetAmount = exactAmountString(totals.shippingNetAmountExact, totals.shippingNetAmount) ?? "0";
  order.shippingGrossAmount =
    exactAmountString(totals.shippingGrossAmountExact, totals.shippingGrossAmount) ?? "0";
  order.surchargeTotalAmount =
    exactAmountString(totals.surchargeTotalAmountExact, totals.surchargeTotalAmount) ?? "0";
  order.grandTotalNetAmount =
    exactAmountString(totals.grandTotalNetAmountExact, totals.grandTotalNetAmount) ?? "0";
  order.grandTotalGrossAmount =
    exactAmountString(totals.grandTotalGrossAmountExact, totals.grandTotalGrossAmount) ?? "0";
  order.paidTotalAmount = exactAmountString(totals.paidTotalAmountExact, totals.paidTotalAmount) ?? "0";
  order.refundedTotalAmount =
    exactAmountString(totals.refundedTotalAmountExact, totals.refundedTotalAmount) ?? "0";
  order.outstandingAmount = exactAmountString(totals.outstandingAmountExact, totals.outstandingAmount) ?? "0";
  order.totalsSnapshot = cloneJson(totals);
  order.lineItemCount = lineCount;
}

function applyOrderLineAmountsFromCalculation(params: {
  em: EntityManager;
  lines: SalesOrderLine[];
  calculation: SalesDocumentCalculationResult;
  amountsMode: SalesAmountsMode;
}): void {
  const { em, lines, calculation, amountsMode } = params;
  lines.forEach((line, index) => {
    const result = calculation.lines[index];
    if (!result) return;
    line.amountsMode = amountsMode;
    line.discountAmount = exactAmountString(result.discountAmountExact, result.discountAmount) ?? "0";
    line.taxAmount = exactAmountString(result.taxAmountExact, result.taxAmount) ?? "0";
    line.totalNetAmount = exactAmountString(result.netAmountExact, result.netAmount) ?? "0";
    line.totalGrossAmount = exactAmountString(result.grossAmountExact, result.grossAmount) ?? "0";
    em.persist(line);
  });
}

function resolveExistingPaymentTotals(order: SalesOrder) {
  return resolveOrderPaymentTotals(order);
}

async function translateQuoteNotFound(): Promise<string> {
  const { translate } = await resolveTranslations();
  return translate("sales.errors.quoteNotFound", "Sales quote not found");
}

async function translateOrderNotFound(): Promise<string> {
  const { translate } = await resolveTranslations();
  return translate("sales.errors.orderNotFound", "Sales order not found");
}

function ensureQuoteScope(
  ctx: Parameters<typeof ensureTenantScope>[0],
  organizationId: string,
  tenantId: string,
  notFoundMessage?: string,
): void {
  ensureTenantScope(ctx, tenantId, notFoundMessage);
  ensureOrganizationScope(ctx, organizationId);
}

function ensureOrderScope(
  ctx: Parameters<typeof ensureTenantScope>[0],
  organizationId: string,
  tenantId: string,
  notFoundMessage?: string,
): void {
  ensureTenantScope(ctx, tenantId, notFoundMessage);
  ensureOrganizationScope(ctx, organizationId);
}

async function ensureRecurrenceWritePermission(
  ctx: CommandRuntimeContext,
  kind: "quote" | "order",
  scope: { tenantId: string; organizationId: string },
): Promise<void> {
  if (!ctx.request) return;
  const feature = kind === "order" ? "sales.orders.manage" : "sales.quotes.manage";
  const rbac = ctx.container.resolve<RbacService>("rbacService");
  if (ctx.auth?.sub && await rbac.userHasAllFeatures(ctx.auth.sub, [feature], scope)) return;
  const { translate } = await resolveTranslations();
  throw new CrudHttpError(403, { error: translate("api.errors.forbidden", "Forbidden") });
}

async function resolveDocumentCreateNumber(
  ctx: CommandRuntimeContext,
  { organizationId, tenantId }: { organizationId: string; tenantId: string },
  kind: SalesDocumentNumberKind,
  suppliedNumber: string | undefined,
): Promise<string> {
  const scope = { organizationId, tenantId };
  ensureTenantScope(ctx, tenantId);
  ensureOrganizationScope(ctx, organizationId);
  if (suppliedNumber !== undefined) {
    await ensureDocumentNumberEditPermission(ctx, scope);
  }
  const replay = readDocumentCreateReplay(ctx, scope);
  if (replay) return replay.documentNumber;
  if (suppliedNumber !== undefined) return suppliedNumber;
  const generator = ctx.container.resolve<SalesDocumentNumberGenerator>("salesDocumentNumberGenerator");
  return (await generator.generate({ ...scope, kind })).number;
}

const SALES_DOCUMENT_NUMBER_EDIT_FEATURE = "sales.documents.number.edit";

type SalesDocumentNumberReplayConfig = {
  entityClass: typeof SalesOrder | typeof SalesQuote | typeof SalesInvoice | typeof SalesCreditMemo;
  snapshotKey: "order" | "quote" | "invoice" | "creditMemo";
  numberField: "orderNumber" | "quoteNumber" | "invoiceNumber" | "creditMemoNumber";
};

const SALES_DOCUMENT_NUMBER_REPLAY_CONFIG: Record<SalesDocumentNumberKind, SalesDocumentNumberReplayConfig> = {
  order: { entityClass: SalesOrder, snapshotKey: "order", numberField: "orderNumber" },
  quote: { entityClass: SalesQuote, snapshotKey: "quote", numberField: "quoteNumber" },
  invoice: { entityClass: SalesInvoice, snapshotKey: "invoice", numberField: "invoiceNumber" },
  credit_memo: { entityClass: SalesCreditMemo, snapshotKey: "creditMemo", numberField: "creditMemoNumber" },
};

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readRedoInputRecord(
  logEntry: CommandUndoLogEntry | null | undefined,
  explicitInput?: unknown,
): Record<string, unknown> | null {
  const direct = asPlainRecord(explicitInput);
  if (direct && Object.keys(direct).length > 0) return direct;
  const payload = asPlainRecord(logEntry?.commandPayload);
  if (!payload) return null;
  const redoInput = asPlainRecord(payload.__redoInput);
  if (redoInput) return redoInput;
  if ("undo" in payload || "value" in payload) return null;
  return payload;
}

function resolveReplayEm(ctx: CommandRuntimeContext, explicitEm?: unknown): EntityManager {
  if (explicitEm && typeof explicitEm === "object") {
    return explicitEm as EntityManager;
  }
  if (ctx.transactionalEm) return ctx.transactionalEm;
  const baseEm = ctx.container.resolve("em") as EntityManager;
  return typeof baseEm.fork === "function" ? baseEm.fork() : baseEm;
}

async function hasLiveNumberEditFeature(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
): Promise<boolean> {
  if (ctx.systemActor === true && !ctx.auth) return true;
  const actorId = readNonEmptyString(ctx.auth?.sub);
  if (!actorId) return false;
  let rbac: ReplayRbacService | null = null;
  try {
    rbac = (ctx.container.resolve("rbacService", { allowUnregistered: true }) as ReplayRbacService | undefined) ?? null;
  } catch {
    rbac = null;
  }
  if (!rbac) return false;
  if (typeof rbac.userHasAllFeaturesWithEntityManager === "function") {
    return rbac.userHasAllFeaturesWithEntityManager(em, actorId, [SALES_DOCUMENT_NUMBER_EDIT_FEATURE], scope);
  }
  if (typeof rbac.userHasAllFeatures === "function") {
    return rbac.userHasAllFeatures(actorId, [SALES_DOCUMENT_NUMBER_EDIT_FEATURE], scope);
  }
  return false;
}

async function throwDocumentNumberEditForbidden(): Promise<never> {
  const { translate } = await resolveTranslations();
  throw forbidden(translate("sales.documents.errors.number_edit_forbidden", "Document number cannot be edited."));
}

function extractDocumentHeaderRecord(
  snapshot: unknown,
  snapshotKey: SalesDocumentNumberReplayConfig["snapshotKey"],
): Record<string, unknown> | null {
  const container = asPlainRecord(snapshot);
  if (!container) return null;
  const nested = asPlainRecord(container[snapshotKey]);
  return nested ?? container;
}

async function evaluateDocumentUpdateNumberReplayAccess(
  kind: SalesDocumentNumberKind,
  params: {
    operation: "undo" | "redo";
    ctx: CommandRuntimeContext;
    logEntry: CommandUndoLogEntry;
    em: EntityManager;
    input?: unknown;
  },
): Promise<boolean> {
  const { operation, ctx, logEntry, em, input } = params;
  if (ctx.systemActor === true && !ctx.auth) return true;

  const config = SALES_DOCUMENT_NUMBER_REPLAY_CONFIG[kind];
  const undoPayload = asPlainRecord(extractUndoPayload<Record<string, unknown>>(logEntry));
  const beforeHeader = extractDocumentHeaderRecord(undoPayload?.before ?? logEntry.snapshotBefore, config.snapshotKey);
  const afterHeader = extractDocumentHeaderRecord(undoPayload?.after ?? logEntry.snapshotAfter, config.snapshotKey);
  const redoInput = operation === "redo" ? readRedoInputRecord(logEntry, input) : null;

  const documentId =
    readNonEmptyString(beforeHeader?.id) ??
    readNonEmptyString(afterHeader?.id) ??
    readNonEmptyString(redoInput?.id) ??
    readNonEmptyString(logEntry.resourceId);
  const beforeTenantId = readNonEmptyString(beforeHeader?.tenantId);
  const afterTenantId = readNonEmptyString(afterHeader?.tenantId);
  const beforeOrgId = readNonEmptyString(beforeHeader?.organizationId);
  const afterOrgId = readNonEmptyString(afterHeader?.organizationId);
  if (
    (beforeTenantId && afterTenantId && beforeTenantId !== afterTenantId) ||
    (beforeOrgId && afterOrgId && beforeOrgId !== afterOrgId)
  ) {
    return false;
  }

  const tenantId =
    beforeTenantId ??
    afterTenantId ??
    readNonEmptyString(redoInput?.tenantId) ??
    readNonEmptyString(logEntry.tenantId) ??
    readNonEmptyString(ctx.auth?.tenantId);
  const organizationId =
    beforeOrgId ??
    afterOrgId ??
    readNonEmptyString(redoInput?.organizationId) ??
    readNonEmptyString(logEntry.organizationId);

  if (!tenantId || !organizationId) return false;
  if (operation === "redo" && redoInput) {
    const redoTenantId = readNonEmptyString(redoInput.tenantId);
    const redoOrganizationId = readNonEmptyString(redoInput.organizationId);
    const redoId = readNonEmptyString(redoInput.id);
    if (redoTenantId && redoTenantId !== tenantId) return false;
    if (redoOrganizationId && redoOrganizationId !== organizationId) return false;
    if (redoId && documentId && redoId !== documentId) return false;
  }
  try {
    ensureTenantScope(ctx, tenantId);
    ensureOrganizationScope(ctx, organizationId);
  } catch {
    return false;
  }

  const liveDoc =
    documentId && tenantId && organizationId
      ? await findOneWithDecryption(
          em,
          config.entityClass,
          { id: documentId, tenantId, organizationId },
          undefined,
          { tenantId, organizationId },
        )
      : null;

  const beforeNumber = readNonEmptyString(beforeHeader?.[config.numberField]);
  const afterNumber = readNonEmptyString(afterHeader?.[config.numberField]);
  const liveNumber = readNonEmptyString(asPlainRecord(liveDoc)?.[config.numberField]);
  const payloadNumber = operation === "redo" ? readNonEmptyString(redoInput?.[config.numberField]) : null;
  const targetNumber = operation === "undo" ? beforeNumber : (payloadNumber ?? afterNumber);

  const requiresNumberEdit =
    !liveNumber ||
    !targetNumber ||
    liveNumber !== targetNumber ||
    (beforeNumber !== null && afterNumber !== null && beforeNumber !== afterNumber) ||
    (operation === "redo" &&
      payloadNumber !== null &&
      (payloadNumber !== liveNumber ||
        (beforeNumber !== null && payloadNumber !== beforeNumber) ||
        (afterNumber !== null && payloadNumber !== afterNumber)));

  if (!requiresNumberEdit) return true;
  if (!readNonEmptyString(ctx.auth?.sub)) return false;
  if (!tenantId || !organizationId) return false;
  try {
    ensureTenantScope(ctx, tenantId);
    ensureOrganizationScope(ctx, organizationId);
  } catch {
    return false;
  }
  return hasLiveNumberEditFeature(ctx, em, { tenantId, organizationId });
}


function createDocumentUpdateAuthorizeReplay(kind: SalesDocumentNumberKind) {
  return async ({ operation, input, ctx, logEntry }: CommandReplayAuthorizationArgs<unknown>): Promise<void> => {
    const allowed = await evaluateDocumentUpdateNumberReplayAccess(kind, {
      operation,
      ctx,
      logEntry,
      em: resolveReplayEm(ctx),
      input,
    });
    if (!allowed) {
      await throwDocumentNumberEditForbidden();
    }
  };
}

async function evaluateDocumentCreateNumberReplayAccess(
  kind: SalesDocumentNumberKind | "convert_to_order",
  params: {
    operation: "undo" | "redo";
    ctx: CommandRuntimeContext;
    logEntry: CommandUndoLogEntry;
    em: EntityManager;
    input?: unknown;
  },
): Promise<boolean> {
  const { operation, ctx, logEntry, em, input } = params;
  if (operation !== "redo") return true;
  if (ctx.systemActor === true && !ctx.auth) return true;

  const numberField =
    kind === "convert_to_order" ? "orderNumber" : SALES_DOCUMENT_NUMBER_REPLAY_CONFIG[kind].numberField;
  const redoInput = readRedoInputRecord(logEntry, input);
  const suppliedNumber = readNonEmptyString(redoInput?.[numberField]);
  if (!suppliedNumber) return true;
  if (!readNonEmptyString(ctx.auth?.sub)) return false;

  const undoPayload = asPlainRecord(extractUndoPayload<Record<string, unknown>>(logEntry));
  let header: Record<string, unknown> | null = null;
  if (kind === "convert_to_order") {
    header =
      extractDocumentHeaderRecord(undoPayload?.order ?? logEntry.snapshotAfter, "order") ??
      extractDocumentHeaderRecord(undoPayload?.quote ?? logEntry.snapshotBefore, "quote");
  } else {
    header = extractDocumentHeaderRecord(
      undoPayload?.after ?? logEntry.snapshotAfter,
      SALES_DOCUMENT_NUMBER_REPLAY_CONFIG[kind].snapshotKey,
    );
  }

  const tenantId =
    readNonEmptyString(header?.tenantId) ??
    readNonEmptyString(redoInput?.tenantId) ??
    readNonEmptyString(logEntry.tenantId) ??
    readNonEmptyString(ctx.auth?.tenantId);
  const organizationId =
    readNonEmptyString(header?.organizationId) ??
    readNonEmptyString(redoInput?.organizationId) ??
    readNonEmptyString(logEntry.organizationId);

  if (!tenantId || !organizationId) return false;
  if (redoInput) {
    const redoTenantId = readNonEmptyString(redoInput.tenantId);
    const redoOrganizationId = readNonEmptyString(redoInput.organizationId);
    const headerId = readNonEmptyString(header?.id) ?? readNonEmptyString(logEntry.resourceId);
    const redoId = readNonEmptyString(redoInput.id);
    if (redoTenantId && redoTenantId !== tenantId) return false;
    if (redoOrganizationId && redoOrganizationId !== organizationId) return false;
    if (redoId && headerId && redoId !== headerId) return false;
  }
  try {
    ensureTenantScope(ctx, tenantId);
    ensureOrganizationScope(ctx, organizationId);
  } catch {
    return false;
  }
  return hasLiveNumberEditFeature(ctx, em, { tenantId, organizationId });
}


function createDocumentCreateAuthorizeReplay(kind: SalesDocumentNumberKind | "convert_to_order") {
  return async ({ operation, input, ctx, logEntry }: CommandReplayAuthorizationArgs<unknown>): Promise<void> => {
    const allowed = await evaluateDocumentCreateNumberReplayAccess(kind, {
      operation,
      ctx,
      logEntry,
      em: resolveReplayEm(ctx),
      input,
    });
    if (!allowed) {
      await throwDocumentNumberEditForbidden();
    }
  };
}

function normalizeTagIds(tags?: Array<string | null | undefined>): string[] {
  if (!Array.isArray(tags)) return [];
  const set = new Set<string>();
  tags.forEach((id) => {
    if (typeof id === "string" && id.trim().length > 0) set.add(id.trim());
  });
  return Array.from(set);
}

// A loaded assignment exposes its tag as an entity, an unwrapped id or the raw
// column depending on how it was fetched; the snapshot loaders read it the same
// defensive way. Returns null when the id cannot be determined, which callers
// must treat as "unrecognised" rather than as a match.
function readAssignmentTagId(assignment: {
  tag?: unknown;
}): string | null {
  const tag = (assignment as { tag?: unknown }).tag;
  if (typeof tag === "string") return tag;
  return (
    (tag as { id?: string } | null | undefined)?.id ??
    (assignment as { tag_id?: string }).tag_id ??
    null
  );
}

function buildTagChange(
  beforeTags: TagAssignmentSnapshot[] | undefined,
  afterTags: TagAssignmentSnapshot[] | undefined,
): { from: string[]; to: string[] } | null {
  const beforeIds = normalizeTagIds(beforeTags?.map((tag) => tag.tagId));
  const afterIds = normalizeTagIds(afterTags?.map((tag) => tag.tagId));
  beforeIds.sort((a, b) => a.localeCompare(b));
  afterIds.sort((a, b) => a.localeCompare(b));
  if (
    beforeIds.length === afterIds.length &&
    beforeIds.every((id, index) => id === afterIds[index])
  ) {
    return null;
  }
  return { from: beforeIds, to: afterIds };
}

function auditRecurrenceSchedule(snapshot: QuoteRecurrenceSnapshot | null | undefined): QuoteRecurrenceSnapshot | null {
  if (!snapshot) return null;
  const { frequency, startsOn, anchorDay, periodCount } = snapshot;
  return { frequency, startsOn, anchorDay, periodCount };
}

function buildRecurrenceAuditChange(
  before: QuoteRecurrenceSnapshot | null | undefined,
  after: QuoteRecurrenceSnapshot | null | undefined,
): { from: QuoteRecurrenceSnapshot | null; to: QuoteRecurrenceSnapshot | null } | null {
  const from = auditRecurrenceSchedule(before);
  const to = auditRecurrenceSchedule(after);
  return schedulesEqual(from, to) ? null : { from, to };
}

function documentGraphAuditValue(snapshot: OrderGraphSnapshot | QuoteGraphSnapshot) {
  if ("order" in snapshot) {
    return { ...snapshot, order: { ...snapshot.order, updatedAt: null } };
  }
  return { ...snapshot, quote: { ...snapshot.quote, updatedAt: null } };
}

function buildDocumentUpdateChangeKeys(kind: SalesDocumentKind, input: DocumentUpdateInput): string[] {
  const keys = new Set<string>();
  if (kind === "order") {
    if (input.orderNumber !== undefined) keys.add("orderNumber");
  } else {
    if (input.quoteNumber !== undefined) keys.add("quoteNumber");
  }
  if (input.statusEntryId !== undefined) {
    keys.add("statusEntryId");
    keys.add("status");
  }
  if (input.customerEntityId !== undefined) {
    keys.add("customerEntityId");
    keys.add("customerContactId");
    keys.add("customerSnapshot");
    keys.add("billingAddressId");
    keys.add("shippingAddressId");
    keys.add("billingAddressSnapshot");
    keys.add("shippingAddressSnapshot");
  }
  if (input.customerContactId !== undefined) {
    keys.add("customerContactId");
    keys.add("customerSnapshot");
  }
  if (input.customerSnapshot !== undefined) keys.add("customerSnapshot");
  if (input.metadata !== undefined) keys.add("metadata");
  if (input.externalReference !== undefined) keys.add("externalReference");
  if (input.customerReference !== undefined) keys.add("customerReference");
  if (input.comment !== undefined) keys.add("comments");
  if (input.comments !== undefined) keys.add("comments");
  if (input.currencyCode !== undefined) keys.add("currencyCode");
  if (input.channelId !== undefined) keys.add("channelId");
  if (kind === "order") {
    if (input.internalNotes !== undefined) keys.add("internalNotes");
    if (input.placedAt !== undefined) keys.add("placedAt");
    if (input.expectedDeliveryAt !== undefined) keys.add("expectedDeliveryAt");
    if (input.exchangeRate !== undefined) keys.add("exchangeRate");
    if (input.paymentStatusEntryId !== undefined) {
      keys.add("paymentStatusEntryId");
      keys.add("paymentStatus");
    }
    if (input.fulfillmentStatusEntryId !== undefined) {
      keys.add("fulfillmentStatusEntryId");
      keys.add("fulfillmentStatus");
    }
  }
  if (
    input.shippingAddressId !== undefined ||
    input.shippingAddressSnapshot !== undefined
  ) {
    keys.add("shippingAddressId");
    keys.add("shippingAddressSnapshot");
  }
  if (
    input.billingAddressId !== undefined ||
    input.billingAddressSnapshot !== undefined
  ) {
    keys.add("billingAddressId");
    keys.add("billingAddressSnapshot");
  }
  if (
    input.shippingMethodId !== undefined ||
    input.shippingMethodCode !== undefined ||
    input.shippingMethodSnapshot !== undefined
  ) {
    keys.add("shippingMethodId");
    keys.add("shippingMethodCode");
    keys.add("shippingMethodSnapshot");
  }
  if (
    input.paymentMethodId !== undefined ||
    input.paymentMethodCode !== undefined ||
    input.paymentMethodSnapshot !== undefined
  ) {
    keys.add("paymentMethodId");
    keys.add("paymentMethodCode");
    keys.add("paymentMethodSnapshot");
  }
  if (input.customFieldSetId !== undefined) keys.add("customFieldSetId");
  if (input.customFields !== undefined) keys.add("customFields");
  return Array.from(keys);
}

// Writes only the difference between the stored and the incoming tag set, and
// no-ops when they are equal. The previous delete-all-then-reinsert rewrote an
// unchanged set on every save that carried `tags`: on a large
// sales_document_tag_assignments that delete was the dominant cost of a bulk
// import, and it also reset each assignment's id/created_at, churned the unique
// index and left two dead tuples per document per save.
//
// Semantics are unchanged — a tag removed out of band still differs from the
// incoming set and is still restored. Removals go through the UnitOfWork rather
// than nativeDelete because the assignments are loaded (managed) here; a native
// delete would leave stale identities behind. The add and remove sets are
// disjoint by construction, so MikroORM's insert-before-delete commit order can
// never transiently violate the unique (tag_id, document_id, document_kind).
//
// The assignment read below is deliberately scoped by document only, with no
// organization/tenant predicate — unlike the display reads in
// api/documents/factory.ts, and unlike the tag-scope check above. It has to
// match the scope of the unique constraint it reconciles against, which spans
// (tag_id, document_id, document_kind) and no scope columns. Narrowing the read
// would hide a mis-scoped row from the diff, put its tag in the add set, and
// turn the insert into a unique-constraint violation. The document itself is
// already scope-checked by the caller before this runs.
async function syncSalesDocumentTags(
  em: EntityManager,
  params: {
    documentId: string;
    kind: SalesDocumentKind;
    organizationId: string;
    tenantId: string;
    tagIds?: Array<string | null | undefined> | null;
    ignoreMissing: boolean;
  },
) {
  if (params.tagIds === undefined) return;
  const tagIds = normalizeTagIds(
    params.ignoreMissing ? params.tagIds?.map((id) => id?.toLowerCase()) : params.tagIds,
  );
  const byId = new Map<string, SalesDocumentTag>();
  if (tagIds.length > 0) {
    const tagsInScope = await findScopedDocumentTags(em, tagIds, params);
    if (!params.ignoreMissing && tagsInScope.length !== tagIds.length) {
      throw new CrudHttpError(400, {
        error: "One or more tags not found for this scope",
      });
    }
    tagsInScope.forEach((tag) => byId.set(tag.id, tag));
  }
  const existing = await em.find(SalesDocumentTagAssignment, {
    documentId: params.documentId,
    documentKind: params.kind,
  });
  const existingByTagId = new Map<string, (typeof existing)[number]>();
  existing.forEach((assignment) => {
    const tagId = readAssignmentTagId(assignment);
    if (tagId) existingByTagId.set(tagId, assignment);
  });
  const wanted = new Set(params.ignoreMissing ? byId.keys() : tagIds);
  const toRemove = existing.filter((assignment) => {
    const tagId = readAssignmentTagId(assignment);
    return tagId === null || !wanted.has(tagId);
  });
  const toAdd = tagIds.filter((tagId) => !existingByTagId.has(tagId));
  if (toRemove.length === 0 && toAdd.length === 0) return;
  toRemove.forEach((assignment) => em.remove(assignment));
  for (const tagId of toAdd) {
    const tag = byId.get(tagId);
    if (!tag) continue;
    const assignment = em.create(SalesDocumentTagAssignment, {
      organizationId: params.organizationId,
      tenantId: params.tenantId,
      documentId: params.documentId,
      documentKind: params.kind,
      tag,
      order:
        params.kind === "order"
          ? em.getReference(SalesOrder, params.documentId)
          : null,
      quote:
        params.kind === "quote"
          ? em.getReference(SalesQuote, params.documentId)
          : null,
    });
    em.persist(assignment);
  }
}

function findScopedDocumentTags(
  em: EntityManager,
  tagIds: string[],
  { organizationId, tenantId }: { organizationId: string; tenantId: string },
) {
  return em.find(SalesDocumentTag, {
    id: { $in: tagIds },
    organizationId,
    tenantId,
  });
}

async function survivingTagAssignments(
  em: EntityManager,
  assignments: TagAssignmentSnapshot[] | undefined,
  scope: { organizationId: string; tenantId: string },
): Promise<TagAssignmentSnapshot[]> {
  if (!Array.isArray(assignments) || !assignments.length) return [];
  const tagIds = normalizeTagIds(assignments.map(({ tagId }) => tagId));
  const tags = await findScopedDocumentTags(em, tagIds, scope);
  const availableIds = new Set(tags.map(({ id }) => id));
  return assignments.filter(({ tagId }) => availableIds.has(tagId));
}

function applyQuoteSnapshot(
  quote: SalesQuote,
  snapshot: QuoteGraphSnapshot["quote"],
): void {
  quote.organizationId = snapshot.organizationId;
  quote.tenantId = snapshot.tenantId;
  quote.quoteNumber = snapshot.quoteNumber;
  if (snapshot.externalReference !== undefined) {
    quote.externalReference = snapshot.externalReference ?? null;
  }
  if (snapshot.customerReference !== undefined) {
    quote.customerReference = snapshot.customerReference ?? null;
  }
  quote.statusEntryId = snapshot.statusEntryId ?? null;
  quote.status = snapshot.status ?? null;
  quote.customerEntityId = snapshot.customerEntityId ?? null;
  quote.customerContactId = snapshot.customerContactId ?? null;
  quote.customerSnapshot = snapshot.customerSnapshot
    ? cloneJson(snapshot.customerSnapshot)
    : null;
  quote.billingAddressId = snapshot.billingAddressId ?? null;
  quote.shippingAddressId = snapshot.shippingAddressId ?? null;
  quote.billingAddressSnapshot = snapshot.billingAddressSnapshot
    ? cloneJson(snapshot.billingAddressSnapshot)
    : null;
  quote.shippingAddressSnapshot = snapshot.shippingAddressSnapshot
    ? cloneJson(snapshot.shippingAddressSnapshot)
    : null;
  quote.currencyCode = snapshot.currencyCode;
  quote.validFrom = snapshot.validFrom ? new Date(snapshot.validFrom) : null;
  quote.validUntil = snapshot.validUntil ? new Date(snapshot.validUntil) : null;
  quote.comments = snapshot.comments ?? null;
  quote.taxInfo = snapshot.taxInfo ? cloneJson(snapshot.taxInfo) : null;
  quote.shippingMethodId = snapshot.shippingMethodId ?? null;
  quote.shippingMethodCode = snapshot.shippingMethodCode ?? null;
  quote.deliveryWindowId = snapshot.deliveryWindowId ?? null;
  quote.deliveryWindowCode = snapshot.deliveryWindowCode ?? null;
  quote.paymentMethodId = snapshot.paymentMethodId ?? null;
  quote.paymentMethodCode = snapshot.paymentMethodCode ?? null;
  quote.shippingMethodSnapshot = snapshot.shippingMethodSnapshot
    ? sanitizeMethodSnapshot("shipping", snapshot.shippingMethodSnapshot)
    : null;
  quote.deliveryWindowSnapshot = snapshot.deliveryWindowSnapshot
    ? cloneJson(snapshot.deliveryWindowSnapshot)
    : null;
  quote.paymentMethodSnapshot = snapshot.paymentMethodSnapshot
    ? sanitizeMethodSnapshot("payment", snapshot.paymentMethodSnapshot)
    : null;
  quote.metadata = snapshot.metadata ? cloneJson(snapshot.metadata) : null;
  if (snapshot.approvalRequirement !== undefined) {
    quote.approvalRequirement = snapshot.approvalRequirement
      ? cloneJson(snapshot.approvalRequirement)
      : null;
  }
  quote.channelId = snapshot.channelId ?? null;
  quote.customFieldSetId = snapshot.customFieldSetId ?? null;
  quote.subtotalNetAmount = snapshot.subtotalNetAmount;
  quote.subtotalGrossAmount = snapshot.subtotalGrossAmount;
  quote.discountTotalAmount = snapshot.discountTotalAmount;
  quote.taxTotalAmount = snapshot.taxTotalAmount;
  quote.grandTotalNetAmount = snapshot.grandTotalNetAmount;
  quote.grandTotalGrossAmount = snapshot.grandTotalGrossAmount;
  quote.totalsSnapshot = snapshot.totalsSnapshot
    ? cloneJson(snapshot.totalsSnapshot)
    : null;
  quote.lineItemCount = snapshot.lineItemCount;
}

function applyOrderSnapshot(
  order: SalesOrder,
  snapshot: OrderGraphSnapshot["order"],
): void {
  order.organizationId = snapshot.organizationId;
  order.tenantId = snapshot.tenantId;
  order.orderNumber = snapshot.orderNumber;
  if (snapshot.externalReference !== undefined) {
    order.externalReference = snapshot.externalReference ?? null;
  }
  if (snapshot.customerReference !== undefined) {
    order.customerReference = snapshot.customerReference ?? null;
  }
  order.statusEntryId = snapshot.statusEntryId ?? null;
  order.status = snapshot.status ?? null;
  order.fulfillmentStatusEntryId = snapshot.fulfillmentStatusEntryId ?? null;
  order.fulfillmentStatus = snapshot.fulfillmentStatus ?? null;
  order.paymentStatusEntryId = snapshot.paymentStatusEntryId ?? null;
  order.paymentStatus = snapshot.paymentStatus ?? null;
  order.customerEntityId = snapshot.customerEntityId ?? null;
  order.customerContactId = snapshot.customerContactId ?? null;
  order.customerSnapshot = snapshot.customerSnapshot
    ? cloneJson(snapshot.customerSnapshot)
    : null;
  order.billingAddressId = snapshot.billingAddressId ?? null;
  order.shippingAddressId = snapshot.shippingAddressId ?? null;
  order.billingAddressSnapshot = snapshot.billingAddressSnapshot
    ? cloneJson(snapshot.billingAddressSnapshot)
    : null;
  order.shippingAddressSnapshot = snapshot.shippingAddressSnapshot
    ? cloneJson(snapshot.shippingAddressSnapshot)
    : null;
  order.currencyCode = snapshot.currencyCode;
  order.exchangeRate = snapshot.exchangeRate ?? null;
  order.taxStrategyKey = snapshot.taxStrategyKey ?? null;
  order.discountStrategyKey = snapshot.discountStrategyKey ?? null;
  order.taxInfo = snapshot.taxInfo ? cloneJson(snapshot.taxInfo) : null;
  order.shippingMethodId = snapshot.shippingMethodId ?? null;
  order.shippingMethodCode = snapshot.shippingMethodCode ?? null;
  order.deliveryWindowId = snapshot.deliveryWindowId ?? null;
  order.deliveryWindowCode = snapshot.deliveryWindowCode ?? null;
  order.paymentMethodId = snapshot.paymentMethodId ?? null;
  order.paymentMethodCode = snapshot.paymentMethodCode ?? null;
  order.channelId = snapshot.channelId ?? null;
  order.placedAt = snapshot.placedAt ? new Date(snapshot.placedAt) : null;
  order.expectedDeliveryAt = snapshot.expectedDeliveryAt
    ? new Date(snapshot.expectedDeliveryAt)
    : null;
  order.dueAt = snapshot.dueAt ? new Date(snapshot.dueAt) : null;
  order.comments = snapshot.comments ?? null;
  order.internalNotes = snapshot.internalNotes ?? null;
  order.shippingMethodSnapshot = snapshot.shippingMethodSnapshot
    ? sanitizeMethodSnapshot("shipping", snapshot.shippingMethodSnapshot)
    : null;
  order.deliveryWindowSnapshot = snapshot.deliveryWindowSnapshot
    ? cloneJson(snapshot.deliveryWindowSnapshot)
    : null;
  order.paymentMethodSnapshot = snapshot.paymentMethodSnapshot
    ? sanitizeMethodSnapshot("payment", snapshot.paymentMethodSnapshot)
    : null;
  order.metadata = snapshot.metadata ? cloneJson(snapshot.metadata) : null;
  order.customFieldSetId = snapshot.customFieldSetId ?? null;
  order.subtotalNetAmount = snapshot.subtotalNetAmount;
  order.subtotalGrossAmount = snapshot.subtotalGrossAmount;
  order.discountTotalAmount = snapshot.discountTotalAmount;
  order.taxTotalAmount = snapshot.taxTotalAmount;
  order.shippingNetAmount = snapshot.shippingNetAmount;
  order.shippingGrossAmount = snapshot.shippingGrossAmount;
  order.surchargeTotalAmount = snapshot.surchargeTotalAmount;
  order.grandTotalNetAmount = snapshot.grandTotalNetAmount;
  order.grandTotalGrossAmount = snapshot.grandTotalGrossAmount;
  order.paidTotalAmount = snapshot.paidTotalAmount;
  order.refundedTotalAmount = snapshot.refundedTotalAmount;
  order.outstandingAmount = snapshot.outstandingAmount;
  order.totalsSnapshot = snapshot.totalsSnapshot
    ? cloneJson(snapshot.totalsSnapshot)
    : null;
  order.lineItemCount = snapshot.lineItemCount;
  // Restored with the amounts, never separately: the lines come back with their
  // own mode, so omitting this leaves a mixed document the next write recomputes.
  order.totalsMode = snapshot.totalsMode ?? "computed";
}

type PrimaryAddressUndoValues = NonNullable<ReturnType<typeof readPrimaryAddressValues>>;

async function resolveAddressBagUndo(
  kind: "order" | "quote",
  before: Record<string, unknown> | undefined,
  expected: Record<string, unknown> | undefined,
  current: Record<string, unknown> | undefined,
): Promise<Record<string, unknown> | undefined> {
  if (isDeepStrictEqual(before, expected)) return current;
  if (!isDeepStrictEqual(current, expected)) return throwDocumentUndoStale(kind);
  return before;
}

async function restorePrimaryAddressBags(
  kind: "order" | "quote",
  before?: PrimaryAddressUndoValues,
  expected?: PrimaryAddressUndoValues,
  current?: PrimaryAddressUndoValues,
): Promise<PrimaryAddressUndoValues | undefined> {
  const [billing, shipping] = await Promise.all([
    resolveAddressBagUndo(kind, before?.billing, expected?.billing, current?.billing),
    resolveAddressBagUndo(kind, before?.shipping, expected?.shipping, current?.shipping),
  ]);
  if (!billing && !shipping) return undefined;
  return { ...(billing ? { billing } : {}), ...(shipping ? { shipping } : {}) };
}

function withoutAddressBags(addresses: DocumentAddressSnapshot[] | null | undefined) {
  return (addresses ?? []).map(({ addressCustomValues, ...address }) => address);
}

async function restoreAdditionalAddressBags(
  kind: "order" | "quote",
  before: DocumentAddressSnapshot[] | null | undefined,
  expected: DocumentAddressSnapshot[] | null | undefined,
  current: DocumentAddressSnapshot[] | null | undefined,
): Promise<DocumentAddressSnapshot[]> {
  const expectedById = new Map((expected ?? []).map((address) => [address.id, address]));
  const currentById = new Map((current ?? []).map((address) => [address.id, address]));
  return Promise.all((before ?? []).map(async (address) => ({
    ...address,
    addressCustomValues: await resolveAddressBagUndo(
      kind, address.addressCustomValues, expectedById.get(address.id)?.addressCustomValues,
      currentById.get(address.id)?.addressCustomValues,
    ),
  })));
}

async function assertQuoteGraphUndoCurrent(
  em: EntityManager,
  quoteId: string,
  expected: QuoteGraphSnapshot,
  restoring = false,
): Promise<QuoteGraphSnapshot> {
  const current = await loadQuoteSnapshot(em, quoteId);
  const unchanged =
    !!current &&
    (!restoring || sameUndoDocumentHeader(current.quote, expected.quote)) &&
    sameIds(current.lines, expected.lines) &&
    sameIds(current.adjustments, expected.adjustments) &&
    sameRecords(current.notes, expected.notes) &&
    (restoring
      ? sameRecords(withoutAddressBags(current.addresses), withoutAddressBags(expected.addresses))
      : sameRecords(current.addresses, expected.addresses) && isDeepStrictEqual(current.quote.addressCustomValues, expected.quote.addressCustomValues)) &&
    (sameRecords(current.tags, expected.tags) ||
      sameRecords(current.tags, await survivingTagAssignments(em, expected.tags, expected.quote))) &&
    sameRecurrenceState(current.recurrence, expected.recurrence);
  if (!unchanged) return throwDocumentUndoStale("quote");
  return current;
}

async function undoQuoteGraph(
  ctx: CommandRuntimeContext,
  before: QuoteGraphSnapshot,
  after: QuoteGraphSnapshot | null | undefined,
): Promise<void> {
  ensureQuoteScope(ctx, before.quote.organizationId, before.quote.tenantId);
  const em = (ctx.container.resolve("em") as EntityManager).fork();
  let restored: SalesQuote | undefined;
  await em.transactional(async (tx) => {
    const quote = await findOneWithDecryption(
      tx,
      SalesQuote,
      { id: before.quote.id, tenantId: before.quote.tenantId, organizationId: before.quote.organizationId },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
      { tenantId: before.quote.tenantId, organizationId: before.quote.organizationId },
    );
    let snapshot = before;
    if (after) {
      if (!quote) return throwDocumentUndoStale("quote");
      const current = await assertQuoteGraphUndoCurrent(tx, quote.id, after, true);
      snapshot = {
        ...before,
        quote: {
          ...before.quote,
          addressCustomValues: await restorePrimaryAddressBags(
            "quote", before.quote.addressCustomValues, after.quote.addressCustomValues, current.quote.addressCustomValues,
          ),
        },
        addresses: await restoreAdditionalAddressBags("quote", before.addresses, after.addresses, current.addresses),
      };
      tx.clear();
    }
    restored = await restoreQuoteGraph(tx, { ...snapshot, lines: await normalizeLoggedOmnibusLines(ctx, snapshot.quote, snapshot.lines) }, ctx, quote && after ? after : null);
    await tx.flush();
    if (!quote) {
      await restoreDocumentCreationKey(tx, {
        tenantId: before.quote.tenantId,
        organizationId: before.quote.organizationId,
        documentKind: "quote",
        documentId: before.quote.id,
      });
    }
  });
  if (!restored) return;
  const dataEngine = ctx.container.resolve("dataEngine") as DataEngine;
  await emitCrudUndoSideEffects({
    dataEngine,
    action: "updated",
    entity: restored,
    identifiers: {
      id: restored.id,
      organizationId: restored.organizationId,
      tenantId: restored.tenantId,
    },
    indexer: { entityType: E.sales.sales_quote },
  });
}

async function restoreQuoteGraph(
  em: EntityManager,
  snapshot: QuoteGraphSnapshot,
  ctx: CommandRuntimeContext,
  verified: QuoteGraphSnapshot | null = null,
): Promise<SalesQuote> {
  let quote = await findOneWithDecryption(
    em,
    SalesQuote,
    { id: snapshot.quote.id },
    {},
    {
      tenantId: snapshot.quote.tenantId,
      organizationId: snapshot.quote.organizationId,
    },
  );
  if (!quote) {
    quote = em.create(SalesQuote, {
      id: snapshot.quote.id,
      organizationId: snapshot.quote.organizationId,
      tenantId: snapshot.quote.tenantId,
      quoteNumber: snapshot.quote.quoteNumber,
      externalReference: snapshot.quote.externalReference ?? null,
      customerReference: snapshot.quote.customerReference ?? null,
      statusEntryId: snapshot.quote.statusEntryId ?? null,
      status: snapshot.quote.status ?? null,
      customerEntityId: snapshot.quote.customerEntityId ?? null,
      customerContactId: snapshot.quote.customerContactId ?? null,
      customerSnapshot: snapshot.quote.customerSnapshot
        ? cloneJson(snapshot.quote.customerSnapshot)
        : null,
      billingAddressId: snapshot.quote.billingAddressId ?? null,
      shippingAddressId: snapshot.quote.shippingAddressId ?? null,
      billingAddressSnapshot: snapshot.quote.billingAddressSnapshot
        ? cloneJson(snapshot.quote.billingAddressSnapshot)
        : null,
      shippingAddressSnapshot: snapshot.quote.shippingAddressSnapshot
        ? cloneJson(snapshot.quote.shippingAddressSnapshot)
        : null,
      currencyCode: snapshot.quote.currencyCode,
      validFrom: snapshot.quote.validFrom
        ? new Date(snapshot.quote.validFrom)
        : null,
      validUntil: snapshot.quote.validUntil
        ? new Date(snapshot.quote.validUntil)
        : null,
      comments: snapshot.quote.comments ?? null,
      taxInfo: snapshot.quote.taxInfo
        ? cloneJson(snapshot.quote.taxInfo)
        : null,
      shippingMethodId: snapshot.quote.shippingMethodId ?? null,
      shippingMethodCode: snapshot.quote.shippingMethodCode ?? null,
      deliveryWindowId: snapshot.quote.deliveryWindowId ?? null,
      deliveryWindowCode: snapshot.quote.deliveryWindowCode ?? null,
      paymentMethodId: snapshot.quote.paymentMethodId ?? null,
      paymentMethodCode: snapshot.quote.paymentMethodCode ?? null,
      shippingMethodSnapshot: snapshot.quote.shippingMethodSnapshot
        ? sanitizeMethodSnapshot("shipping", snapshot.quote.shippingMethodSnapshot)
        : null,
      deliveryWindowSnapshot: snapshot.quote.deliveryWindowSnapshot
        ? cloneJson(snapshot.quote.deliveryWindowSnapshot)
        : null,
      paymentMethodSnapshot: snapshot.quote.paymentMethodSnapshot
        ? sanitizeMethodSnapshot("payment", snapshot.quote.paymentMethodSnapshot)
        : null,
      metadata: snapshot.quote.metadata
        ? cloneJson(snapshot.quote.metadata)
        : null,
      channelId: snapshot.quote.channelId ?? null,
      customFieldSetId: snapshot.quote.customFieldSetId ?? null,
      subtotalNetAmount: snapshot.quote.subtotalNetAmount,
      subtotalGrossAmount: snapshot.quote.subtotalGrossAmount,
      discountTotalAmount: snapshot.quote.discountTotalAmount,
      taxTotalAmount: snapshot.quote.taxTotalAmount,
      grandTotalNetAmount: snapshot.quote.grandTotalNetAmount,
      grandTotalGrossAmount: snapshot.quote.grandTotalGrossAmount,
      totalsSnapshot: snapshot.quote.totalsSnapshot
        ? cloneJson(snapshot.quote.totalsSnapshot)
        : null,
      lineItemCount: snapshot.quote.lineItemCount,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    em.persist(quote);
  }
  applyQuoteSnapshot(quote, snapshot.quote);
  quote.addressCustomValues = await sealPrimaryAddressValues(
    em, ctx, "quote", snapshot.quote, snapshot.quote.addressCustomValues ?? null,
  );
  await em.flush();
  const existingLines = await em.find(
    SalesQuoteLine,
    { quote: quote.id },
    { fields: ["id"] },
  );
  const existingAdjustments = await em.find(
    SalesQuoteAdjustment,
    { quote: quote.id },
    { fields: ["id"] },
  );
  await em.nativeDelete(CustomFieldValue, {
    entityId: E.sales.sales_quote,
    recordId: quote.id,
  });
  if (existingLines.length) {
    await em.nativeDelete(CustomFieldValue, {
      entityId: E.sales.sales_quote_line,
      recordId: { $in: existingLines.map((line) => line.id) },
    });
  }
  if (existingAdjustments.length) {
    await em.nativeDelete(CustomFieldValue, {
      entityId: E.sales.sales_quote_adjustment,
      recordId: { $in: existingAdjustments.map((adj) => adj.id) },
    });
  }
  const addressSnapshots = Array.isArray(snapshot.addresses)
    ? snapshot.addresses
    : [];
  const noteSnapshots = Array.isArray(snapshot.notes) ? snapshot.notes : [];
  const tagSnapshots = await survivingTagAssignments(em, snapshot.tags, quote);
  const verifiedIds = (entries: ReadonlyArray<{ id: string }> | undefined) =>
    verified ? { id: { $in: (entries ?? []).map((entry) => entry.id) } } : {};
  await em.nativeDelete(SalesDocumentAddress, {
    documentId: quote.id,
    documentKind: "quote",
    ...verifiedIds(verified?.addresses),
  });
  await em.nativeDelete(SalesNote, {
    contextType: "quote",
    contextId: quote.id,
    ...verifiedIds(verified?.notes),
  });
  await em.nativeDelete(SalesDocumentTagAssignment, {
    documentId: quote.id,
    documentKind: "quote",
    ...verifiedIds(verified?.tags),
  });
  await em.nativeDelete(SalesQuoteLine, { quote: quote.id });
  await em.nativeDelete(SalesQuoteAdjustment, { quote: quote.id });
  existingLines.forEach((entry) => em.getUnitOfWork().unsetIdentity(entry));
  existingAdjustments.forEach((entry) =>
    em.getUnitOfWork().unsetIdentity(entry),
  );

  snapshot.lines.forEach((line) => {
    const lineEntity = em.create(SalesQuoteLine, {
      id: line.id,
      quote,
      organizationId: quote.organizationId,
      tenantId: quote.tenantId,
      lineNumber: line.lineNumber,
      kind: line.kind as SalesLineKind,
      statusEntryId: line.statusEntryId ?? null,
      status: line.status ?? null,
      productId: line.productId ?? null,
      productVariantId: line.productVariantId ?? null,
      serviceId: line.serviceId ?? null,
      catalogSnapshot: line.catalogSnapshot
        ? cloneJson(line.catalogSnapshot)
        : null,
      name: line.name ?? null,
      description: line.description ?? null,
      comment: line.comment ?? null,
      quantity: line.quantity,
      quantityUnit: line.quantityUnit ?? null,
      normalizedQuantity: line.normalizedQuantity ?? line.quantity,
      normalizedUnit: line.normalizedUnit ?? line.quantityUnit ?? null,
      uomSnapshot: line.uomSnapshot ? cloneJson(line.uomSnapshot) : null,
      currencyCode: line.currencyCode,
      unitPriceNet: line.unitPriceNet,
      unitPriceGross: line.unitPriceGross,
      discountAmount: line.discountAmount,
      discountPercent: line.discountPercent,
      taxRate: line.taxRate,
      taxAmount: line.taxAmount,
      totalNetAmount: deriveExactLineNetFromGross(line.totalNetAmount, line.totalGrossAmount, line.taxRate),
      totalGrossAmount: line.totalGrossAmount,
      configuration: line.configuration ? cloneJson(line.configuration) : null,
      promotionCode: line.promotionCode ?? null,
      promotionSnapshot: line.promotionSnapshot
        ? cloneJson(line.promotionSnapshot)
        : null,
      metadata: line.metadata ? cloneJson(line.metadata) : null,
      customFieldSetId: line.customFieldSetId ?? null,
      omnibusReferenceNet: line.omnibusReferenceNet ? moneyToColumns(restoreMoney(line.omnibusReferenceNet)) : null,
      omnibusReferenceGross: line.omnibusReferenceGross ? moneyToColumns(restoreMoney(line.omnibusReferenceGross)) : null,
      omnibusPromotionAnchorAt: line.omnibusPromotionAnchorAt
        ? new Date(line.omnibusPromotionAnchorAt)
        : null,
      omnibusApplicabilityReason: line.omnibusApplicabilityReason ?? null,
      isPersonalized: line.isPersonalized ?? null,
      personalizationReason: line.personalizationReason ?? null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    em.persist(lineEntity);
  });

  snapshot.adjustments.forEach((adjustment, index) => {
    const adjustmentEntity = em.create(SalesQuoteAdjustment, {
      id: adjustment.id,
      quote,
      organizationId: quote.organizationId,
      tenantId: quote.tenantId,
      scope: adjustment.scope,
      kind: adjustment.kind as SalesAdjustmentKind,
      code: adjustment.code ?? null,
      label: adjustment.label ?? null,
      calculatorKey: adjustment.calculatorKey ?? null,
      promotionId: adjustment.promotionId ?? null,
      rate: adjustment.rate,
      amountNet: adjustment.amountNet,
      amountGross: adjustment.amountGross,
      currencyCode: adjustment.currencyCode ?? null,
      metadata: adjustment.metadata ? cloneJson(adjustment.metadata) : null,
      position: adjustment.position ?? index,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    adjustmentEntity.quoteLine = null;
    em.persist(adjustmentEntity);
  });

  for (const entry of addressSnapshots) {
    const customValues = await sealAddressCustomValues(ctx.container, {
      tenantId: entry.tenantId,
      organizationId: entry.organizationId,
      entityId: E.sales.sales_document_address,
      column: "customValues",
      values: entry.addressCustomValues ?? null,
      em,
    });
    const entity = em.create(SalesDocumentAddress, {
      customValues,
      id: entry.id,
      organizationId: entry.organizationId,
      tenantId: entry.tenantId,
      documentId: quote.id,
      documentKind: "quote",
      customerAddressId: entry.customerAddressId ?? null,
      name: entry.name ?? null,
      purpose: entry.purpose ?? null,
      companyName: entry.companyName ?? null,
      addressLine1: entry.addressLine1,
      addressLine2: entry.addressLine2 ?? null,
      city: entry.city ?? null,
      region: entry.region ?? null,
      postalCode: entry.postalCode ?? null,
      country: entry.country ?? null,
      buildingNumber: entry.buildingNumber ?? null,
      flatNumber: entry.flatNumber ?? null,
      latitude: entry.latitude ?? null,
      longitude: entry.longitude ?? null,
      quote,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    em.persist(entity);
  }

  noteSnapshots.forEach((entry) => {
    const entity = em.create(SalesNote, {
      id: entry.id,
      organizationId: entry.organizationId,
      tenantId: entry.tenantId,
      contextType: "quote",
      contextId: quote.id,
      order: null,
      quote,
      body: entry.body,
      authorUserId: entry.authorUserId ?? null,
      appearanceIcon: entry.appearanceIcon ?? null,
      appearanceColor: entry.appearanceColor ?? null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    em.persist(entity);
  });

  tagSnapshots.forEach((entry) => {
    const tag = em.getReference(SalesDocumentTag, entry.tagId);
    const assignment = em.create(SalesDocumentTagAssignment, {
      id: entry.id,
      organizationId: entry.organizationId,
      tenantId: entry.tenantId,
      documentId: quote.id,
      documentKind: "quote",
      tag,
      quote,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    em.persist(assignment);
  });

  if (snapshot.quote.customFields) {
    await setRecordCustomFields(em, {
      entityId: E.sales.sales_quote,
      recordId: quote.id,
      organizationId: quote.organizationId,
      tenantId: quote.tenantId,
      values: toSnapshotCustomFieldWriteValues(snapshot.quote.customFields),
    });
  }
  for (const line of snapshot.lines) {
    if (!line.customFields) continue;
    await setRecordCustomFields(em, {
      entityId: E.sales.sales_quote_line,
      recordId: line.id,
      organizationId: quote.organizationId,
      tenantId: quote.tenantId,
      values: toSnapshotCustomFieldWriteValues(line.customFields),
    });
  }
  for (const adjustment of snapshot.adjustments) {
    if (!adjustment.customFields) continue;
    await setRecordCustomFields(em, {
      entityId: E.sales.sales_quote_adjustment,
      recordId: adjustment.id,
      organizationId: quote.organizationId,
      tenantId: quote.tenantId,
      values: toSnapshotCustomFieldWriteValues(adjustment.customFields),
    });
  }

  if (snapshot.recurrence !== undefined) {
    await em.flush();
    await restoreQuoteRecurrence(em, quote, snapshot.recurrence);
  }

  return quote;
}

async function throwDocumentUndoStale(kind: "order" | "quote" | "invoice" | "credit_memo"): Promise<never> {
  const { translate } = await resolveTranslations();
  const messages = {
    order: translate(
      "sales.documents.errors.undoStaleOrder",
      "This change can no longer be undone because the order was changed afterwards.",
    ),
    quote: translate(
      "sales.documents.errors.undoStaleQuote",
      "This change can no longer be undone because the quote was changed afterwards.",
    ),
    invoice: translate(
      "sales.documents.errors.undoStaleInvoice",
      "This change can no longer be undone because the invoice was changed afterwards.",
    ),
    credit_memo: translate(
      "sales.documents.errors.undoStaleCreditMemo",
      "This change can no longer be undone because the credit memo was changed afterwards.",
    ),
  } satisfies Record<typeof kind, string>;
  throw new CrudHttpError(409, { error: messages[kind] });
}

type ComparableRecord = Record<string, unknown>;

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function withSortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withSortedKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort(compareStrings)
        .map((key) => [key, withSortedKeys((value as ComparableRecord)[key])]),
    );
  }
  return value;
}

/**
 * Sorts the entries of a collection that is read back without a stable order,
 * so it compares in any order. Arrays inside each entry keep their order.
 */
function inAnyOrder(entries: unknown): unknown {
  if (!Array.isArray(entries)) return entries;
  return entries
    .map((entry) => ({ entry, key: JSON.stringify(withSortedKeys(entry)) }))
    .sort((left, right) => compareStrings(left.key, right.key))
    .map(({ entry }) => entry);
}

/** `loadCustomFieldValues` reads multi-value custom fields without `orderBy`. */
function customFieldsInAnyOrder(customFields: unknown): unknown {
  if (!customFields || typeof customFields !== "object" || Array.isArray(customFields)) {
    return customFields;
  }
  return Object.fromEntries(
    Object.entries(customFields).map(([key, value]) => [key, inAnyOrder(value)]),
  );
}

/**
 * Snapshots logged before shipment-item and allocation custom fields were tracked
 * omit them, so a missing map compares as `null` instead of answering a false 409.
 */
function customFieldsByRecordInAnyOrder(customFieldsByRecord: unknown): unknown {
  if (
    !customFieldsByRecord ||
    typeof customFieldsByRecord !== "object" ||
    Array.isArray(customFieldsByRecord)
  ) {
    return customFieldsByRecord;
  }
  return Object.fromEntries(
    Object.entries(customFieldsByRecord).map(([recordId, customFields]) => [
      recordId,
      customFieldsInAnyOrder(customFields),
    ]),
  );
}

function sameUndoDocumentHeader(current: ComparableRecord, expected: ComparableRecord): boolean {
  return Object.entries(expected).every(([key, value]) => {
    if (key === "addressCustomValues" || key === "updatedAt" || !Object.hasOwn(current, key)) {
      return true;
    }
    if (key === "customFields") {
      return isDeepStrictEqual(customFieldsInAnyOrder(current[key]), customFieldsInAnyOrder(value));
    }
    return isDeepStrictEqual(current[key], value);
  });
}

function comparableShipment(shipment: ComparableRecord): ComparableRecord {
  return {
    ...shipment,
    customFields: customFieldsInAnyOrder(shipment.customFields),
    items: inAnyOrder(shipment.items),
    itemsSnapshot: inAnyOrder(shipment.itemsSnapshot),
    itemCustomFields: customFieldsByRecordInAnyOrder(shipment.itemCustomFields ?? null),
  };
}

function comparablePayment(payment: ComparableRecord): ComparableRecord {
  const allocations = Array.isArray(payment.allocations) ? payment.allocations : [];
  const { createdAt: _createdAt, ...record } = payment;
  return {
    ...record,
    customFields: customFieldsInAnyOrder(payment.customFields),
    allocations: inAnyOrder(
      allocations.map((allocation: unknown) =>
        allocation && typeof allocation === "object"
          ? {
              ...Object.fromEntries(Object.entries(allocation).filter(([key]) => key !== "id")),
              customFields: customFieldsInAnyOrder(
                (allocation as ComparableRecord).customFields ?? null,
              ),
            }
          : allocation,
      ),
    ),
  };
}

/**
 * True when both lists hold the same records, matched by id in any order.
 * Arrays inside JSON values (`metadata`, `trackingNumbers`) keep their order, so
 * an edit that only reorders one counts as a change. `comparable` relaxes the
 * order of nested collections that are read back without a stable order.
 */
function sameRecords(
  current: ReadonlyArray<{ id: string }> | null | undefined,
  expected: ReadonlyArray<{ id: string }> | null | undefined,
  comparable: (record: ComparableRecord) => ComparableRecord = (record) => record,
): boolean {
  const toComparableRecords = (entries: ReadonlyArray<{ id: string }> | null | undefined) =>
    new Map(
      (entries ?? []).map((entry) => [
        entry.id,
        comparable(JSON.parse(JSON.stringify(entry)) as ComparableRecord),
      ]),
    );
  const currentRecords = toComparableRecords(current);
  const expectedRecords = toComparableRecords(expected);
  if (currentRecords.size !== expectedRecords.size) return false;
  for (const [id, record] of expectedRecords) {
    if (!currentRecords.has(id)) return false;
    if (!isDeepStrictEqual(currentRecords.get(id), record)) return false;
  }
  return true;
}

function sameIds(
  current: ReadonlyArray<{ id: string }> | null | undefined,
  expected: ReadonlyArray<{ id: string }> | null | undefined,
): boolean {
  const currentIds = new Set((current ?? []).map((entry) => entry.id));
  const expectedIds = (expected ?? []).map((entry) => entry.id);
  return (
    currentIds.size === expectedIds.length &&
    expectedIds.every((id) => currentIds.has(id))
  );
}

function sameLineProgress(
  current: ReadonlyArray<SalesLineSnapshot>,
  expected: ReadonlyArray<SalesLineSnapshot> | null | undefined,
): boolean {
  if (!sameIds(current, expected)) return false;
  const expectedById = new Map((expected ?? []).map((line) => [line.id, line]));
  return current.every((line) => {
    const target = expectedById.get(line.id);
    return (
      !!target &&
      Number(line.fulfilledQuantity ?? 0) === Number(target.fulfilledQuantity ?? 0) &&
      Number(line.returnedQuantity ?? 0) === Number(target.returnedQuantity ?? 0)
    );
  });
}

async function assertOrderGraphUndoCurrent(
  em: EntityManager,
  orderId: string,
  expected: OrderGraphSnapshot,
  restoring = false,
): Promise<OrderGraphSnapshot> {
  const current = await loadOrderSnapshot(em, orderId);
  if (!current) return throwDocumentUndoStale("order");
  const lineIds = current.lines.map((line) => line.id);
  const [returnCount, invoiceLineCount, creditMemoLineCount, hasPeriods] = await Promise.all([
    em.count(SalesReturn, { order: orderId }),
    lineIds.length
      ? em.count(SalesInvoiceLine, { orderLine: { $in: lineIds } })
      : Promise.resolve(0),
    lineIds.length
      ? em.count(SalesCreditMemoLine, { orderLine: { $in: lineIds } })
      : Promise.resolve(0),
    hasRecurringPeriods(em, current.order),
  ]);
  if (returnCount > 0 || invoiceLineCount > 0 || creditMemoLineCount > 0 || hasPeriods) {
    return throwDocumentUndoStale("order");
  }
  const unchanged =
    (!restoring || sameUndoDocumentHeader(current.order, expected.order)) &&
    sameLineProgress(current.lines, expected.lines) &&
    sameIds(current.adjustments, expected.adjustments) &&
    sameRecords(current.shipments, expected.shipments, comparableShipment) &&
    sameRecords(current.payments, expected.payments, comparablePayment) &&
    sameRecords(current.notes, expected.notes) &&
    (restoring
      ? sameRecords(withoutAddressBags(current.addresses), withoutAddressBags(expected.addresses))
      : sameRecords(current.addresses, expected.addresses) && isDeepStrictEqual(current.order.addressCustomValues, expected.order.addressCustomValues)) &&
    (sameRecords(current.tags, expected.tags) ||
      sameRecords(current.tags, await survivingTagAssignments(em, expected.tags, expected.order))) &&
    sameRecurrenceState(current.recurrence, expected.recurrence);
  if (!unchanged) return throwDocumentUndoStale("order");
  return current;
}

async function lockOrderForUndo(
  em: EntityManager,
  orderId: string,
  scope: { tenantId: string; organizationId: string },
): Promise<boolean> {
  const order = await findOneWithDecryption(
    em,
    SalesOrder,
    { id: orderId, ...scope },
    { lockMode: LockMode.PESSIMISTIC_WRITE },
    scope,
  );
  if (!order) return false;
  await em.find(
    SalesOrderLine,
    { order: orderId },
    { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: "asc" } },
  );
  return true;
}

async function withVerifiedOrderGraph(
  ctx: CommandRuntimeContext,
  expected: OrderGraphSnapshot | null | undefined,
  scope: { orderId: string; tenantId: string; organizationId: string },
  work: (tx: EntityManager, exists: boolean, current?: OrderGraphSnapshot) => Promise<void>,
  restoring = false,
): Promise<void> {
  const em = (ctx.container.resolve("em") as EntityManager).fork();
  await em.transactional(async (tx) => {
    const exists = await lockOrderForUndo(tx, scope.orderId, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    });
    let current: OrderGraphSnapshot | undefined;
    if (exists && expected) {
      current = await assertOrderGraphUndoCurrent(tx, scope.orderId, expected, restoring);
      tx.clear();
    }
    await work(tx, exists, current);
  });
}

async function undoOrderGraph(
  ctx: CommandRuntimeContext,
  before: OrderGraphSnapshot,
  after: OrderGraphSnapshot | null | undefined,
): Promise<void> {
  ensureOrderScope(ctx, before.order.organizationId, before.order.tenantId);
  let restored: SalesOrder | undefined;
  let previousStatus: string | null = null;
  let restoredFromDeletion = false;
  let notifyCreated = false;
  await withVerifiedOrderGraph(
    ctx,
    after,
    {
      orderId: before.order.id,
      tenantId: before.order.tenantId,
      organizationId: before.order.organizationId,
    },
    async (tx, exists, current) => {
      if (!exists && after) await throwDocumentUndoStale("order");
      const snapshot = after && current ? {
        ...before,
        order: {
          ...before.order,
          addressCustomValues: await restorePrimaryAddressBags(
            "order", before.order.addressCustomValues, after.order.addressCustomValues, current.order.addressCustomValues,
          ),
        },
        addresses: await restoreAdditionalAddressBags("order", before.addresses, after.addresses, current.addresses),
      } : before;
      const result = await restoreOrderGraph(tx, { ...snapshot, lines: await normalizeLoggedOmnibusLines(ctx, snapshot.order, snapshot.lines) }, ctx, exists ? after : null);
      restored = result.order;
      previousStatus = result.previousStatus;
      restoredFromDeletion = !result.existedBeforeRestore;
      notifyCreated = result.notifyCreated;
      await tx.flush();
      if (restoredFromDeletion) {
        await restoreDocumentCreationKey(tx, {
          tenantId: before.order.tenantId,
          organizationId: before.order.organizationId,
          documentKind: "order",
          documentId: before.order.id,
        });
      }
    },
    true,
  );
  if (!restored) return;
  await emitOrderLifecycleEventsForTransition({ order: restored, previousStatus, restoredFromDeletion });
  if (notifyCreated) await notifyStaffOfCreatedOrder(ctx, restored);
  const dataEngine = ctx.container.resolve("dataEngine") as DataEngine;
  await emitCrudUndoSideEffects({
    dataEngine,
    action: "updated",
    entity: restored,
    identifiers: {
      id: restored.id,
      organizationId: restored.organizationId,
      tenantId: restored.tenantId,
    },
    indexer: { entityType: E.sales.sales_order },
  });
}

async function restoreOrderGraph(
  em: EntityManager,
  snapshot: OrderGraphSnapshot,
  ctx: CommandRuntimeContext,
  verified: OrderGraphSnapshot | null = null,
): Promise<{ order: SalesOrder; previousStatus: string | null; existedBeforeRestore: boolean; notifyCreated: boolean }> {
  const shipmentSnapshots = Array.isArray(snapshot.shipments) ? snapshot.shipments : [];
  const paymentSnapshots = Array.isArray(snapshot.payments) ? snapshot.payments : [];
  let order = await findOneWithDecryption(
    em,
    SalesOrder,
    { id: snapshot.order.id },
    {},
    {
      tenantId: snapshot.order.tenantId,
      organizationId: snapshot.order.organizationId,
    },
  );
  const existedBeforeRestore = Boolean(order);
  let existingLines: SalesOrderLine[] = [];
  if (order) {
    if (isCancelledOrderStatus(snapshot.order.status) && !isCancelledOrderStatus(order.status)) {
      await assertOrderCanBeCancelled(em, order);
      await assertOrderCancellationSnapshot(shipmentSnapshots, paymentSnapshots);
    }
    existingLines = await em.find(
      SalesOrderLine,
      { order },
      { orderBy: { lineNumber: "asc" } },
    );
    await assertShippedOrderGraphRestorable(
      em,
      order,
      existingLines,
      snapshot,
    );
  }
  if (!order) {
    order = em.create(SalesOrder, {
      id: snapshot.order.id,
      organizationId: snapshot.order.organizationId,
      tenantId: snapshot.order.tenantId,
      orderNumber: snapshot.order.orderNumber,
      externalReference: snapshot.order.externalReference ?? null,
      customerReference: snapshot.order.customerReference ?? null,
      statusEntryId: snapshot.order.statusEntryId ?? null,
      status: snapshot.order.status ?? null,
      fulfillmentStatusEntryId: snapshot.order.fulfillmentStatusEntryId ?? null,
      fulfillmentStatus: snapshot.order.fulfillmentStatus ?? null,
      paymentStatusEntryId: snapshot.order.paymentStatusEntryId ?? null,
      paymentStatus: snapshot.order.paymentStatus ?? null,
      customerEntityId: snapshot.order.customerEntityId ?? null,
      customerContactId: snapshot.order.customerContactId ?? null,
      customerSnapshot: snapshot.order.customerSnapshot
        ? cloneJson(snapshot.order.customerSnapshot)
        : null,
      billingAddressId: snapshot.order.billingAddressId ?? null,
      shippingAddressId: snapshot.order.shippingAddressId ?? null,
      billingAddressSnapshot: snapshot.order.billingAddressSnapshot
        ? cloneJson(snapshot.order.billingAddressSnapshot)
        : null,
      shippingAddressSnapshot: snapshot.order.shippingAddressSnapshot
        ? cloneJson(snapshot.order.shippingAddressSnapshot)
        : null,
      currencyCode: snapshot.order.currencyCode,
      exchangeRate: snapshot.order.exchangeRate ?? null,
      taxStrategyKey: snapshot.order.taxStrategyKey ?? null,
      discountStrategyKey: snapshot.order.discountStrategyKey ?? null,
      taxInfo: snapshot.order.taxInfo
        ? cloneJson(snapshot.order.taxInfo)
        : null,
      shippingMethodId: snapshot.order.shippingMethodId ?? null,
      shippingMethodCode: snapshot.order.shippingMethodCode ?? null,
      deliveryWindowId: snapshot.order.deliveryWindowId ?? null,
      deliveryWindowCode: snapshot.order.deliveryWindowCode ?? null,
      paymentMethodId: snapshot.order.paymentMethodId ?? null,
      paymentMethodCode: snapshot.order.paymentMethodCode ?? null,
      channelId: snapshot.order.channelId ?? null,
      placedAt: snapshot.order.placedAt
        ? new Date(snapshot.order.placedAt)
        : null,
      expectedDeliveryAt: snapshot.order.expectedDeliveryAt
        ? new Date(snapshot.order.expectedDeliveryAt)
        : null,
      dueAt: snapshot.order.dueAt ? new Date(snapshot.order.dueAt) : null,
      comments: snapshot.order.comments ?? null,
      internalNotes: snapshot.order.internalNotes ?? null,
      shippingMethodSnapshot: snapshot.order.shippingMethodSnapshot
        ? sanitizeMethodSnapshot("shipping", snapshot.order.shippingMethodSnapshot)
        : null,
      deliveryWindowSnapshot: snapshot.order.deliveryWindowSnapshot
        ? cloneJson(snapshot.order.deliveryWindowSnapshot)
        : null,
      paymentMethodSnapshot: snapshot.order.paymentMethodSnapshot
        ? sanitizeMethodSnapshot("payment", snapshot.order.paymentMethodSnapshot)
        : null,
      metadata: snapshot.order.metadata
        ? cloneJson(snapshot.order.metadata)
        : null,
      customFieldSetId: snapshot.order.customFieldSetId ?? null,
      subtotalNetAmount: snapshot.order.subtotalNetAmount,
      subtotalGrossAmount: snapshot.order.subtotalGrossAmount,
      discountTotalAmount: snapshot.order.discountTotalAmount,
      taxTotalAmount: snapshot.order.taxTotalAmount,
      shippingNetAmount: snapshot.order.shippingNetAmount,
      shippingGrossAmount: snapshot.order.shippingGrossAmount,
      surchargeTotalAmount: snapshot.order.surchargeTotalAmount,
      grandTotalNetAmount: snapshot.order.grandTotalNetAmount,
      grandTotalGrossAmount: snapshot.order.grandTotalGrossAmount,
      paidTotalAmount: snapshot.order.paidTotalAmount,
      refundedTotalAmount: snapshot.order.refundedTotalAmount,
      outstandingAmount: snapshot.order.outstandingAmount,
      totalsSnapshot: snapshot.order.totalsSnapshot
        ? cloneJson(snapshot.order.totalsSnapshot)
        : null,
      lineItemCount: snapshot.order.lineItemCount,
      totalsMode: snapshot.order.totalsMode ?? "computed",
      cancellationTransitionId: snapshot.order.cancellationTransitionId ?? null,
      staffNotificationDeferred: snapshot.order.staffNotificationDeferred ?? false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    em.persist(order);
  }
  const previousStatus = existedBeforeRestore ? normalizeStatusValue(order.status) : null;
  applyOrderSnapshot(order, snapshot.order);
  const { notifyCreated } = applyOrderStatusTransitionState(order, {
    previousStatus,
    nextStatus: order.status,
    restoredFromDeletion: !existedBeforeRestore,
  });
  order.addressCustomValues = await sealPrimaryAddressValues(
    em, ctx, "order", snapshot.order, snapshot.order.addressCustomValues ?? null,
  );
  await em.flush();
  const existingAdjustments = await em.find(
    SalesOrderAdjustment,
    { order: order.id },
    { fields: ["id"] },
  );
  await em.nativeDelete(CustomFieldValue, {
    entityId: E.sales.sales_order,
    recordId: order.id,
  });
  if (existingLines.length) {
    await em.nativeDelete(CustomFieldValue, {
      entityId: E.sales.sales_order_line,
      recordId: { $in: existingLines.map((line) => line.id) },
    });
  }
  if (existingAdjustments.length) {
    await em.nativeDelete(CustomFieldValue, {
      entityId: E.sales.sales_order_adjustment,
      recordId: { $in: existingAdjustments.map((adj) => adj.id) },
    });
  }
  const addressSnapshots = Array.isArray(snapshot.addresses)
    ? snapshot.addresses
    : [];
  const noteSnapshots = Array.isArray(snapshot.notes) ? snapshot.notes : [];
  const tagSnapshots = await survivingTagAssignments(em, snapshot.tags, order);
  const existingShipments = await em.find(SalesShipment, { order: order.id });
  const shipmentIds = existingShipments.map((entry) => entry.id);
  if (shipmentIds.length) {
    await em.nativeDelete(SalesShipmentItem, {
      shipment: { $in: shipmentIds },
    });
    await em.nativeDelete(SalesShipment, { id: { $in: shipmentIds } });
    existingShipments.forEach((entry) =>
      em.getUnitOfWork().unsetIdentity(entry),
    );
  }
  await retireOrderPaymentOperationKeys(em, {
    tenantId: order.tenantId,
    organizationId: order.organizationId,
    orderId: order.id,
  });
  await em.nativeDelete(SalesPaymentAllocation, { order: order.id });
  await em.nativeDelete(SalesPayment, { order: order.id });
  const verifiedIds = (entries: ReadonlyArray<{ id: string }> | undefined) =>
    verified ? { id: { $in: (entries ?? []).map((entry) => entry.id) } } : {};
  await em.nativeDelete(SalesDocumentAddress, {
    documentId: order.id,
    documentKind: "order",
    ...verifiedIds(verified?.addresses),
  });
  await em.nativeDelete(SalesNote, {
    contextType: "order",
    contextId: order.id,
    ...verifiedIds(verified?.notes),
  });
  await em.nativeDelete(SalesDocumentTagAssignment, {
    documentId: order.id,
    documentKind: "order",
    ...verifiedIds(verified?.tags),
  });
  await em.nativeDelete(SalesOrderAdjustment, { order: order.id });
  await em.nativeDelete(SalesOrderLine, { order: order.id });
  existingLines.forEach((entry) => em.getUnitOfWork().unsetIdentity(entry));
  existingAdjustments.forEach((entry) =>
    em.getUnitOfWork().unsetIdentity(entry),
  );

  snapshot.lines.forEach((line) => {
    const lineEntity = em.create(SalesOrderLine, {
      id: line.id,
      order,
      organizationId: order.organizationId,
      tenantId: order.tenantId,
      lineNumber: line.lineNumber,
      kind: line.kind as SalesLineKind,
      statusEntryId: line.statusEntryId ?? null,
      status: line.status ?? null,
      productId: line.productId ?? null,
      productVariantId: line.productVariantId ?? null,
      serviceId: line.serviceId ?? null,
      catalogSnapshot: line.catalogSnapshot
        ? cloneJson(line.catalogSnapshot)
        : null,
      name: line.name ?? null,
      description: line.description ?? null,
      comment: line.comment ?? null,
      quantity: line.quantity,
      quantityUnit: line.quantityUnit ?? null,
      normalizedQuantity: line.normalizedQuantity ?? line.quantity,
      normalizedUnit: line.normalizedUnit ?? line.quantityUnit ?? null,
      uomSnapshot: line.uomSnapshot ? cloneJson(line.uomSnapshot) : null,
      reservedQuantity: line.reservedQuantity,
      fulfilledQuantity: line.fulfilledQuantity,
      invoicedQuantity: line.invoicedQuantity,
      returnedQuantity: line.returnedQuantity,
      currencyCode: line.currencyCode,
      unitPriceNet: line.unitPriceNet,
      unitPriceGross: line.unitPriceGross,
      discountAmount: line.discountAmount,
      discountPercent: line.discountPercent,
      taxRate: line.taxRate,
      taxAmount: line.taxAmount,
      // Not repaired from gross: an external line's net is the caller's figure.
      totalNetAmount: isExternalAmountsMode(line.amountsMode)
        ? line.totalNetAmount
        : deriveExactLineNetFromGross(line.totalNetAmount, line.totalGrossAmount, line.taxRate),
      totalGrossAmount: line.totalGrossAmount,
      amountsMode: line.amountsMode ?? "computed",
      configuration: line.configuration ? cloneJson(line.configuration) : null,
      promotionCode: line.promotionCode ?? null,
      promotionSnapshot: line.promotionSnapshot
        ? cloneJson(line.promotionSnapshot)
        : null,
      metadata: line.metadata ? cloneJson(line.metadata) : null,
      customFieldSetId: line.customFieldSetId ?? null,
      omnibusReferenceNet: line.omnibusReferenceNet ? moneyToColumns(restoreMoney(line.omnibusReferenceNet)) : null,
      omnibusReferenceGross: line.omnibusReferenceGross ? moneyToColumns(restoreMoney(line.omnibusReferenceGross)) : null,
      omnibusPromotionAnchorAt: line.omnibusPromotionAnchorAt
        ? new Date(line.omnibusPromotionAnchorAt)
        : null,
      omnibusApplicabilityReason: line.omnibusApplicabilityReason ?? null,
      isPersonalized: line.isPersonalized ?? null,
      personalizationReason: line.personalizationReason ?? null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    em.persist(lineEntity);
  });

  snapshot.adjustments.forEach((adjustment, index) => {
    const adjustmentEntity = em.create(SalesOrderAdjustment, {
      id: adjustment.id,
      order,
      organizationId: order.organizationId,
      tenantId: order.tenantId,
      scope: adjustment.scope,
      kind: adjustment.kind as SalesAdjustmentKind,
      code: adjustment.code ?? null,
      label: adjustment.label ?? null,
      calculatorKey: adjustment.calculatorKey ?? null,
      promotionId: adjustment.promotionId ?? null,
      rate: adjustment.rate,
      amountNet: adjustment.amountNet,
      amountGross: adjustment.amountGross,
      currencyCode: adjustment.currencyCode ?? null,
      metadata: adjustment.metadata ? cloneJson(adjustment.metadata) : null,
      position: adjustment.position ?? index,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    adjustmentEntity.orderLine = null;
    em.persist(adjustmentEntity);
  });

  for (const entry of addressSnapshots) {
    const customValues = await sealAddressCustomValues(ctx.container, {
      tenantId: entry.tenantId,
      organizationId: entry.organizationId,
      entityId: E.sales.sales_document_address,
      column: "customValues",
      values: entry.addressCustomValues ?? null,
      em,
    });
    const entity = em.create(SalesDocumentAddress, {
      customValues,
      id: entry.id,
      organizationId: entry.organizationId,
      tenantId: entry.tenantId,
      documentId: order.id,
      documentKind: "order",
      customerAddressId: entry.customerAddressId ?? null,
      name: entry.name ?? null,
      purpose: entry.purpose ?? null,
      companyName: entry.companyName ?? null,
      addressLine1: entry.addressLine1,
      addressLine2: entry.addressLine2 ?? null,
      city: entry.city ?? null,
      region: entry.region ?? null,
      postalCode: entry.postalCode ?? null,
      country: entry.country ?? null,
      buildingNumber: entry.buildingNumber ?? null,
      flatNumber: entry.flatNumber ?? null,
      latitude: entry.latitude ?? null,
      longitude: entry.longitude ?? null,
      order,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    em.persist(entity);
  }

  noteSnapshots.forEach((entry) => {
    const entity = em.create(SalesNote, {
      id: entry.id,
      organizationId: entry.organizationId,
      tenantId: entry.tenantId,
      contextType: "order",
      contextId: order.id,
      order,
      quote: null,
      body: entry.body,
      authorUserId: entry.authorUserId ?? null,
      appearanceIcon: entry.appearanceIcon ?? null,
      appearanceColor: entry.appearanceColor ?? null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    em.persist(entity);
  });

  tagSnapshots.forEach((entry) => {
    const tag = em.getReference(SalesDocumentTag, entry.tagId);
    const assignment = em.create(SalesDocumentTagAssignment, {
      id: entry.id,
      organizationId: entry.organizationId,
      tenantId: entry.tenantId,
      documentId: order.id,
      documentKind: "order",
      tag,
      order,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    em.persist(assignment);
  });

  if (snapshot.order.customFields) {
    await setRecordCustomFields(em, {
      entityId: E.sales.sales_order,
      recordId: order.id,
      organizationId: order.organizationId,
      tenantId: order.tenantId,
      values: toSnapshotCustomFieldWriteValues(snapshot.order.customFields),
    });
  }
  for (const line of snapshot.lines) {
    if (!line.customFields) continue;
    await setRecordCustomFields(em, {
      entityId: E.sales.sales_order_line,
      recordId: line.id,
      organizationId: order.organizationId,
      tenantId: order.tenantId,
      values: toSnapshotCustomFieldWriteValues(line.customFields),
    });
  }
  for (const adjustment of snapshot.adjustments) {
    if (!adjustment.customFields) continue;
    await setRecordCustomFields(em, {
      entityId: E.sales.sales_order_adjustment,
      recordId: adjustment.id,
      organizationId: order.organizationId,
      tenantId: order.tenantId,
      values: toSnapshotCustomFieldWriteValues(adjustment.customFields),
    });
  }

  for (const shipment of shipmentSnapshots) {
    await restoreShipmentSnapshot(em, shipment);
  }

  for (const payment of paymentSnapshots) {
    await restorePaymentSnapshot(em, payment);
  }

  if (snapshot.recurrence !== undefined) {
    await em.flush();
    await restoreOrderRecurrence(em, order, snapshot.recurrence);
  }

  return { order, previousStatus, existedBeforeRestore, notifyCreated };
}

type CreateQuoteResult = { quoteId: string; recurrence?: QuoteRecurrenceSnapshot; duplicate?: true };

/**
 * The approval verdict is honoured only from a trusted system caller's `approvalClaim`; a redo
 * replays the recorded verdict verbatim. Anyone else's claim is ignored.
 */
async function resolveCreatedQuoteApprovalRequirement(
  ctx: CommandRuntimeContext,
  parsed: QuoteCreateInput,
  claim: QuoteApprovalClaim | null,
  replay: DocumentCreateReplay | undefined,
  totals: SalesDocumentCalculationResult["totals"],
): Promise<Record<string, unknown> | null> {
  if (replay) return replay.approvalRequirement ? cloneJson(replay.approvalRequirement) : null;
  if (!claim) return null;
  const scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId };
  const shippingGross = resolveExactDecimal(totals.shippingGrossAmountExact, totals.shippingGrossAmount);
  const quotedShippingGross = shippingGross && !isZeroDecimal(shippingGross)
    ? snapshotMoney(await resolveMoney(ctx.container, scope, { amount: shippingGross, currencyCode: parsed.currencyCode }))
    : null;
  const requirement = await buildQuoteApprovalRequirement({
    claim,
    buyerCustomerEntityId: parsed.customerEntityId ?? null,
    quotedShippingGross,
    lookupApproval: createQuoteApprovalLookup(ctx.container, scope),
  });
  return requirement;
}

const createQuoteCommand = {
  id: "sales.quotes.create",
  replayAuthorization: {
    features: ["sales.quotes.manage"],
  },
  authorizeReplay: createDocumentCreateAuthorizeReplay("quote"),
  async execute(
    rawInput: QuoteCreateCommandInput,
    ctx: CommandRuntimeContext,
    ignoreMissingTags = false,
    redoLogEntry?: CommandUndoLogEntry,
  ): Promise<CreateQuoteResult> {
    const initial = quoteCreateSchema.parse(rawInput ?? {});
    const approvalClaim = readTrustedQuoteApprovalClaim(rawInput, ctx);
    if (initial.recurrence) {
      ensureQuoteScope(ctx, initial.organizationId, initial.tenantId);
      await ensureRecurrenceWritePermission(ctx, "quote", {
        organizationId: initial.organizationId,
        tenantId: initial.tenantId,
      });
    }
    const creationKey: DocumentCreationKeyLookup | null = initial.creationKey
      ? { tenantId: initial.tenantId, organizationId: initial.organizationId, creationKey: initial.creationKey }
      : null;
    const replayingCreate = Boolean(readDocumentCreateReplay(ctx, initial));
    if (creationKey && !replayingCreate) {
      ensureQuoteScope(ctx, initial.organizationId, initial.tenantId);
      const recordedQuoteId = await findRecordedDocumentCreation(ctx, creationKey, "quote");
      if (recordedQuoteId) return { quoteId: recordedQuoteId, duplicate: true };
    }
    const quoteNumber = await resolveDocumentCreateNumber(ctx, initial, "quote", initial.quoteNumber);
    const parsed = quoteCreateSchema.parse({ ...initial, quoteNumber });
    const ensuredQuoteNumber = parsed.quoteNumber ?? quoteNumber;
    if (!ensuredQuoteNumber) {
      throw new CrudHttpError(400, { error: "Quote number is required." });
    }
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    const {
      customerSnapshot: resolvedCustomerSnapshot,
      billingAddressSnapshot: resolvedBillingSnapshot,
      shippingAddressSnapshot: resolvedShippingSnapshot,
      shippingMethod,
      deliveryWindow,
      paymentMethod,
    } = await resolveDocumentReferences(ctx.container, em, parsed);
    const quoteStatus = await resolveSalesStatusValue(
      em,
      parsed.statusEntryId ?? null,
      { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
    );
    await assertLineServicesExistInScope(
      em,
      { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
      (parsed.lines ?? []).map((line, index) => ({
        serviceId: line.serviceId,
        lineNumber: line.lineNumber ?? index + 1,
      })),
    );
    const replay = readDocumentCreateReplay(ctx, parsed);
    const quoteId = replay?.id ?? randomUUID();
    const hasAddressEdit = hasPrimaryAddressCustomEdit(parsed);
    const quote = em.create(SalesQuote, {
      id: quoteId,
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      quoteNumber: ensuredQuoteNumber,
      externalReference: parsed.externalReference ?? null,
      customerReference: parsed.customerReference ?? null,
      statusEntryId: parsed.statusEntryId ?? null,
      status: quoteStatus,
      customerEntityId: parsed.customerEntityId ?? null,
      customerContactId: parsed.customerContactId ?? null,
      customerSnapshot: resolvedCustomerSnapshot
        ? cloneJson(resolvedCustomerSnapshot)
        : null,
      billingAddressId: parsed.billingAddressId ?? null,
      shippingAddressId: parsed.shippingAddressId ?? null,
      billingAddressSnapshot: resolvedBillingSnapshot
        ? cloneJson(resolvedBillingSnapshot)
        : null,
      shippingAddressSnapshot: resolvedShippingSnapshot
        ? cloneJson(resolvedShippingSnapshot)
        : null,
      currencyCode: parsed.currencyCode,
      validFrom: parsed.validFrom ?? null,
      validUntil: parsed.validUntil ?? null,
      comments: parsed.comments ?? null,
      taxInfo: parsed.taxInfo ? cloneJson(parsed.taxInfo) : null,
      shippingMethodId: parsed.shippingMethodId ?? null,
      shippingMethod: shippingMethod ?? null,
      shippingMethodCode:
        parsed.shippingMethodCode ?? shippingMethod?.code ?? null,
      deliveryWindowId: parsed.deliveryWindowId ?? null,
      deliveryWindow: deliveryWindow ?? null,
      deliveryWindowCode:
        parsed.deliveryWindowCode ?? deliveryWindow?.code ?? null,
      paymentMethodId: parsed.paymentMethodId ?? null,
      paymentMethod: paymentMethod ?? null,
      paymentMethodCode:
        parsed.paymentMethodCode ?? paymentMethod?.code ?? null,
      shippingMethodSnapshot: parsed.shippingMethodSnapshot
        ? sanitizeMethodSnapshot("shipping", parsed.shippingMethodSnapshot)
        : buildShippingMethodSnapshotFromEntity(shippingMethod),
      deliveryWindowSnapshot: parsed.deliveryWindowSnapshot
        ? cloneJson(parsed.deliveryWindowSnapshot)
        : deliveryWindow
          ? {
              id: deliveryWindow.id,
              code: deliveryWindow.code,
              name: deliveryWindow.name,
              description: deliveryWindow.description ?? null,
              leadTimeDays: deliveryWindow.leadTimeDays ?? null,
              cutoffTime: deliveryWindow.cutoffTime ?? null,
              timezone: deliveryWindow.timezone ?? null,
            }
          : null,
      paymentMethodSnapshot: parsed.paymentMethodSnapshot
        ? sanitizeMethodSnapshot("payment", parsed.paymentMethodSnapshot)
        : buildPaymentMethodSnapshotFromEntity(paymentMethod),
      metadata: parsed.metadata ? cloneJson(parsed.metadata) : null,
      channelId: parsed.channelId ?? null,
      customFieldSetId: parsed.customFieldSetId ?? null,
      subtotalNetAmount: "0",
      subtotalGrossAmount: "0",
      discountTotalAmount: "0",
      taxTotalAmount: "0",
      grandTotalNetAmount: "0",
      grandTotalGrossAmount: "0",
      lineItemCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await assertAmountsModeUnsupportedOnQuote(parsed.lines ?? []);
    const lineInputs = (parsed.lines ?? []).map((line, index) =>
      withExactAmounts(
        quoteLineCreateSchema.parse({
          ...line,
          organizationId: parsed.organizationId,
          tenantId: parsed.tenantId,
          quoteId: quote.id,
          lineNumber: line.lineNumber ?? index + 1,
        }),
        rawListItem(rawInput, "lines", index),
        LINE_EXACT_AMOUNT_FIELDS,
      ),
    );
    const uomResolver = createUomResolver(ctx.container);
    const lineAmountDecimalPlaces = await resolveCurrencyAmountDecimalPlaces(ctx.container, {
      code: quote.currencyCode,
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
    });
    const normalizedLineInputs = await Promise.all(
      lineInputs.map(async (line) => {
        const normalized = await normalizeLineUom({
          em,
          resolver: uomResolver,
          organizationId: parsed.organizationId,
          tenantId: parsed.tenantId,
          amountDecimalPlaces: lineAmountDecimalPlaces,
          line,
        });
        return {
          ...line,
          quantity: normalized.quantity,
          quantityUnit: normalized.quantityUnit,
          normalizedQuantity: normalized.normalizedQuantity,
          normalizedUnit: normalized.normalizedUnit,
          uomSnapshot: normalized.uomSnapshot,
        };
      }),
    );
    const adjustmentInputs = parsed.adjustments
      ? parsed.adjustments.map((adj, index) =>
          withExactAmounts(
            quoteAdjustmentCreateSchema.parse({
              ...adj,
              organizationId: parsed.organizationId,
              tenantId: parsed.tenantId,
              quoteId: quote.id,
            }),
            rawListItem(rawInput, "adjustments", index),
            ADJUSTMENT_EXACT_AMOUNT_FIELDS,
          ),
        )
      : null;

    const lineSnapshots: SalesLineSnapshot[] = normalizedLineInputs.map(
      (line, index) =>
        createLineSnapshotFromInput(line, line.lineNumber ?? index + 1),
    );
    for (const line of lineSnapshots) {
      await assertLineReferencesConsistent(line, line.lineNumber ?? 1);
    }
    const adjustmentDrafts: SalesAdjustmentDraft[] = adjustmentInputs
      ? adjustmentInputs.map((adj) => createAdjustmentDraftFromInput(adj))
      : [];

    const salesCalculationService =
      ctx.container.resolve<SalesCalculationService>("salesCalculationService");
    const calculationContext = buildCalculationContext({
      tenantId: quote.tenantId,
      organizationId: quote.organizationId,
      currencyCode: quote.currencyCode,
      shippingSnapshot: quote.shippingMethodSnapshot,
      paymentSnapshot: quote.paymentMethodSnapshot,
      shippingMethodId: quote.shippingMethodId ?? null,
      paymentMethodId: quote.paymentMethodId ?? null,
      shippingMethodCode: quote.shippingMethodCode ?? null,
      paymentMethodCode: quote.paymentMethodCode ?? null,
    });
    const calculation = await calculateDocumentTotalsInCurrency(salesCalculationService, {
      documentKind: "quote",
      lines: lineSnapshots,
      adjustments: adjustmentDrafts,
      context: calculationContext,
    });
    quote.approvalRequirement = await resolveCreatedQuoteApprovalRequirement(ctx, parsed, approvalClaim, replay, calculation.totals);

    let eventBus: EventBus | null = null;
    try {
      eventBus = ctx.container.resolve("eventBus") as EventBus;
    } catch {
      eventBus = null;
    }
    let linesWithCustomFields: SalesQuoteLine[] = [];
    // Persist the quote header, lines, adjustments, totals and tags atomically.
    // replace*/setRecordCustomFields flush mid-build, so without a transaction a
    // later failure (e.g. tag sync) would leave a half-built quote committed (#2336).
    let createdLines: SalesQuoteLine[] = [];
    let recurrence: QuoteRecurrenceSnapshot | null | undefined;
    let createdSnapshot: QuoteGraphSnapshot | null = null;
    const recordedQuoteId = await runKeyedDocumentCreate(ctx, creationKey, replayingCreate, "quote", () => withAtomicFlush(
      em,
      [
        async () => {
          if (hasAddressEdit) {
            quote.addressCustomValues = await resolvePrimaryAddressValues(em, ctx, {
              kind: "quote", tenantId: parsed.tenantId, organizationId: parsed.organizationId,
              customerId: parsed.customerEntityId, current: quote, input: parsed, redoLogEntry,
            });
          }
          em.persist(quote);
          if (creationKey) await writeDocumentCreationKey(em, creationKey, { kind: "quote", id: quote.id }, replayingCreate);
          ({ createdLines, linesWithCustomFields } = await replaceQuoteLines(
            em,
            quote,
            calculation,
            normalizedLineInputs,
            ctx,
            replay,
          ));
          await replaceQuoteAdjustments(
            em,
            quote,
            calculation,
            adjustmentInputs,
          );
          applyQuoteTotals(quote, calculation.totals, calculation.lines.length);
          await emitTotalsCalculated(eventBus, {
            documentKind: "quote",
            documentId: quote.id,
            organizationId: quote.organizationId,
            tenantId: quote.tenantId,
            customerId: quote.customerEntityId ?? null,
            totals: calculation.totals,
            lineCount: calculation.lines.length,
          });
          await syncSalesDocumentTags(em, {
            documentId: quote.id,
            kind: "quote",
            organizationId: quote.organizationId,
            tenantId: quote.tenantId,
            tagIds: parsed.tags,
            ignoreMissing: ignoreMissingTags,
          });
          await setDocumentCustomFieldsIfSupplied(em, {
            entityId: E.sales.sales_quote,
            recordId: quote.id,
            organizationId: quote.organizationId,
            tenantId: quote.tenantId,
            customFields: parsed.customFields,
          });
        },
        async () => {
          recurrence = await writeQuoteRecurrence(em, quote, parsed.recurrence);
        },
        ...(hasAddressEdit ? [async () => {
          createdSnapshot = await loadQuoteSnapshot(em.fork({ keepTransactionContext: true }), quote.id, recurrence ?? null);
        }] : []),
      ],
      { transaction: true },
    ));
    if (recordedQuoteId) return { quoteId: recordedQuoteId, duplicate: true };

    // Create notification for users with sales.quotes.manage feature
    try {
      const notificationService = resolveNotificationService(ctx.container);
      const typeDef = notificationTypes.find(
        (type) => type.type === "sales.quote.created",
      );
      if (typeDef) {
        const totalAmount =
          quote.grandTotalGrossAmount && quote.currencyCode
            ? `${quote.grandTotalGrossAmount} ${quote.currencyCode}`
            : "";
        const totalDisplay = totalAmount ? ` (${totalAmount})` : "";
        const notificationInput = buildFeatureNotificationFromType(typeDef, {
          requiredFeature: "sales.quotes.manage",
          bodyVariables: {
            quoteNumber: quote.quoteNumber,
            total: totalDisplay,
            totalAmount,
          },
          sourceEntityType: "sales:quote",
          sourceEntityId: quote.id,
          linkHref: `/backend/sales/quotes/${quote.id}`,
        });

        // Bulk-import backfills opt out of the per-record notification fan-out (and its inline
        // e-mail delivery); interactive creates are unaffected.
        if (!ctx.bulkImport?.skipNotifications) {
          await notificationService.createForFeature(notificationInput, {
            tenantId: quote.tenantId,
            organizationId: quote.organizationId ?? null,
          });
        }
      }
    } catch (err) {
      // Notification creation is non-critical, don't fail the command
      logger.error("sales.quotes.create failed to create notification", { err });
    }

    // Emit CRUD side effects to trigger workflow event listeners
    const dataEngine = ctx.container.resolve("dataEngine") as DataEngine;
    await queueCreatedLineIndexes(dataEngine, linesWithCustomFields, E.sales.sales_quote_line);
    await emitCrudSideEffects({
      dataEngine,
      action: "created",
      entity: quote,
      identifiers: {
        id: quote.id,
        organizationId: quote.organizationId,
        tenantId: quote.tenantId,
      },
      events: quoteCrudEvents,
      indexer: { entityType: E.sales.sales_quote },
      actorUserId: ctx.auth?.sub ?? null,
    });

    // Invalidate cache
    const resourceKind =
      deriveResourceFromCommandId(createQuoteCommand.id) ?? "sales.quote";
    await invalidateCrudCache(
      ctx.container,
      resourceKind,
      {
        id: quote.id,
        organizationId: quote.organizationId,
        tenantId: quote.tenantId,
      },
      ctx.auth?.tenantId ?? null,
      "created",
    );

    const result: CreateQuoteResult = { quoteId: quote.id, ...(recurrence ? { recurrence } : {}) };
    documentCreateLineIds.set(result, createdLines.map((line) => line.id));
    if (createdSnapshot) lockedQuoteGraphSnapshots.set(result, { before: null, after: createdSnapshot });
    return result;
  },
  captureAfter: async (_input, result, ctx) =>
    result.duplicate ? null : captureLockedQuoteGraphAfter(ctx, result, result.quoteId, result.recurrence ?? null),
  buildLog: async ({ input, result, snapshots }) => {
    if (result?.duplicate) return { skipLog: true };
    const after = snapshots.after as QuoteGraphSnapshot | undefined;
    if (!after) return null;
    const { translate } = await resolveTranslations();
    return {
      actionLabel: translate("sales.audit.quotes.create", "Create sales quote"),
      resourceKind: "sales.quote",
      resourceId: result.quoteId,
      tenantId: after.quote.tenantId,
      organizationId: after.quote.organizationId,
      snapshotAfter: after,
      redoInput: sanitizeDocumentCommandInput(input),
      payload: {
        undo: {
          after,
          lineIds: documentCreateLineIds.get(result),
        } satisfies QuoteCreateUndoPayload,
      },
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<QuoteUndoPayload>(logEntry);
    const after = payload?.after;
    if (!after) return;
    ensureQuoteScope(ctx, after.quote.organizationId, after.quote.tenantId);
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    await em.transactional(async (tx) => {
      const quote = await findOneWithDecryption(
        tx,
        SalesQuote,
        { id: after.quote.id },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
        {
          tenantId: after.quote.tenantId,
          organizationId: after.quote.organizationId,
        },
      );
      if (!quote) return;
      await assertQuoteGraphUndoCurrent(tx, quote.id, after);
      await tx.nativeDelete(SalesQuoteRecurrence, {
        quote: quote.id,
        tenantId: quote.tenantId,
        organizationId: quote.organizationId,
      });
      await tx.nativeDelete(SalesQuoteAdjustment, { quote: quote.id });
      await tx.nativeDelete(SalesQuoteLine, { quote: quote.id });
      await markDocumentCreationKeysRemoved(tx, {
        tenantId: quote.tenantId,
        organizationId: quote.organizationId,
        documentKind: "quote",
        documentIds: [quote.id],
      });
      tx.remove(quote);
      await tx.flush();
    });
  },
  async redo({ input, ctx, logEntry }): Promise<CreateQuoteResult> {
    const payload = extractUndoPayload<QuoteCreateUndoPayload>(logEntry);
    const after = payload?.after;
    if (!after) return createQuoteCommand.execute(input, ctx, true, logEntry);
    ensureQuoteScope(ctx, after.quote.organizationId, after.quote.tenantId);
    const parsed = quoteCreateSchema.parse(input);
    const replayInputs = withExactListAmounts(parsed.lines, input, "lines", LINE_EXACT_AMOUNT_FIELDS) ?? parsed.lines;
    const replayCtx: DocumentCreateReplayContext = {
      ...ctx,
      [documentCreateReplay]: {
        ...buildDocumentCreateReplay(after.quote, after.quote.quoteNumber, await normalizeLoggedOmnibusLines(ctx, after.quote, after.lines), replayInputs ?? [], payload.lineIds),
        approvalRequirement: after.quote.approvalRequirement ?? null,
      },
    };
    return createQuoteCommand.execute(input, replayCtx, true, logEntry);
  },
} satisfies CommandHandler<QuoteCreateCommandInput, CreateQuoteResult>;

const deleteQuoteCommand: CommandHandler<
  { body?: Record<string, unknown>; query?: Record<string, unknown> },
  { quoteId: string }
> = {
  id: "sales.quotes.delete",
  replayAuthorization: { features: ["sales.quotes.manage"] },
  prepareSnapshotInsideTransaction: true,
  async prepare(input, ctx) {
    const id = requireId(input, "Quote id is required");
    const em = ctx.transactionalEm?.fork({ keepTransactionContext: true }) ?? (ctx.container.resolve("em") as EntityManager);
    const snapshot = await loadQuoteSnapshot(em, id);
    if (snapshot) {
      ensureQuoteScope(
        ctx,
        snapshot.quote.organizationId,
        snapshot.quote.tenantId,
        await translateQuoteNotFound(),
      );
    }
    return snapshot ? { before: snapshot } : {};
  },
  async execute(input, ctx) {
    const id = requireId(input, "Quote id is required");
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    const existingQuote = await findOneWithDecryption(em, SalesQuote, { id });
    if (!existingQuote)
      throw notFound(await translateQuoteNotFound());
    ensureQuoteScope(
      ctx,
      existingQuote.organizationId,
      existingQuote.tenantId,
      await translateQuoteNotFound(),
    );
    const scope = { tenantId: existingQuote.tenantId, organizationId: existingQuote.organizationId };
    const deletedEntities: Array<[entities: DeletableEntity | DeletableEntity[], entityType: string]> = [];
    // Delete the quote and its cascade atomically so a mid-cascade failure
    // cannot leave a partially-deleted quote committed (#2336).
    await withAtomicFlush(
      em,
      [
        async () => {
          const quote = await findOneWithDecryption(
            em,
            SalesQuote,
            { id, ...scope },
            { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
            scope,
          );
          if (!quote) {
            const { translate } = await resolveTranslations();
            throw notFound(translate("sales.documents.detail.notFound", "Document not found."));
          }
          await enforceSalesDocumentOptimisticLock(ctx, quote, SALES_RESOURCE_KIND_QUOTE);
          await ctx.beforeTransactionalWrite?.(em, input);
          const [addresses, notes, tags, adjustments, lines] = await Promise.all([
            findWithDecryption(
              em,
              SalesDocumentAddress,
              { documentId: quote.id, documentKind: "quote" },
              undefined,
              scope,
            ),
            findWithDecryption(
              em,
              SalesNote,
              { contextType: "quote", contextId: quote.id },
              undefined,
              scope,
            ),
            em.find(SalesDocumentTagAssignment, {
              documentId: quote.id,
              documentKind: "quote",
            }),
            em.find(SalesQuoteAdjustment, { quote: quote.id }),
            em.find(SalesQuoteLine, { quote: quote.id }),
          ]);
          await em.nativeDelete(SalesDocumentAddress, {
            documentId: quote.id,
            documentKind: "quote",
          });
          await em.nativeDelete(SalesNote, {
            contextType: "quote",
            contextId: quote.id,
          });
          await em.nativeDelete(SalesDocumentTagAssignment, {
            documentId: quote.id,
            documentKind: "quote",
          });
          await em.nativeDelete(SalesQuoteRecurrence, {
            quote: quote.id,
            tenantId: quote.tenantId,
            organizationId: quote.organizationId,
          });
          await em.nativeDelete(SalesQuoteAdjustment, { quote: quote.id });
          await em.nativeDelete(SalesQuoteLine, { quote: quote.id });
          await markDocumentCreationKeysRemoved(em, {
            ...scope,
            documentKind: "quote",
            documentIds: [quote.id],
          });
          em.remove(quote);
          deletedEntities.push(
            [quote, E.sales.sales_quote],
            [lines, E.sales.sales_quote_line],
            [adjustments, E.sales.sales_quote_adjustment],
            [addresses, E.sales.sales_document_address],
            [notes, E.sales.sales_note],
            [tags, E.sales.sales_document_tag_assignment],
          );
        },
      ],
      { transaction: true },
    );
    const dataEngine = ctx.container.resolve<DataEngine>("dataEngine");
    await Promise.all(
      deletedEntities.map(([entities, entityType]) => queueDeletionSideEffects(dataEngine, entities, entityType)),
    );
    return { quoteId: id };
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as QuoteGraphSnapshot | undefined;
    if (!before) return null;
    const { translate } = await resolveTranslations();
    return {
      actionLabel: translate("sales.audit.quotes.delete", "Delete sales quote"),
      resourceKind: "sales.quote",
      resourceId: before.quote.id,
      tenantId: before.quote.tenantId,
      organizationId: before.quote.organizationId,
      snapshotBefore: before,
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<QuoteUndoPayload>(logEntry);
    const before = payload?.before;
    if (!before) return;
    await undoQuoteGraph(ctx, before, payload?.after);
  },
};

type TotalsCalculatedPayload = Parameters<typeof emitTotalsCalculated>[1];
type LockedGraphWrite<TResult> = {
  result: TResult;
  calculation: SalesDocumentCalculationResult;
};
type LockedGraphSnapshots<TSnapshot> = {
  before: TSnapshot | null;
  after: TSnapshot | null;
};
type LockedGraphKind<TDocument, TSnapshot> = {
  documentKind: SalesDocumentKind;
  lock: (
    em: EntityManager,
    ctx: CommandRuntimeContext,
    documentId: string,
    missingMessage: string,
  ) => Promise<TDocument>;
  loadSnapshot: (em: EntityManager, documentId: string) => Promise<TSnapshot | null>;
  snapshots: WeakMap<object, LockedGraphSnapshots<TSnapshot>>;
};

const lockedGraphWriteInputs = new WeakSet<object>();
const lockedOrderGraphSnapshots = new WeakMap<object, LockedGraphSnapshots<OrderGraphSnapshot>>();
const lockedQuoteGraphSnapshots = new WeakMap<object, LockedGraphSnapshots<QuoteGraphSnapshot>>();

function resolveRequestDecryptionScope(ctx: CommandRuntimeContext) {
  return {
    tenantId: ctx.auth?.tenantId ?? undefined,
    organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? undefined,
  };
}

async function lockOrderForTotalsWrite(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  orderId: string,
  missingOrderMessage: string,
): Promise<SalesOrder> {
  const existingOrder = await findOneWithDecryption(
    em,
    SalesOrder,
    { id: orderId, deletedAt: null },
    {},
    resolveRequestDecryptionScope(ctx),
  );
  if (!existingOrder) throw notFound(missingOrderMessage);
  ensureOrderScope(ctx, existingOrder.organizationId, existingOrder.tenantId, missingOrderMessage);
  const scope = {
    tenantId: existingOrder.tenantId,
    organizationId: existingOrder.organizationId,
  };
  if (!(await lockSalesDocumentRow(em, "sales_orders", orderId, scope))) {
    throw notFound(missingOrderMessage);
  }
  const order = await findOneWithDecryption(
    em,
    SalesOrder,
    { id: orderId, deletedAt: null, ...scope },
    { refresh: true },
    scope,
  );
  if (!order) throw notFound(missingOrderMessage);
  await enforceSalesDocumentOptimisticLock(ctx, order, SALES_RESOURCE_KIND_ORDER);
  return order;
}

async function lockQuoteForTotalsWrite(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  quoteId: string,
  missingQuoteMessage: string,
): Promise<SalesQuote> {
  const existingQuote = await findOneWithDecryption(
    em,
    SalesQuote,
    { id: quoteId, deletedAt: null },
    {},
    resolveRequestDecryptionScope(ctx),
  );
  if (!existingQuote) throw notFound(missingQuoteMessage);
  ensureQuoteScope(ctx, existingQuote.organizationId, existingQuote.tenantId, missingQuoteMessage);
  const scope = {
    tenantId: existingQuote.tenantId,
    organizationId: existingQuote.organizationId,
  };
  if (!(await lockSalesDocumentRow(em, "sales_quotes", quoteId, scope))) {
    throw notFound(missingQuoteMessage);
  }
  const quote = await findOneWithDecryption(
    em,
    SalesQuote,
    { id: quoteId, deletedAt: null, ...scope },
    { refresh: true },
    scope,
  );
  if (!quote) throw notFound(missingQuoteMessage);
  await enforceSalesDocumentOptimisticLock(ctx, quote, SALES_RESOURCE_KIND_QUOTE);
  return quote;
}

function buildTotalsCalculatedPayload(
  documentKind: SalesDocumentKind,
  document: SalesOrder | SalesQuote,
  calculation: SalesDocumentCalculationResult,
): TotalsCalculatedPayload {
  return {
    documentKind,
    documentId: document.id,
    organizationId: document.organizationId,
    tenantId: document.tenantId,
    customerId: document.customerEntityId ?? null,
    totals: calculation.totals,
    lineCount: calculation.lines.length,
  };
}

async function emitCommittedTotalsCalculated(
  ctx: CommandRuntimeContext,
  payload: TotalsCalculatedPayload | null,
): Promise<void> {
  if (!payload) return;
  let eventBus: EventBus | null = null;
  try {
    eventBus = ctx.container.resolve("eventBus") as EventBus;
  } catch {
    eventBus = null;
  }
  await emitTotalsCalculated(eventBus, payload);
}

const lockedOrderGraphKind: LockedGraphKind<SalesOrder, OrderGraphSnapshot> = {
  documentKind: "order",
  lock: lockOrderForTotalsWrite,
  loadSnapshot: loadOrderSnapshot,
  snapshots: lockedOrderGraphSnapshots,
};

const lockedQuoteGraphKind: LockedGraphKind<SalesQuote, QuoteGraphSnapshot> = {
  documentKind: "quote",
  lock: lockQuoteForTotalsWrite,
  loadSnapshot: loadQuoteSnapshot,
  snapshots: lockedQuoteGraphSnapshots,
};

function markLockedGraphWrite(input: object): Record<string, never> {
  lockedGraphWriteInputs.add(input);
  return {};
}

async function writeLockedDocumentGraph<
  TDocument extends SalesOrder | SalesQuote,
  TSnapshot,
  TResult extends object,
>(
  kind: LockedGraphKind<TDocument, TSnapshot>,
  input: object,
  ctx: CommandRuntimeContext,
  documentId: string,
  missingMessage: string,
  write: (em: EntityManager, document: TDocument) => Promise<LockedGraphWrite<TResult>>,
): Promise<TResult> {
  const em = (ctx.container.resolve("em") as EntityManager).fork();
  const captureSnapshots = lockedGraphWriteInputs.has(input);
  let written!: LockedGraphWrite<TResult>;
  let totalsEvent!: TotalsCalculatedPayload;
  let before: TSnapshot | null = null;
  let after: TSnapshot | null = null;
  await withAtomicFlush(
    em,
    [
      async () => {
        const document = await kind.lock(em, ctx, documentId, missingMessage);
        if (captureSnapshots) before = await kind.loadSnapshot(em, document.id);
        written = await write(em, document);
        totalsEvent = buildTotalsCalculatedPayload(
          kind.documentKind,
          document,
          written.calculation,
        );
      },
      ...(captureSnapshots
        ? [
            async () => {
              em.clear();
              after = await kind.loadSnapshot(em, documentId);
            },
          ]
        : []),
    ],
    { transaction: true },
  );
  if (captureSnapshots) kind.snapshots.set(written.result, { before, after });
  await emitCommittedTotalsCalculated(ctx, totalsEvent);
  return written.result;
}

function writeLockedOrderGraph<TResult extends object>(
  input: object,
  ctx: CommandRuntimeContext,
  orderId: string,
  missingOrderMessage: string,
  write: (em: EntityManager, order: SalesOrder) => Promise<LockedGraphWrite<TResult>>,
): Promise<TResult> {
  return writeLockedDocumentGraph(lockedOrderGraphKind, input, ctx, orderId, missingOrderMessage, write);
}

function writeLockedQuoteGraph<TResult extends object>(
  input: object,
  ctx: CommandRuntimeContext,
  quoteId: string,
  missingQuoteMessage: string,
  write: (em: EntityManager, quote: SalesQuote) => Promise<LockedGraphWrite<TResult>>,
): Promise<TResult> {
  return writeLockedDocumentGraph(lockedQuoteGraphKind, input, ctx, quoteId, missingQuoteMessage, write);
}

function resolveLockedOrderGraphBefore(
  result: object,
  preparedBefore: unknown,
): OrderGraphSnapshot | undefined {
  return (
    lockedOrderGraphSnapshots.get(result)?.before ??
    (preparedBefore as OrderGraphSnapshot | undefined)
  );
}

function resolveLockedQuoteGraphBefore(
  result: object,
  preparedBefore: unknown,
): QuoteGraphSnapshot | undefined {
  return (
    lockedQuoteGraphSnapshots.get(result)?.before ??
    (preparedBefore as QuoteGraphSnapshot | undefined)
  );
}

async function captureLockedOrderGraphAfter(
  ctx: CommandRuntimeContext,
  result: object,
  orderId: string,
  recurrence?: OrderRecurrenceSnapshot | null,
): Promise<OrderGraphSnapshot | null> {
  const locked = lockedOrderGraphSnapshots.get(result);
  if (locked) return locked.after;
  const em = (ctx.container.resolve("em") as EntityManager).fork();
  return loadOrderSnapshot(em, orderId, recurrence);
}

async function captureLockedQuoteGraphAfter(
  ctx: CommandRuntimeContext,
  result: object,
  quoteId: string,
  recurrence?: QuoteRecurrenceSnapshot | null,
): Promise<QuoteGraphSnapshot | null> {
  const locked = lockedQuoteGraphSnapshots.get(result);
  if (locked) return locked.after;
  const em = (ctx.container.resolve("em") as EntityManager).fork();
  return loadQuoteSnapshot(em, quoteId, recurrence);
}

async function invalidateSentQuoteAcceptance(
  em: EntityManager,
  quote: SalesQuote,
  wasSent = (quote.status ?? null) === "sent",
): Promise<boolean> {
  if (!wasSent) return false;
  quote.acceptanceToken = null;
  quote.sentAt = null;
  quote.status = "draft";
  quote.statusEntryId = await resolveStatusEntryIdByValue(em, {
    tenantId: quote.tenantId,
    organizationId: quote.organizationId,
    value: "draft",
  });
  return true;
}

type UpdateQuoteResult = { quote: SalesQuote; recurrence: QuoteRecurrenceSnapshot | null };

const updateQuoteCommand = {
  id: "sales.quotes.update",
  replayAuthorization: {
    features: ["sales.quotes.manage"],
  },
  authorizeReplay: createDocumentUpdateAuthorizeReplay("quote"),
  prepareSnapshotInsideTransaction: true,
  async prepare(input, ctx) {
    const parsed = documentUpdateSchema.parse(input ?? {});
    const em = ctx.transactionalEm ?? (ctx.container.resolve("em") as EntityManager);
    const snapshot = await loadQuoteSnapshot(em, parsed.id);
    if (snapshot) {
      ensureQuoteScope(
        ctx,
        snapshot.quote.organizationId,
        snapshot.quote.tenantId,
        await translateQuoteNotFound(),
      );
    }
    return snapshot ? { before: snapshot } : {};
  },
  async execute(
    rawInput: DocumentUpdateInput,
    ctx: CommandRuntimeContext,
    ignoreMissingTags = false,
    redoLogEntry?: CommandUndoLogEntry,
  ): Promise<UpdateQuoteResult> {
    const parsed = withExactAmounts(
      documentUpdateSchema.parse(rawInput ?? {}),
      rawInput,
      ["exchangeRate"] as const,
    );
    documentEditSchema.parse(rawInput ?? {});
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    let quote!: SalesQuote;
    let recurrence: QuoteRecurrenceSnapshot | null = null;
    let after: QuoteGraphSnapshot | undefined;
    let totalsEvent: TotalsCalculatedPayload | null = null;
    const shouldRecalculateTotals =
      parsed.shippingMethodId !== undefined ||
      parsed.shippingMethodSnapshot !== undefined ||
      parsed.shippingMethodCode !== undefined ||
      parsed.paymentMethodId !== undefined ||
      parsed.paymentMethodSnapshot !== undefined ||
      parsed.paymentMethodCode !== undefined ||
      parsed.currencyCode !== undefined;
    // Apply the scalar update, optional sent-token reset, and totals recalc
    // atomically. applyDocumentUpdate/replace*/setRecordCustomFields flush
    // mid-build, so without a transaction a later failure would leave a
    // half-updated quote committed (#2336).
    await withAtomicFlush(
      em,
      [
        async () => {
          quote = await lockQuoteForTotalsWrite(em, ctx, parsed.id, await translateQuoteNotFound());
          if (parsed.recurrence !== undefined) {
            await ensureRecurrenceWritePermission(ctx, "quote", {
              tenantId: quote.tenantId,
              organizationId: quote.organizationId,
            });
          }
          if (parsed.quoteNumber !== undefined && parsed.quoteNumber !== quote.quoteNumber) {
            await ensureDocumentNumberEditPermission(ctx, quote);
          }
          await ctx.beforeTransactionalWrite?.(em, rawInput);
          const shouldInvalidateSentToken = (quote.status ?? null) === "sent";
          await applyDocumentUpdate({
            kind: "quote",
            entity: quote,
            input: parsed,
            em,
            ctx,
            redoLogEntry,
            ignoreMissingTags,
            container: ctx.container,
          });
          // After applyDocumentUpdate, not before it: the reset must not happen
          // for an update that turns out to be invalid, or a rejected payload
          // still strips a sent quote of its acceptance link.
          await invalidateSentQuoteAcceptance(em, quote, shouldInvalidateSentToken);
        },
        async () => {
          const writtenRecurrence = await writeQuoteRecurrence(em, quote, parsed.recurrence);
          recurrence = writtenRecurrence === undefined
            ? await loadQuoteRecurrenceSnapshot(em, quote)
            : writtenRecurrence;
        },
        // Scalar mutations above are persisted by withAtomicFlush's per-phase
        // flush boundary before the recalc reads below run any query on the same
        // EntityManager. MikroORM v7 would otherwise silently discard pending
        // scalar changes on `quote` when the `em.find` line/adjustment lookups
        // reset the changeset (see SPEC-018).
        async () => {
          if (shouldRecalculateTotals) {
            const [existingLines, adjustments] = await Promise.all([
              em.find(
                SalesQuoteLine,
                { quote },
                { orderBy: { lineNumber: "asc" } },
              ),
              em.find(
                SalesQuoteAdjustment,
                { quote },
                { orderBy: { position: "asc" } },
              ),
            ]);
            const lineSnapshots = existingLines.map(mapQuoteLineEntityToSnapshot);
            const calcLines = lineSnapshots.map((line, index) =>
              createLineSnapshotFromInput(
                {
                  ...line,
                  organizationId: quote.organizationId,
                  tenantId: quote.tenantId,
                  quoteId: quote.id,
                  lineNumber: line.lineNumber ?? index + 1,
                  statusEntryId: (line as any).statusEntryId ?? null,
                  catalogSnapshot: (line as any).catalogSnapshot ?? null,
                  promotionSnapshot: (line as any).promotionSnapshot ?? null,
                },
                line.lineNumber ?? index + 1,
              ),
            );
            const adjustmentDrafts = adjustments.map(mapQuoteAdjustmentToDraft);
            const salesCalculationService =
              ctx.container.resolve<SalesCalculationService>(
                "salesCalculationService",
              );
            const calculationContext = buildCalculationContext({
              tenantId: quote.tenantId,
              organizationId: quote.organizationId,
              currencyCode: quote.currencyCode,
              shippingSnapshot: quote.shippingMethodSnapshot,
              paymentSnapshot: quote.paymentMethodSnapshot,
              shippingMethodId: quote.shippingMethodId ?? null,
              paymentMethodId: quote.paymentMethodId ?? null,
              shippingMethodCode: quote.shippingMethodCode ?? null,
              paymentMethodCode: quote.paymentMethodCode ?? null,
            });
            const calculation =
              await calculateDocumentTotalsInCurrency(salesCalculationService, {
                documentKind: "quote",
                lines: calcLines,
                adjustments: adjustmentDrafts,
                context: calculationContext,
              });
            const adjustmentInputs = adjustmentDrafts.map((adj, index) => ({
              organizationId: quote.organizationId,
              tenantId: quote.tenantId,
              quoteId: quote.id,
              scope: adj.scope ?? "order",
              kind: adj.kind ?? "custom",
              code: adj.code ?? undefined,
              label: adj.label ?? undefined,
              calculatorKey: adj.calculatorKey ?? undefined,
              promotionId: adj.promotionId ?? undefined,
              rate: adj.rate ?? undefined,
              amountNet: adj.amountNet ?? undefined,
              amountGross: adj.amountGross ?? undefined,
              currencyCode: adj.currencyCode ?? quote.currencyCode,
              metadata: adj.metadata ?? undefined,
              position: adj.position ?? index,
            }));
            await replaceQuoteAdjustments(
              em,
              quote,
              calculation,
              adjustmentInputs,
            );
            applyQuoteTotals(quote, calculation.totals, calculation.lines.length);
            totalsEvent = buildTotalsCalculatedPayload("quote", quote, calculation);
          }
          quote.updatedAt = new Date();
        },
        ...(ctx.beforeTransactionalWrite ? [async () => {
          after = await loadQuoteSnapshot(em.fork({ keepTransactionContext: true }), quote.id, recurrence ?? null) ?? undefined;
        }] : []),
      ],
      { transaction: true },
    );
    await emitCommittedTotalsCalculated(ctx, totalsEvent);
    // Same as sales.orders.update (#6217): refresh the query-index projection so
    // customFields written in applyDocumentUpdate are visible on the next list GET.
    const dataEngine = ctx.container.resolve("dataEngine") as DataEngine;
    await emitCrudSideEffects({
      dataEngine,
      action: "updated",
      entity: quote,
      identifiers: {
        id: quote.id,
        organizationId: quote.organizationId,
        tenantId: quote.tenantId,
      },
      indexer: { entityType: E.sales.sales_quote },
      actorUserId: ctx.auth?.sub ?? null,
    });
    const resourceKind =
      deriveResourceFromCommandId(updateQuoteCommand.id) ?? "sales.quote";
    await invalidateCrudCache(
      ctx.container,
      resourceKind,
      {
        id: quote.id,
        organizationId: quote.organizationId,
        tenantId: quote.tenantId,
      },
      ctx.auth?.tenantId ?? null,
      "updated",
    );
    const result: UpdateQuoteResult = { quote, recurrence };
    if (after) lockedQuoteGraphSnapshots.set(result, { before: null, after });
    return result;
  },
  captureAfter: async (_input, result, ctx) => captureLockedQuoteGraphAfter(ctx, result, result.quote.id, result.recurrence),
  buildLog: async ({ input, snapshots, result }) => {
    const parsed = documentUpdateSchema.parse(input ?? {});
    const before = snapshots.before as QuoteGraphSnapshot | undefined;
    const after = snapshots.after as QuoteGraphSnapshot | undefined;
    if (!after) return null;
    const { translate } = await resolveTranslations();
    const changes = before
      ? buildAuditChanges(
          before.quote as unknown as Record<string, unknown>,
          after.quote as unknown as Record<string, unknown>,
          buildDocumentUpdateChangeKeys("quote", parsed),
        )
      : {};
    if (parsed.tags !== undefined) {
      const tagChange = buildTagChange(before?.tags, after.tags);
      if (tagChange) changes.tags = tagChange;
    }
    if (before && parsed.recurrence !== undefined) {
      const recurrenceChange = buildRecurrenceAuditChange(before.recurrence, after.recurrence);
      if (recurrenceChange) changes.recurrence = recurrenceChange;
    }
    return {
      actionLabel: translate("sales.audit.quotes.update", "Update sales quote"),
      skipLog:
        !!before &&
        isDeepStrictEqual(documentGraphAuditValue(before), documentGraphAuditValue(after)),
      resourceKind: "sales.quote",
      resourceId: result.quote.id,
      tenantId: after.quote.tenantId,
      organizationId: after.quote.organizationId,
      snapshotBefore: before ?? null,
      snapshotAfter: after,
      redoInput: sanitizeDocumentCommandInput(input),
      changes: Object.keys(changes).length ? changes : null,
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<QuoteUndoPayload>(logEntry);
    const before = payload?.before;
    if (!before) return;
    await undoQuoteGraph(ctx, before, payload?.after);
  },
  redo({ input, ctx, logEntry }): Promise<UpdateQuoteResult> {
    return updateQuoteCommand.execute(input, ctx, true, logEntry);
  },
} satisfies CommandHandler<DocumentUpdateInput, UpdateQuoteResult>;

/**
 * Output contracts for the order commands, consumed by the workflows context
 * ledger through `commandRegistry.outputSchemaOf`.
 *
 * `sales.orders.update` genuinely returns the mutated `SalesOrder` entity, not
 * an id — so the schema describes the entity's own scalar columns. It is a
 * curated subset, not the whole entity: relation properties (`channel`,
 * `shippingMethod`, `lines`) are ORM references that do not survive the JSON
 * context column, and the jsonb snapshot blobs carry no pickable shape. Zod
 * objects do not claim exhaustiveness, so naming a subset stays honest while
 * keeping the variable picker readable.
 */
const orderEntityOutputSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  tenantId: z.string().uuid(),
  orderNumber: z.string(),
  channelId: z.string().uuid().nullable().optional(),
  customerEntityId: z.string().uuid().nullable().optional(),
  currencyCode: z.string(),
  status: z.string().nullable().optional(),
  statusEntryId: z.string().uuid().nullable().optional(),
  fulfillmentStatus: z.string().nullable().optional(),
  paymentStatus: z.string().nullable().optional(),
  subtotalNetAmount: z.string(),
  subtotalGrossAmount: z.string(),
  discountTotalAmount: z.string(),
  taxTotalAmount: z.string(),
  grandTotalNetAmount: z.string(),
  grandTotalGrossAmount: z.string(),
  paidTotalAmount: z.string(),
  outstandingAmount: z.string(),
  lineItemCount: z.number(),
  placedAt: z.date().nullable().optional(),
  dueAt: z.date().nullable().optional(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

const orderUpdateOutputSchema = z.object({ order: orderEntityOutputSchema });

const orderIdOutputSchema = z.object({ orderId: z.string().uuid(), duplicate: z.literal(true).optional() });

type UpdateOrderResult = {
  order: SalesOrder;
  recurrence: OrderRecurrenceSnapshot | null;
  recurrenceLocked: boolean;
};

function orderEventNotEnqueuedError(translate: TranslateWithFallbackFn): CrudHttpError {
  return new CrudHttpError(503, {
    error: translate(
      "sales.documents.errors.order_event_not_enqueued",
      "The order was cancelled, but its cancellation could not be queued for processing. Retry the cancellation.",
    ),
    code: "order_event_not_enqueued",
  });
}

/**
 * The transition fence of `sales.orders.update` (checkout spec §7.3), decided on the status read
 * under the order row lock and before any guard or write. A mismatch writes and emits nothing; a
 * cancel that finds the order already cancelled first enqueues `sales.order.cancelled` again.
 */
async function assertOrderStatusFence(
  em: EntityManager,
  order: SalesOrder,
  input: { expectedStatusEntryId: string; statusEntryId?: string | null },
): Promise<void> {
  const scope = { tenantId: order.tenantId, organizationId: order.organizationId };
  const lockedStatus = normalizeStatusValue(order.status);
  const expectedStatus = normalizeStatusValue(
    await resolveSalesStatusValue(em, input.expectedStatusEntryId, scope),
  );
  if (expectedStatus === lockedStatus) return;
  const requestedStatus = input.statusEntryId === undefined
    ? lockedStatus
    : normalizeStatusValue(await resolveSalesStatusValue(em, input.statusEntryId, scope));
  const { translate } = await resolveTranslations();
  if (isCancelledOrderStatus(requestedStatus) && isCancelledOrderStatus(lockedStatus)) {
    try {
      await emitOrderCancelledReplay(order, { previousStatus: expectedStatus });
    } catch {
      throw orderEventNotEnqueuedError(translate);
    }
  }
  throw new CrudHttpError(409, {
    error: translate(
      "sales.documents.errors.order_status_conflict",
      "The order status changed before this update. Reload the order and try again.",
    ),
    code: "order_status_conflict",
    currentStatus: lockedStatus,
    currentStatusEntryId: order.statusEntryId ?? null,
  });
}

const updateOrderCommand = {
  id: "sales.orders.update",
  replayAuthorization: {
    features: ["sales.orders.manage"],
  },
  authorizeReplay: createDocumentUpdateAuthorizeReplay("order"),
  outputSchema: orderUpdateOutputSchema,
  prepareSnapshotInsideTransaction: true,
  async prepare(input, ctx) {
    const parsed = documentUpdateSchema.parse(input ?? {});
    const em = ctx.transactionalEm ?? (ctx.container.resolve("em") as EntityManager);
    const snapshot = await loadOrderSnapshot(em, parsed.id);
    if (snapshot) {
      ensureOrderScope(
        ctx,
        snapshot.order.organizationId,
        snapshot.order.tenantId,
        await translateOrderNotFound(),
      );
    }
    return snapshot ? { before: snapshot } : {};
  },
  async execute(
    rawInput: DocumentUpdateInput,
    ctx: CommandRuntimeContext,
    ignoreMissingTags = false,
    redoLogEntry?: CommandUndoLogEntry,
  ): Promise<UpdateOrderResult> {
    const parsed = withExactAmounts(
      documentUpdateSchema.parse(rawInput ?? {}),
      rawInput,
      ["exchangeRate", ...EXTERNAL_HEADER_FIELDS] as const,
    );
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    let order!: SalesOrder;
    let recurrence: OrderRecurrenceSnapshot | null = null;
    let recurrenceLocked = false;
    let after: OrderGraphSnapshot | undefined;
    let previousStatus: string | null = null;
    let nextTotalsMode: SalesAmountsMode = "computed";
    let totalsModeChanged = false;
    let externalHeaderSupplied = false;
    let suppliedTotals: Partial<SalesDocumentAmounts> | null = null;
    let statusChangeNote: SalesNote | null = null;
    let totalsEvent: TotalsCalculatedPayload | null = null;
    let notifyCreated = false;
    const shouldRecalculateTotals =
      parsed.shippingMethodId !== undefined ||
      parsed.shippingMethodSnapshot !== undefined ||
      parsed.shippingMethodCode !== undefined ||
      parsed.paymentMethodId !== undefined ||
      parsed.paymentMethodSnapshot !== undefined ||
      parsed.paymentMethodCode !== undefined ||
      parsed.currencyCode !== undefined;
    // Apply the scalar update, totals recalc, and status-change note atomically.
    // applyDocumentUpdate/replace*/setRecordCustomFields flush mid-build, so
    // without a transaction a later failure would leave a half-updated order
    // committed (#2336).
    await withAtomicFlush(
      em,
      [
        async () => {
          order = await lockOrderForTotalsWrite(em, ctx, parsed.id, await translateOrderNotFound());
          if (parsed.expectedStatusEntryId !== undefined) {
            await assertOrderStatusFence(em, order, {
              expectedStatusEntryId: parsed.expectedStatusEntryId,
              statusEntryId: parsed.statusEntryId,
            });
          }
          if (parsed.recurrence !== undefined) {
            await ensureRecurrenceWritePermission(ctx, "order", {
              tenantId: order.tenantId,
              organizationId: order.organizationId,
            });
          }
          if (parsed.orderNumber !== undefined && parsed.orderNumber !== order.orderNumber) {
            await ensureDocumentNumberEditPermission(ctx, order);
          }
          await ctx.beforeTransactionalWrite?.(em, rawInput);
          const currentTotalsMode: SalesAmountsMode = order.totalsMode ?? "computed";
          nextTotalsMode = parsed.totalsMode ?? currentTotalsMode;
          totalsModeChanged = nextTotalsMode !== currentTotalsMode;
          externalHeaderSupplied =
            isExternalAmountsMode(nextTotalsMode) && hasAnySuppliedHeaderTotal(parsed);
          if (!totalsModeChanged && !externalHeaderSupplied) {
            documentEditSchema.parse(rawInput ?? {});
          }
          if (isExternalAmountsMode(nextTotalsMode) && (totalsModeChanged || externalHeaderSupplied)) {
            await requireOrderTotalsForExternalWrite(parsed);
          }
          suppliedTotals = isExternalAmountsMode(nextTotalsMode)
            ? externalHeaderSupplied
              ? buildExternalHeaderTotals(parsed)
              : readPersistedHeaderTotals(order)
            : null;
          const recurrenceChanges = await orderRecurrenceChanges(em, order, parsed.recurrence);
          if (
            totalsModeChanged ||
            externalHeaderSupplied ||
            recurrenceChanges ||
            RECURRING_LOCKED_ORDER_FIELDS.some((field) => parsed[field] !== undefined)
          ) {
            await assertOrderRecurrenceUnlocked(em, order);
          }
          previousStatus = normalizeStatusValue(order.status);
          const requestedStatus = parsed.statusEntryId === undefined
            ? previousStatus
            : normalizeStatusValue(
                await resolveSalesStatusValue(em, parsed.statusEntryId, {
                  tenantId: order.tenantId,
                  organizationId: order.organizationId,
                }),
              );
          if (requestedStatus !== previousStatus || recurrenceChanges) {
            await assertRecurringOrderStatusAllowed(em, order, requestedStatus, parsed.recurrence);
          }
          if (
            parsed.statusEntryId &&
            !isCancelledOrderStatus(previousStatus) &&
            isCancelledOrderStatus(requestedStatus)
          ) {
            await assertOrderCanBeCancelled(em, order);
          }
          await applyDocumentUpdate({
            kind: "order",
            entity: order,
            input: parsed,
            em,
            ctx,
            redoLogEntry,
            ignoreMissingTags,
            container: ctx.container,
          });
          ({ notifyCreated } = applyOrderStatusTransitionState(order, {
            previousStatus,
            nextStatus: order.status,
          }));
        },
        async () => {
          const writtenRecurrence = await writeOrderRecurrence(em, order, parsed.recurrence);
          recurrence = writtenRecurrence === undefined
            ? await loadOrderRecurrenceSnapshot(em, order)
            : writtenRecurrence;
        },
        // Scalar mutations above are persisted by withAtomicFlush's per-phase
        // flush boundary before the recalc reads and the status-change-note
        // lookup below run any query on the same EntityManager. MikroORM v7 would
        // otherwise silently discard pending scalar changes on `order` when the
        // `em.find` lines/adjustments or appendOrderStatusChangeNote queries
        // reset the changeset (see SPEC-018).
        async () => {
          if (shouldRecalculateTotals || totalsModeChanged || externalHeaderSupplied) {
            const [existingLines, adjustments] = await Promise.all([
              em.find(
                SalesOrderLine,
                { order },
                { orderBy: { lineNumber: "asc" } },
              ),
              em.find(
                SalesOrderAdjustment,
                { order },
                { orderBy: { position: "asc" } },
              ),
            ]);
            const lineSnapshots = existingLines.map(mapOrderLineEntityToSnapshot);
            // Leaving external: the stored tax and gross are the source's figures,
            // and the computed path honours both verbatim while it re-derives net,
            // so they must be re-derived too or net + tax ≠ gross (#7925).
            const leavingExternal =
              totalsModeChanged && !isExternalAmountsMode(nextTotalsMode);
            const calcLines = lineSnapshots.map((line, index) =>
              createLineSnapshotFromInput(
                {
                  ...line,
                  ...(leavingExternal
                    ? { taxAmount: null, taxAmountExact: null, totalGrossAmount: null, totalGrossAmountExact: null }
                    : {}),
                  amountsMode: nextTotalsMode,
                  organizationId: order.organizationId,
                  tenantId: order.tenantId,
                  orderId: order.id,
                  lineNumber: line.lineNumber ?? index + 1,
                  statusEntryId: (line as any).statusEntryId ?? null,
                  catalogSnapshot: (line as any).catalogSnapshot ?? null,
                  promotionSnapshot: (line as any).promotionSnapshot ?? null,
                },
                line.lineNumber ?? index + 1,
              ),
            );
            const adjustmentDrafts = adjustments.map(mapOrderAdjustmentToDraft);
            const salesCalculationService =
              ctx.container.resolve<SalesCalculationService>(
                "salesCalculationService",
              );
            const calculationContext = buildCalculationContext({
              tenantId: order.tenantId,
              organizationId: order.organizationId,
              currencyCode: order.currencyCode,
              shippingSnapshot: order.shippingMethodSnapshot,
              paymentSnapshot: order.paymentMethodSnapshot,
              shippingMethodId: order.shippingMethodId ?? null,
              paymentMethodId: order.paymentMethodId ?? null,
              shippingMethodCode: order.shippingMethodCode ?? null,
              paymentMethodCode: order.paymentMethodCode ?? null,
            });
            const calculation =
              await calculateDocumentTotalsInCurrency(salesCalculationService, {
                documentKind: "order",
                lines: calcLines,
                adjustments: adjustmentDrafts,
                context: calculationContext,
                existingTotals: resolveExistingPaymentTotals(order),
                totalsMode: nextTotalsMode,
                suppliedTotals,
              });
            const adjustmentInputs = adjustmentDrafts.map((adj, index) => ({
              organizationId: order.organizationId,
              tenantId: order.tenantId,
              orderId: order.id,
              scope: adj.scope ?? "order",
              kind: adj.kind ?? "custom",
              code: adj.code ?? undefined,
              label: adj.label ?? undefined,
              calculatorKey: adj.calculatorKey ?? undefined,
              promotionId: adj.promotionId ?? undefined,
              rate: adj.rate ?? undefined,
              amountNet: adj.amountNet ?? undefined,
              amountGross: adj.amountGross ?? undefined,
              currencyCode: adj.currencyCode ?? order.currencyCode,
              metadata: adj.metadata ?? undefined,
              position: adj.position ?? index,
            }));
            await replaceOrderAdjustments(
              em,
              order,
              calculation,
              adjustmentInputs,
            );
            if (totalsModeChanged) {
              applyOrderLineAmountsFromCalculation({
                em,
                lines: existingLines,
                calculation,
                amountsMode: nextTotalsMode,
              });
              order.totalsMode = nextTotalsMode;
            }
            applyOrderTotals(order, calculation.totals, calculation.lines.length);
            totalsEvent = buildTotalsCalculatedPayload("order", order, calculation);
          }
          statusChangeNote = await appendOrderStatusChangeNote({
            em,
            order,
            previousStatus,
            auth: ctx.auth ?? null,
          });
          order.updatedAt = new Date();
        },
        async () => {
          recurrenceLocked = recurrence !== null && await hasRecurringPeriods(em, order);
        },
        ...(ctx.beforeTransactionalWrite ? [async () => {
          after = await loadOrderSnapshot(em.fork({ keepTransactionContext: true }), order.id, recurrence ?? null) ?? undefined;
        }] : []),
      ],
      { transaction: true },
    );
    const fencedCancel =
      parsed.expectedStatusEntryId !== undefined &&
      !isCancelledOrderStatus(previousStatus) &&
      isCancelledOrderStatus(order.status);
    let cancellationNotEnqueued = false;
    if (fencedCancel) {
      try {
        await emitOrderLifecycleEventsForTransition({ order, previousStatus }, { requireCancelledEnqueue: true });
      } catch {
        cancellationNotEnqueued = true;
      }
    } else {
      await emitOrderLifecycleEventsForTransition({ order, previousStatus });
    }
    if (notifyCreated) await notifyStaffOfCreatedOrder(ctx, order);
    await emitCommittedTotalsCalculated(ctx, totalsEvent);
    // Refresh the query-index projection (including customValues). Create already
    // did this; update used to only invalidate the HTTP CRUD cache, so a PUT that
    // wrote EAV custom fields still returned the pre-update values on the next
    // GET `/api/sales/orders?id=` (list reads cf_* from the index, #6217).
    const dataEngine = ctx.container.resolve("dataEngine") as DataEngine;
    await emitCrudSideEffects({
      dataEngine,
      action: "updated",
      entity: order,
      identifiers: {
        id: order.id,
        organizationId: order.organizationId,
        tenantId: order.tenantId,
      },
      indexer: { entityType: E.sales.sales_order },
      actorUserId: ctx.auth?.sub ?? null,
    });
    if (statusChangeNote) {
      await emitCrudSideEffects({
        dataEngine,
        action: "created",
        entity: statusChangeNote,
        identifiers: {
          id: statusChangeNote.id,
          organizationId: statusChangeNote.organizationId,
          tenantId: statusChangeNote.tenantId,
        },
        indexer: { entityType: E.sales.sales_note },
      });
    }
    const resourceKind =
      deriveResourceFromCommandId(updateOrderCommand.id) ?? "sales.order";
    await invalidateCrudCache(
      ctx.container,
      resourceKind,
      {
        id: order.id,
        organizationId: order.organizationId,
        tenantId: order.tenantId,
      },
      ctx.auth?.tenantId ?? null,
      "updated",
    );
    if (cancellationNotEnqueued) {
      if (ctx.transactionLifetime === undefined) await flushCrudSideEffects(dataEngine, ctx.bulkImport);
      const { translate } = await resolveTranslations();
      throw orderEventNotEnqueuedError(translate);
    }
    const result: UpdateOrderResult = { order, recurrence, recurrenceLocked };
    if (after) lockedOrderGraphSnapshots.set(result, { before: null, after });
    return result;
  },
  captureAfter: async (_input, result, ctx) => captureLockedOrderGraphAfter(ctx, result, result.order.id, result.recurrence),
  buildLog: async ({ input, snapshots, result }) => {
    const parsed = documentUpdateSchema.parse(input ?? {});
    const before = snapshots.before as OrderGraphSnapshot | undefined;
    const after = snapshots.after as OrderGraphSnapshot | undefined;
    if (!after) return null;
    const { translate } = await resolveTranslations();
    const changes = before
      ? buildAuditChanges(
          before.order as unknown as Record<string, unknown>,
          after.order as unknown as Record<string, unknown>,
          buildDocumentUpdateChangeKeys("order", parsed),
        )
      : {};
    if (parsed.tags !== undefined) {
      const tagChange = buildTagChange(before?.tags, after.tags);
      if (tagChange) changes.tags = tagChange;
    }
    if (before && parsed.recurrence !== undefined) {
      const recurrenceChange = buildRecurrenceAuditChange(before.recurrence, after.recurrence);
      if (recurrenceChange) changes.recurrence = recurrenceChange;
    }
    return {
      actionLabel: translate("sales.audit.orders.update", "Update sales order"),
      skipLog:
        !!before &&
        isDeepStrictEqual(documentGraphAuditValue(before), documentGraphAuditValue(after)),
      resourceKind: "sales.order",
      resourceId: result.order.id,
      tenantId: after.order.tenantId,
      organizationId: after.order.organizationId,
      snapshotBefore: before ?? null,
      snapshotAfter: after,
      redoInput: sanitizeDocumentCommandInput(input),
      changes: Object.keys(changes).length ? changes : null,
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<OrderUndoPayload>(logEntry);
    const before = payload?.before;
    if (!before) return;
    await undoOrderGraph(ctx, before, payload?.after);
  },
  redo({ input, ctx, logEntry }): Promise<UpdateOrderResult> {
    return updateOrderCommand.execute(input, ctx, true, logEntry);
  },
} satisfies CommandHandler<DocumentUpdateInput, UpdateOrderResult>;

type CreateOrderResult = {
  orderId: string;
  warnings?: OrderPaymentLedgerWarning[];
  recurrence?: OrderRecurrenceSnapshot;
  duplicate?: true;
};

type OrderGraphRows = {
  lines: SalesOrderLine[];
  adjustments: SalesOrderAdjustment[];
  shipments: SalesShipment[];
  shipmentItems: SalesShipmentItem[];
  payments: SalesPayment[];
  paymentAllocations: SalesPaymentAllocation[];
  addresses: SalesDocumentAddress[];
  notes: SalesNote[];
  tags: SalesDocumentTagAssignment[];
};

async function loadOrderGraphRows(em: EntityManager, order: SalesOrder): Promise<OrderGraphRows> {
  const scope = { tenantId: order.tenantId, organizationId: order.organizationId };
  const shipments = await em.find(SalesShipment, { order: order.id });
  const shipmentIds = shipments.map((entry) => entry.id);
  const [shipmentItems, payments, paymentAllocations, addresses, notes, tags, adjustments, lines] = await Promise.all([
    shipmentIds.length
      ? em.find(SalesShipmentItem, { shipment: { $in: shipmentIds } })
      : Promise.resolve([]),
    em.find(SalesPayment, { order: order.id }),
    em.find(SalesPaymentAllocation, { order: order.id }),
    findWithDecryption(em, SalesDocumentAddress, { documentId: order.id, documentKind: "order" }, undefined, scope),
    findWithDecryption(em, SalesNote, { contextType: "order", contextId: order.id }, undefined, scope),
    em.find(SalesDocumentTagAssignment, { documentId: order.id, documentKind: "order" }),
    em.find(SalesOrderAdjustment, { order: order.id }),
    em.find(SalesOrderLine, { order: order.id }),
  ]);
  return { lines, adjustments, shipments, shipmentItems, payments, paymentAllocations, addresses, notes, tags };
}

/**
 * The order's child rows removed by `sales.orders.delete` and by the undo of the create or
 * quote conversion that made the order, in that order; the caller removes the order row.
 */
async function deleteOrderGraphRows(
  em: EntityManager,
  order: SalesOrder,
  rows: Pick<OrderGraphRows, "shipments">,
): Promise<void> {
  const shipmentIds = rows.shipments.map((entry) => entry.id);
  if (shipmentIds.length) {
    await em.nativeDelete(SalesShipmentItem, { shipment: { $in: shipmentIds } });
    await em.nativeDelete(SalesShipment, { id: { $in: shipmentIds } });
  }
  await retireOrderPaymentOperationKeys(em, {
    tenantId: order.tenantId,
    organizationId: order.organizationId,
    orderId: order.id,
  });
  await em.nativeDelete(SalesPaymentAllocation, { order: order.id });
  await em.nativeDelete(SalesPayment, { order: order.id });
  await em.nativeDelete(SalesDocumentAddress, { documentId: order.id, documentKind: "order" });
  await em.nativeDelete(SalesNote, { contextType: "order", contextId: order.id });
  await em.nativeDelete(SalesDocumentTagAssignment, { documentId: order.id, documentKind: "order" });
  await retireOrderRecurrence(em, order);
  await em.nativeDelete(SalesOrderAdjustment, { order: order.id });
  await em.nativeDelete(SalesOrderLine, { order: order.id });
  await markDocumentCreationKeysRemoved(em, {
    tenantId: order.tenantId,
    organizationId: order.organizationId,
    documentKind: "order",
    documentIds: [order.id],
  });
}

async function queueOrderGraphDeletionSideEffects(
  ctx: CommandRuntimeContext,
  order: SalesOrder,
  rows: OrderGraphRows,
): Promise<void> {
  const dataEngine = ctx.container.resolve<DataEngine>("dataEngine");
  await Promise.all([
    queueDeletionSideEffects(dataEngine, order, E.sales.sales_order),
    queueDeletionSideEffects(dataEngine, rows.lines, E.sales.sales_order_line),
    queueDeletionSideEffects(dataEngine, rows.adjustments, E.sales.sales_order_adjustment),
    queueDeletionSideEffects(dataEngine, rows.shipments, E.sales.sales_shipment),
    queueDeletionSideEffects(dataEngine, rows.shipmentItems, E.sales.sales_shipment_item),
    queueDeletionSideEffects(dataEngine, rows.payments, E.sales.sales_payment),
    queueDeletionSideEffects(dataEngine, rows.paymentAllocations, E.sales.sales_payment_allocation),
    queueDeletionSideEffects(dataEngine, rows.addresses, E.sales.sales_document_address),
    queueDeletionSideEffects(dataEngine, rows.notes, E.sales.sales_note),
    queueDeletionSideEffects(dataEngine, rows.tags, E.sales.sales_document_tag_assignment),
  ]);
}

const createOrderCommand = {
  id: "sales.orders.create",
  replayAuthorization: {
    features: ["sales.orders.manage"],
  },
  authorizeReplay: createDocumentCreateAuthorizeReplay("order"),
  outputSchema: orderIdOutputSchema,
  async execute(
    rawInput: OrderCreateInput,
    ctx: CommandRuntimeContext,
    ignoreMissingTags = false,
    redoLogEntry?: CommandUndoLogEntry,
  ): Promise<CreateOrderResult> {
    const deprecatedPaymentLedgerFields = resolveSuppliedOrderPaymentLedgerFields(rawInput)
    const initial = orderCreateSchema.parse(rawInput ?? {});
    if (initial.recurrence) {
      ensureOrderScope(ctx, initial.organizationId, initial.tenantId);
      await ensureRecurrenceWritePermission(ctx, "order", {
        organizationId: initial.organizationId,
        tenantId: initial.tenantId,
      });
    }
    const creationKey: DocumentCreationKeyLookup | null = initial.creationKey
      ? { tenantId: initial.tenantId, organizationId: initial.organizationId, creationKey: initial.creationKey }
      : null;
    const replayingCreate = Boolean(readDocumentCreateReplay(ctx, initial));
    if (creationKey && !replayingCreate) {
      ensureOrderScope(ctx, initial.organizationId, initial.tenantId);
      const recordedOrderId = await findRecordedDocumentCreation(ctx, creationKey, "order");
      if (recordedOrderId) return { orderId: recordedOrderId, duplicate: true };
    }
    if (deprecatedPaymentLedgerFields.length && !warnedDeprecatedOrderPaymentLedgerInput) {
      warnedDeprecatedOrderPaymentLedgerInput = true
      logger.warn("sales.orders.create ignored deprecated payment ledger input", {
        code: ORDER_PAYMENT_LEDGER_WARNING_CODE,
        fields: deprecatedPaymentLedgerFields,
      })
    }
    const orderNumber = await resolveDocumentCreateNumber(ctx, initial, "order", initial.orderNumber);
    const parsed = withExactAmounts(
      orderCreateSchema.parse({ ...initial, orderNumber }),
      rawInput,
      EXTERNAL_HEADER_FIELDS,
    );
    const ensuredOrderNumber = parsed.orderNumber ?? orderNumber;
    if (!ensuredOrderNumber) {
      throw new CrudHttpError(400, { error: "Order number is required." });
    }
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    // Soft-resolve the cache so the per-order status/fulfillment/payment dictionary lookups are
    // memoized across a bulk import; degrades to a straight EM read when no cache is registered.
    const dictionaryCache = ctx.container.resolve("cache", { allowUnregistered: true }) as
      | CacheStrategy
      | undefined;
    const [status, fulfillmentStatus, paymentStatus] = await Promise.all([
      resolveSalesStatusValue(em, parsed.statusEntryId ?? null, { tenantId: parsed.tenantId, organizationId: parsed.organizationId }, dictionaryCache),
      resolveSalesStatusValue(em, parsed.fulfillmentStatusEntryId ?? null, { tenantId: parsed.tenantId, organizationId: parsed.organizationId }, dictionaryCache),
      resolveSalesStatusValue(em, parsed.paymentStatusEntryId ?? null, { tenantId: parsed.tenantId, organizationId: parsed.organizationId }, dictionaryCache),
    ]);
    const {
      customerSnapshot: resolvedCustomerSnapshot,
      billingAddressSnapshot: resolvedBillingSnapshot,
      shippingAddressSnapshot: resolvedShippingSnapshot,
      shippingMethod,
      deliveryWindow,
      paymentMethod,
    } = await resolveDocumentReferences(ctx.container, em, parsed);
    await assertLineServicesExistInScope(
      em,
      { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
      (parsed.lines ?? []).map((line, index) => ({
        serviceId: line.serviceId,
        lineNumber: line.lineNumber ?? index + 1,
      })),
    );

    const replay = readDocumentCreateReplay(ctx, parsed);
    const orderId = replay?.id ?? randomUUID()
    if (parsed.recurrence) {
      await assertRecurringOrderStatusAllowed(
        em,
        { id: orderId, tenantId: parsed.tenantId, organizationId: parsed.organizationId },
        normalizeStatusValue(status),
        parsed.recurrence,
      );
    }
    const hasAddressEdit = hasPrimaryAddressCustomEdit(parsed);
    const order = em.create(SalesOrder, {
      id: orderId,
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      orderNumber: ensuredOrderNumber,
      externalReference: parsed.externalReference ?? null,
      customerReference: parsed.customerReference ?? null,
      statusEntryId: parsed.statusEntryId ?? null,
      status,
      fulfillmentStatusEntryId: parsed.fulfillmentStatusEntryId ?? null,
      fulfillmentStatus,
      paymentStatusEntryId: parsed.paymentStatusEntryId ?? null,
      paymentStatus,
      customerEntityId: parsed.customerEntityId ?? null,
      customerContactId: parsed.customerContactId ?? null,
      customerSnapshot: resolvedCustomerSnapshot
        ? cloneJson(resolvedCustomerSnapshot)
        : null,
      billingAddressId: parsed.billingAddressId ?? null,
      shippingAddressId: parsed.shippingAddressId ?? null,
      billingAddressSnapshot: resolvedBillingSnapshot
        ? cloneJson(resolvedBillingSnapshot)
        : null,
      shippingAddressSnapshot: resolvedShippingSnapshot
        ? cloneJson(resolvedShippingSnapshot)
        : null,
      currencyCode: parsed.currencyCode,
      exchangeRate:
        typeof parsed.exchangeRate === "number"
          ? exactFor(
              parsed.exchangeRate,
              rawInput && typeof rawInput === "object"
                ? (rawInput as Record<string, unknown>).exchangeRateExact
                : undefined,
              rawInput && typeof rawInput === "object"
                ? (rawInput as Record<string, unknown>).exchangeRate
                : undefined,
            )
          : null,
      taxStrategyKey: parsed.taxStrategyKey ?? null,
      discountStrategyKey: parsed.discountStrategyKey ?? null,
      taxInfo: parsed.taxInfo ? cloneJson(parsed.taxInfo) : null,
      shippingMethodId: parsed.shippingMethodId ?? null,
      shippingMethod: shippingMethod ?? null,
      shippingMethodCode:
        parsed.shippingMethodCode ?? shippingMethod?.code ?? null,
      deliveryWindowId: parsed.deliveryWindowId ?? null,
      deliveryWindow: deliveryWindow ?? null,
      deliveryWindowCode:
        parsed.deliveryWindowCode ?? deliveryWindow?.code ?? null,
      paymentMethodId: parsed.paymentMethodId ?? null,
      paymentMethod: paymentMethod ?? null,
      paymentMethodCode:
        parsed.paymentMethodCode ?? paymentMethod?.code ?? null,
      channelId: parsed.channelId ?? null,
      placedAt: parsed.placedAt ?? null,
      expectedDeliveryAt: parsed.expectedDeliveryAt ?? null,
      dueAt: parsed.dueAt ?? null,
      comments: parsed.comments ?? null,
      internalNotes: parsed.internalNotes ?? null,
      shippingMethodSnapshot: parsed.shippingMethodSnapshot
        ? sanitizeMethodSnapshot("shipping", parsed.shippingMethodSnapshot)
        : buildShippingMethodSnapshotFromEntity(shippingMethod),
      deliveryWindowSnapshot: parsed.deliveryWindowSnapshot
        ? cloneJson(parsed.deliveryWindowSnapshot)
        : deliveryWindow
          ? {
              id: deliveryWindow.id,
              code: deliveryWindow.code,
              name: deliveryWindow.name,
              description: deliveryWindow.description ?? null,
              leadTimeDays: deliveryWindow.leadTimeDays ?? null,
              cutoffTime: deliveryWindow.cutoffTime ?? null,
              timezone: deliveryWindow.timezone ?? null,
            }
          : null,
      paymentMethodSnapshot: parsed.paymentMethodSnapshot
        ? sanitizeMethodSnapshot("payment", parsed.paymentMethodSnapshot)
        : buildPaymentMethodSnapshotFromEntity(paymentMethod),
      metadata: parsed.metadata ? cloneJson(parsed.metadata) : null,
      customFieldSetId: parsed.customFieldSetId ?? null,
      subtotalNetAmount: "0",
      subtotalGrossAmount: "0",
      discountTotalAmount: "0",
      taxTotalAmount: "0",
      shippingNetAmount: "0",
      shippingGrossAmount: "0",
      surchargeTotalAmount: "0",
      grandTotalNetAmount: "0",
      grandTotalGrossAmount: "0",
      paidTotalAmount: "0",
      refundedTotalAmount: "0",
      outstandingAmount: "0",
      lineItemCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    if (parsed.suppressStaffNotification === true && normalizeStatusValue(status) !== "confirmed") {
      order.staffNotificationDeferred = true;
    }
    applyOrderStatusTransitionState(order, { previousStatus: null, nextStatus: status });
    const lineInputs = (parsed.lines ?? []).map((line, index) =>
      withExactAmounts(
        orderLineCreateSchema.parse({
          ...line,
          organizationId: parsed.organizationId,
          tenantId: parsed.tenantId,
          orderId: order.id,
          lineNumber: line.lineNumber ?? index + 1,
        }),
        rawListItem(rawInput, "lines", index),
        LINE_EXACT_AMOUNT_FIELDS,
      ),
    );
    const uomResolver = createUomResolver(ctx.container);
    const lineAmountDecimalPlaces = await resolveCurrencyAmountDecimalPlaces(ctx.container, {
      code: order.currencyCode,
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
    });
    const normalizedLineInputs = await Promise.all(
      lineInputs.map(async (line) => {
        const normalized = await normalizeLineUom({
          em,
          resolver: uomResolver,
          organizationId: parsed.organizationId,
          tenantId: parsed.tenantId,
          amountDecimalPlaces: lineAmountDecimalPlaces,
          line,
        });
        return {
          ...line,
          quantity: normalized.quantity,
          quantityUnit: normalized.quantityUnit,
          normalizedQuantity: normalized.normalizedQuantity,
          normalizedUnit: normalized.normalizedUnit,
          uomSnapshot: normalized.uomSnapshot,
        };
      }),
    );
    const adjustmentInputs = parsed.adjustments
      ? parsed.adjustments.map((adj, index) =>
          withExactAmounts(
            orderAdjustmentCreateSchema.parse({
              ...adj,
              organizationId: parsed.organizationId,
              tenantId: parsed.tenantId,
              orderId: order.id,
            }),
            rawListItem(rawInput, "adjustments", index),
            ADJUSTMENT_EXACT_AMOUNT_FIELDS,
          ),
        )
      : null;

    const totalsMode: SalesAmountsMode = parsed.totalsMode ?? "computed";
    await assertUniformAmountsMode(totalsMode, normalizedLineInputs);
    const modedLineInputs = normalizedLineInputs.map((line) => ({
      ...line,
      amountsMode: totalsMode,
    }));
    if (isExternalAmountsMode(totalsMode)) {
      await assertExternalHeaderComplete(parsed);
      for (const [index, line] of modedLineInputs.entries()) {
        await assertExternalLineComplete(line, line.lineNumber ?? index + 1);
      }
    }
    order.totalsMode = totalsMode;
    const suppliedTotals: Partial<SalesDocumentAmounts> | null = isExternalAmountsMode(totalsMode)
      ? buildExternalHeaderTotals(parsed)
      : null;
    const lineSnapshots: SalesLineSnapshot[] = modedLineInputs.map(
      (line, index) =>
        createLineSnapshotFromInput(line, line.lineNumber ?? index + 1),
    );
    for (const line of lineSnapshots) {
      await assertLineReferencesConsistent(line, line.lineNumber ?? 1);
    }
    const adjustmentDrafts: SalesAdjustmentDraft[] = adjustmentInputs
      ? adjustmentInputs.map((adj) => createAdjustmentDraftFromInput(adj))
      : [];

    const salesCalculationService =
      ctx.container.resolve<SalesCalculationService>("salesCalculationService");
    const calculationContext = buildCalculationContext({
      tenantId: order.tenantId,
      organizationId: order.organizationId,
      currencyCode: order.currencyCode,
      shippingSnapshot: order.shippingMethodSnapshot,
      paymentSnapshot: order.paymentMethodSnapshot,
      shippingMethodId: order.shippingMethodId ?? null,
      paymentMethodId: order.paymentMethodId ?? null,
      shippingMethodCode: order.shippingMethodCode ?? null,
      paymentMethodCode: order.paymentMethodCode ?? null,
    });
    const calculation = await calculateDocumentTotalsInCurrency(salesCalculationService, {
      documentKind: "order",
      lines: lineSnapshots,
      adjustments: adjustmentDrafts,
      context: calculationContext,
      existingTotals: resolveExistingPaymentTotals(order),
      totalsMode,
      suppliedTotals,
    });

    let eventBus: EventBus | null = null;
    try {
      eventBus = ctx.container.resolve("eventBus") as EventBus;
    } catch {
      eventBus = null;
    }
    let linesWithCustomFields: SalesOrderLine[] = [];
    // Persist the order header, lines, adjustments, totals and tags atomically.
    // replace*/setRecordCustomFields flush mid-build, so without a transaction a
    // later failure (e.g. tag sync) would leave a half-built order committed (#2336).
    let createdLines: SalesOrderLine[] = [];
    let recurrence: OrderRecurrenceSnapshot | null | undefined;
    let createdSnapshot: OrderGraphSnapshot | null = null;
    const recordedOrderId = await runKeyedDocumentCreate(ctx, creationKey, replayingCreate, "order", () => withAtomicFlush(
      em,
      [
        async () => {
          if (hasAddressEdit) {
            order.addressCustomValues = await resolvePrimaryAddressValues(em, ctx, {
              kind: "order", tenantId: parsed.tenantId, organizationId: parsed.organizationId,
              customerId: parsed.customerEntityId, current: order, input: parsed, redoLogEntry,
            });
          }
          em.persist(order);
          if (creationKey) await writeDocumentCreationKey(em, creationKey, { kind: "order", id: order.id }, replayingCreate);
          ({ createdLines, linesWithCustomFields } = await replaceOrderLines(
            em,
            order,
            calculation,
            modedLineInputs,
            ctx,
            replay,
          ));
          await replaceOrderAdjustments(
            em,
            order,
            calculation,
            adjustmentInputs,
          );
          applyOrderTotals(order, calculation.totals, calculation.lines.length);
          await emitTotalsCalculated(eventBus, {
            documentKind: "order",
            documentId: order.id,
            organizationId: order.organizationId,
            tenantId: order.tenantId,
            customerId: order.customerEntityId ?? null,
            totals: calculation.totals,
            lineCount: calculation.lines.length,
          });
          await syncSalesDocumentTags(em, {
            documentId: order.id,
            kind: "order",
            organizationId: order.organizationId,
            tenantId: order.tenantId,
            tagIds: parsed.tags,
            ignoreMissing: ignoreMissingTags,
          });
          await setDocumentCustomFieldsIfSupplied(em, {
            entityId: E.sales.sales_order,
            recordId: order.id,
            organizationId: order.organizationId,
            tenantId: order.tenantId,
            customFields: parsed.customFields,
          });
        },
        async () => {
          recurrence = await writeOrderRecurrence(em, order, parsed.recurrence);
        },
        ...(hasAddressEdit ? [async () => {
          createdSnapshot = await loadOrderSnapshot(em.fork({ keepTransactionContext: true }), order.id, recurrence ?? null);
        }] : []),
      ],
      { transaction: true },
    ));
    if (recordedOrderId) return { orderId: recordedOrderId, duplicate: true };

    if (!replayingCreate && !order.staffNotificationDeferred) await notifyStaffOfCreatedOrder(ctx, order);

    // Emit CRUD side effects to trigger workflow event listeners
    const dataEngine = ctx.container.resolve("dataEngine") as DataEngine;
    await queueCreatedLineIndexes(dataEngine, linesWithCustomFields, E.sales.sales_order_line);
    await emitCrudSideEffects({
      dataEngine,
      action: "created",
      entity: order,
      identifiers: {
        id: order.id,
        organizationId: order.organizationId,
        tenantId: order.tenantId,
      },
      ...(replayingCreate ? {} : { events: orderCrudEvents }),
      indexer: { entityType: E.sales.sales_order },
      actorUserId: ctx.auth?.sub ?? null,
    });

    // Invalidate cache
    const resourceKind =
      deriveResourceFromCommandId(createOrderCommand.id) ?? "sales.order";
    await invalidateCrudCache(
      ctx.container,
      resourceKind,
      {
        id: order.id,
        organizationId: order.organizationId,
        tenantId: order.tenantId,
      },
      ctx.auth?.tenantId ?? null,
      "created",
    );

    await emitOrderLifecycleEventsForTransition({
      order,
      previousStatus: null,
      restoredFromDeletion: replayingCreate,
    });

    const result: CreateOrderResult = {
      orderId: order.id,
      ...(recurrence ? { recurrence } : {}),
      ...(deprecatedPaymentLedgerFields.length
        ? {
            warnings: [
              {
                code: ORDER_PAYMENT_LEDGER_WARNING_CODE,
                fields: deprecatedPaymentLedgerFields,
              },
            ],
          }
        : {}),
    };
    documentCreateLineIds.set(result, createdLines.map((line) => line.id));
    if (createdSnapshot) lockedOrderGraphSnapshots.set(result, { before: null, after: createdSnapshot });
    return result;
  },
  captureAfter: async (_input, result, ctx) =>
    result.duplicate ? null : captureLockedOrderGraphAfter(ctx, result, result.orderId, result.recurrence ?? null),
  buildLog: async ({ input, result, snapshots }) => {
    if (result?.duplicate) return { skipLog: true };
    const after = snapshots.after as OrderGraphSnapshot | undefined;
    if (!after) return null;
    const { translate } = await resolveTranslations();
    return {
      actionLabel: translate("sales.audit.orders.create", "Create sales order"),
      resourceKind: "sales.order",
      resourceId: result.orderId,
      tenantId: after.order.tenantId,
      organizationId: after.order.organizationId,
      snapshotAfter: after,
      redoInput: sanitizeDocumentCommandInput(input),
      payload: {
        undo: {
          after,
          lineIds: documentCreateLineIds.get(result),
        } satisfies OrderCreateUndoPayload,
      },
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<OrderUndoPayload>(logEntry);
    const after = payload?.after;
    if (!after) return;
    ensureOrderScope(ctx, after.order.organizationId, after.order.tenantId);
    let removed: { order: SalesOrder; rows: OrderGraphRows } | undefined;
    await withVerifiedOrderGraph(
      ctx,
      after,
      {
        orderId: after.order.id,
        tenantId: after.order.tenantId,
        organizationId: after.order.organizationId,
      },
      async (tx, exists) => {
        if (!exists) return;
        const order = await findOneWithDecryption(
          tx,
          SalesOrder,
          { id: after.order.id },
          {},
          {
            tenantId: after.order.tenantId,
            organizationId: after.order.organizationId,
          },
        );
        if (!order) return;
        const rows = await loadOrderGraphRows(tx, order);
        await deleteOrderGraphRows(tx, order, rows);
        tx.remove(order);
        await tx.flush();
        removed = { order, rows };
      },
    );
    if (!removed) return;
    await emitOrderDeletedEvent(removed.order);
    await queueOrderGraphDeletionSideEffects(ctx, removed.order, removed.rows);
  },
  async redo({ input, ctx, logEntry }): Promise<CreateOrderResult> {
    const payload = extractUndoPayload<OrderCreateUndoPayload>(logEntry);
    const after = payload?.after;
    if (!after) return createOrderCommand.execute(input, ctx, true, logEntry);
    ensureOrderScope(ctx, after.order.organizationId, after.order.tenantId);
    const parsed = orderCreateSchema.parse(input);
    const replayInputs = withExactListAmounts(parsed.lines, input, "lines", LINE_EXACT_AMOUNT_FIELDS) ?? parsed.lines;
    const replayCtx: DocumentCreateReplayContext = {
      ...ctx,
      [documentCreateReplay]: buildDocumentCreateReplay(after.order, after.order.orderNumber, await normalizeLoggedOmnibusLines(ctx, after.order, after.lines), replayInputs ?? [], payload.lineIds),
    };
    return createOrderCommand.execute(input, replayCtx, true, logEntry);
  },
} satisfies CommandHandler<OrderCreateInput, CreateOrderResult>;

const deleteOrderCommand: CommandHandler<
  { body?: Record<string, unknown>; query?: Record<string, unknown> },
  { orderId: string }
> = {
  id: "sales.orders.delete",
  replayAuthorization: { features: ["sales.orders.manage"] },
  outputSchema: orderIdOutputSchema,
  prepareSnapshotInsideTransaction: true,
  async prepare(input, ctx) {
    const id = requireId(input, "Order id is required");
    const em = ctx.transactionalEm?.fork({ keepTransactionContext: true }) ?? (ctx.container.resolve("em") as EntityManager);
    const snapshot = await loadOrderSnapshot(em, id);
    if (snapshot) {
      ensureOrderScope(
        ctx,
        snapshot.order.organizationId,
        snapshot.order.tenantId,
        await translateOrderNotFound(),
      );
    }
    return snapshot ? { before: snapshot } : {};
  },
  async execute(input, ctx) {
    const id = requireId(input, "Order id is required");
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    const order = await findOneWithDecryption(em, SalesOrder, { id });
    if (!order)
      throw notFound(await translateOrderNotFound());
    ensureOrderScope(ctx, order.organizationId, order.tenantId, await translateOrderNotFound());
    const graphRows = await loadOrderGraphRows(em, order);
    // Delete the order and its cascade atomically so a mid-cascade failure
    // cannot leave a partially-deleted order committed (#2336).
    await withAtomicFlush(
      em,
      [
        async () => {
          const lockedOrder = await findOneWithDecryption(
            em,
            SalesOrder,
            { id, tenantId: order.tenantId, organizationId: order.organizationId },
            { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
            { tenantId: order.tenantId, organizationId: order.organizationId },
          );
          if (!lockedOrder) {
            const { translate } = await resolveTranslations();
            throw notFound(translate("sales.documents.detail.notFound", "Document not found."));
          }
          await enforceSalesDocumentOptimisticLock(ctx, lockedOrder, SALES_RESOURCE_KIND_ORDER);
          await assertRecurringOrderDeletable(em, lockedOrder);
          await ctx.beforeTransactionalWrite?.(em, input);
          await deleteOrderGraphRows(em, lockedOrder, graphRows);
          em.remove(lockedOrder);
        },
      ],
      { transaction: true },
    );
    await emitOrderDeletedEvent(order);
    await queueOrderGraphDeletionSideEffects(ctx, order, graphRows);
    return { orderId: id };
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as OrderGraphSnapshot | undefined;
    if (!before) return null;
    const { translate } = await resolveTranslations();
    return {
      actionLabel: translate("sales.audit.orders.delete", "Delete sales order"),
      resourceKind: "sales.order",
      resourceId: before.order.id,
      tenantId: before.order.tenantId,
      organizationId: before.order.organizationId,
      snapshotBefore: before,
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<OrderUndoPayload>(logEntry);
    const before = payload?.before;
    if (!before) return;
    await undoOrderGraph(ctx, before, payload?.after);
  },
};

const quoteConvertToOrderSchema = z.object({
  quoteId: z.string().uuid(),
  orderId: z.string().uuid().optional(),
  orderNumber: z.string().trim().max(191).optional(),
});

async function queueConvertedOrderSideEffects(
  ctx: CommandRuntimeContext,
  action: "created" | "deleted",
  order: SalesOrder,
  emitCreated = false,
): Promise<DataEngine> {
  const dataEngine = ctx.container.resolve<DataEngine>("dataEngine");
  await emitCrudSideEffects({
    dataEngine,
    action,
    entity: order,
    identifiers: {
      id: order.id,
      organizationId: order.organizationId,
      tenantId: order.tenantId,
    },
    indexer: { entityType: E.sales.sales_order },
    ...(emitCreated ? { events: orderCrudEvents, actorUserId: ctx.auth?.sub ?? null } : {}),
  });
  return dataEngine;
}

type ConvertQuoteToOrderInput = { body?: Record<string, unknown>; query?: Record<string, unknown> };

const convertQuoteToOrderCommand = {
  id: "sales.quotes.convert_to_order",
  replayAuthorization: {
    features: ["sales.quotes.manage", "sales.orders.manage"],
  },
  authorizeReplay: createDocumentCreateAuthorizeReplay("convert_to_order"),
  prepareSnapshotInsideTransaction: true,
  async prepare(input, ctx) {
    const parsed = quoteConvertToOrderSchema.safeParse(input ?? {});
    const quoteId = parsed.success
      ? parsed.data.quoteId
      : typeof (input as any)?.quoteId === "string"
        ? (input as any).quoteId
        : null;
    if (!quoteId) return {};
    const em = ctx.transactionalEm ?? (ctx.container.resolve("em") as EntityManager);
    const snapshot = await loadQuoteSnapshot(em, quoteId);
    if (snapshot) {
      const { translate } = await resolveTranslations();
      ensureQuoteScope(
        ctx,
        snapshot.quote.organizationId,
        snapshot.quote.tenantId,
        translate(
          "sales.documents.detail.error",
          "Document not found or inaccessible.",
        ),
      );
    }
    return snapshot ? { before: snapshot } : {};
  },
  async execute(
    rawInput: ConvertQuoteToOrderInput,
    ctx: CommandRuntimeContext,
    replayingConversion = false,
  ): Promise<{ orderId: string }> {
    const payload = quoteConvertToOrderSchema.parse(rawInput ?? {});
    // When the caller supplies an existing transactional EntityManager, reuse it
    // (and its row locks) so the quote status flip and the order materialization
    // commit or roll back as one atomic unit — no out-of-band compensating write.
    const callerEm = ctx.transactionalEm;
    const rootEm =
      callerEm ?? (ctx.container.resolve("em") as EntityManager).fork();
    const transactionalEm = rootEm as EntityManager & {
      transactional?: <TResult>(
        callback: (trx: EntityManager) => Promise<TResult>,
      ) => Promise<TResult>;
    };
    const runConversion = async (em: EntityManager) => {
      const quote = await findOneWithDecryption(
        em,
        SalesQuote,
        {
          id: payload.quoteId,
          deletedAt: null,
        },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      );
      const { translate } = await resolveTranslations();
      if (!quote)
        throw notFound(translate(
            "sales.documents.detail.error",
            "Document not found or inaccessible.",
          ));
      ensureQuoteScope(
        ctx,
        quote.organizationId,
        quote.tenantId,
        translate(
          "sales.documents.detail.error",
          "Document not found or inaccessible.",
        ),
      );
      if (payload.orderNumber) {
        await ensureDocumentNumberEditPermission(ctx, quote);
      }
      await enforceSalesDocumentOptimisticLock(ctx, quote, SALES_RESOURCE_KIND_QUOTE);
      await ctx.beforeTransactionalWrite?.(em, rawInput);
      const snapshot = await loadQuoteSnapshot(em, payload.quoteId);
      if (!snapshot)
        throw notFound(translate(
            "sales.documents.detail.error",
            "Document not found or inaccessible.",
          ));
      await assertRecurringQuoteConvertible(snapshot.recurrence, snapshot.lines.length);
      const orderId = payload.orderId ?? quote.id;
      const existingOrder = await findOneWithDecryption(em, SalesOrder, {
        id: orderId,
        deletedAt: null,
      }, undefined, { tenantId: quote.tenantId, organizationId: quote.organizationId });
      if (existingOrder) {
        throw new CrudHttpError(409, {
          error: translate(
            "sales.documents.detail.convertExists",
            "Order already exists for this quote.",
          ),
        });
      }
      if (isCancelledOrderStatus(quote.status)) {
        logger.warn(
          "[deprecated] sales.quotes.convert_to_order is converting a canceled quote; this will be refused with 409 in the next minor release",
          {
            quoteId: quote.id,
            tenantId: quote.tenantId,
            organizationId: quote.organizationId,
          },
        );
      }
      const orderScope = {
        id: orderId,
        tenantId: quote.tenantId,
        organizationId: quote.organizationId,
      };
      if (snapshot.recurrence) {
        await assertRecurringOrderStatusAllowed(
          em,
          orderScope,
          normalizeStatusValue(snapshot.quote.status),
          snapshot.recurrence,
        );
      }
      const existingRecurrence = snapshot.recurrence
        ? await findOrderRecurrenceRow(em, orderScope)
        : null;

      const generator = ctx.container.resolve(
        "salesDocumentNumberGenerator",
      ) as SalesDocumentNumberGenerator;
      const generatedNumber = (
        await generator.generate({
          kind: "order",
          organizationId: snapshot.quote.organizationId,
          tenantId: snapshot.quote.tenantId,
        })
      ).number;
      const orderNumber = payload.orderNumber || generatedNumber;

      const [quoteCustomFields, quoteLineCustomFields] = await Promise.all([
        loadCustomFieldValues({
          em,
          entityId: E.sales.sales_quote,
          recordIds: [snapshot.quote.id],
          tenantIdByRecord: { [snapshot.quote.id]: snapshot.quote.tenantId },
          organizationIdByRecord: {
            [snapshot.quote.id]: snapshot.quote.organizationId,
          },
        }),
        snapshot.lines.length
          ? loadCustomFieldValues({
              em,
              entityId: E.sales.sales_quote_line,
              recordIds: snapshot.lines.map((line) => line.id),
              tenantIdByRecord: Object.fromEntries(
                snapshot.lines.map((line) => [line.id, snapshot.quote.tenantId]),
              ),
              organizationIdByRecord: Object.fromEntries(
                snapshot.lines.map((line) => [
                  line.id,
                  snapshot.quote.organizationId,
                ]),
              ),
            })
          : Promise.resolve({}),
      ]);

      const addressCustomValues = snapshot.quote.addressCustomValues
        ? await sealPrimaryAddressValues(em, ctx, "order", snapshot.quote, cloneJson(snapshot.quote.addressCustomValues))
        : undefined;
      const order = em.create(SalesOrder, {
        ...(addressCustomValues === undefined ? {} : { addressCustomValues }),
        id: orderId,
        organizationId: snapshot.quote.organizationId,
        tenantId: snapshot.quote.tenantId,
        orderNumber,
        statusEntryId: snapshot.quote.statusEntryId ?? null,
        status: snapshot.quote.status ?? null,
        fulfillmentStatusEntryId: null,
        fulfillmentStatus: null,
        paymentStatusEntryId: null,
        paymentStatus: null,
        customerEntityId: snapshot.quote.customerEntityId ?? null,
        customerContactId: snapshot.quote.customerContactId ?? null,
        customerSnapshot: snapshot.quote.customerSnapshot
          ? cloneJson(snapshot.quote.customerSnapshot)
          : null,
        billingAddressId: snapshot.quote.billingAddressId ?? null,
        shippingAddressId: snapshot.quote.shippingAddressId ?? null,
        billingAddressSnapshot: snapshot.quote.billingAddressSnapshot
          ? cloneJson(snapshot.quote.billingAddressSnapshot)
          : null,
        shippingAddressSnapshot: snapshot.quote.shippingAddressSnapshot
          ? cloneJson(snapshot.quote.shippingAddressSnapshot)
          : null,
        currencyCode: snapshot.quote.currencyCode,
        exchangeRate: null,
        taxStrategyKey: null,
        discountStrategyKey: null,
        taxInfo: snapshot.quote.taxInfo
          ? cloneJson(snapshot.quote.taxInfo)
          : null,
        shippingMethodId: snapshot.quote.shippingMethodId ?? null,
        shippingMethodCode: snapshot.quote.shippingMethodCode ?? null,
        deliveryWindowId: snapshot.quote.deliveryWindowId ?? null,
        deliveryWindowCode: snapshot.quote.deliveryWindowCode ?? null,
        paymentMethodId: snapshot.quote.paymentMethodId ?? null,
        paymentMethodCode: snapshot.quote.paymentMethodCode ?? null,
        channelId: snapshot.quote.channelId ?? null,
        placedAt: snapshot.quote.validFrom
          ? new Date(snapshot.quote.validFrom)
          : quote.createdAt,
        expectedDeliveryAt: snapshot.quote.validUntil
          ? new Date(snapshot.quote.validUntil)
          : null,
        dueAt: null,
        comments: snapshot.quote.comments ?? null,
        internalNotes: null,
        shippingMethodSnapshot: snapshot.quote.shippingMethodSnapshot
          ? sanitizeMethodSnapshot("shipping", snapshot.quote.shippingMethodSnapshot)
          : null,
        deliveryWindowSnapshot: snapshot.quote.deliveryWindowSnapshot
          ? cloneJson(snapshot.quote.deliveryWindowSnapshot)
          : null,
        paymentMethodSnapshot: snapshot.quote.paymentMethodSnapshot
          ? sanitizeMethodSnapshot("payment", snapshot.quote.paymentMethodSnapshot)
          : null,
        metadata: snapshot.quote.metadata
          ? cloneJson(snapshot.quote.metadata)
          : null,
        customFieldSetId: snapshot.quote.customFieldSetId ?? null,
        subtotalNetAmount: snapshot.quote.subtotalNetAmount,
        subtotalGrossAmount: snapshot.quote.subtotalGrossAmount,
        discountTotalAmount: snapshot.quote.discountTotalAmount,
        taxTotalAmount: snapshot.quote.taxTotalAmount,
        ...resolveConvertedOrderFeeTotals({
          totalsSnapshot: snapshot.quote.totalsSnapshot,
          currencyCode: snapshot.quote.currencyCode,
          adjustments: snapshot.adjustments,
        }),
        grandTotalNetAmount: snapshot.quote.grandTotalNetAmount,
        grandTotalGrossAmount: snapshot.quote.grandTotalGrossAmount,
        paidTotalAmount: "0",
        refundedTotalAmount: "0",
        outstandingAmount: snapshot.quote.grandTotalGrossAmount,
        totalsSnapshot: snapshot.quote.totalsSnapshot
          ? cloneJson(snapshot.quote.totalsSnapshot)
          : null,
        lineItemCount: snapshot.quote.lineItemCount,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      applyOrderStatusTransitionState(order, { previousStatus: null, nextStatus: order.status });
      em.persist(order);

      const orderLineMap = new Map<string, SalesOrderLine>();
      snapshot.lines.forEach((line, index) => {
        const orderLine = em.create(SalesOrderLine, {
          id: line.id,
          order,
          organizationId: snapshot.quote.organizationId,
          tenantId: snapshot.quote.tenantId,
          lineNumber: line.lineNumber ?? index + 1,
          kind: line.kind as SalesLineKind,
          statusEntryId: (line as any).statusEntryId ?? null,
          status: (line as any).status ?? null,
          productId: line.productId ?? null,
          productVariantId: line.productVariantId ?? null,
          serviceId: line.serviceId ?? null,
          catalogSnapshot: line.catalogSnapshot
            ? cloneJson(line.catalogSnapshot)
            : null,
          name: line.name ?? null,
          description: line.description ?? null,
          comment: line.comment ?? null,
          quantity: line.quantity,
          quantityUnit: line.quantityUnit ?? null,
          normalizedQuantity: line.normalizedQuantity ?? line.quantity,
          normalizedUnit: line.normalizedUnit ?? line.quantityUnit ?? null,
          uomSnapshot: line.uomSnapshot ? cloneJson(line.uomSnapshot) : null,
          reservedQuantity: "0",
          fulfilledQuantity: "0",
          invoicedQuantity: "0",
          returnedQuantity: "0",
          currencyCode: line.currencyCode,
          unitPriceNet: line.unitPriceNet,
          unitPriceGross: line.unitPriceGross,
          discountAmount: line.discountAmount,
          discountPercent: line.discountPercent,
          taxRate: line.taxRate,
          taxAmount: line.taxAmount,
          totalNetAmount: deriveExactLineNetFromGross(line.totalNetAmount, line.totalGrossAmount, line.taxRate),
          totalGrossAmount: line.totalGrossAmount,
          configuration: line.configuration
            ? cloneJson(line.configuration)
            : null,
          promotionCode: line.promotionCode ?? null,
          promotionSnapshot: line.promotionSnapshot
            ? cloneJson(line.promotionSnapshot)
            : null,
          metadata: line.metadata ? cloneJson(line.metadata) : null,
          customFieldSetId: line.customFieldSetId ?? null,
          omnibusReferenceNet: line.omnibusReferenceNet ? moneyToColumns(restoreMoney(line.omnibusReferenceNet)) : null,
          omnibusReferenceGross: line.omnibusReferenceGross ? moneyToColumns(restoreMoney(line.omnibusReferenceGross)) : null,
          omnibusPromotionAnchorAt: line.omnibusPromotionAnchorAt
            ? new Date(line.omnibusPromotionAnchorAt)
            : null,
          omnibusApplicabilityReason: line.omnibusApplicabilityReason ?? null,
          isPersonalized: line.isPersonalized ?? null,
          personalizationReason: line.personalizationReason ?? null,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
        em.persist(orderLine);
        orderLineMap.set(orderLine.id, orderLine);
      });

      snapshot.adjustments.forEach((adj, index) => {
        const orderLineId = adj.quoteLineId ?? null;
        const orderLine = orderLineId
          ? (orderLineMap.get(orderLineId) ?? null)
          : null;
        const entity = em.create(SalesOrderAdjustment, {
          id: adj.id,
          order,
          orderLine: orderLine ?? null,
          organizationId: snapshot.quote.organizationId,
          tenantId: snapshot.quote.tenantId,
          scope: adj.scope,
          kind: adj.kind as SalesAdjustmentKind,
          code: adj.code ?? null,
          label: adj.label ?? null,
          calculatorKey: adj.calculatorKey ?? null,
          promotionId: adj.promotionId ?? null,
          rate: adj.rate,
          amountNet: adj.amountNet,
          amountGross: adj.amountGross,
          currencyCode: adj.currencyCode ?? null,
          metadata: adj.metadata
            ? sanitizeProviderAdjustmentMetadata(adj.calculatorKey ?? null, cloneJson(adj.metadata))
            : null,
          position: adj.position ?? index,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
        em.persist(entity);
      });

      const [addresses, notes, tags] = await Promise.all([
        findWithDecryption(
          em,
          SalesDocumentAddress,
          {
            documentId: snapshot.quote.id,
            documentKind: "quote",
            tenantId: snapshot.quote.tenantId,
            organizationId: snapshot.quote.organizationId,
          },
          {},
          {
            tenantId: snapshot.quote.tenantId,
            organizationId: snapshot.quote.organizationId,
          },
        ),
        findWithDecryption(
          em,
          SalesNote,
          {
            contextType: "quote",
            contextId: snapshot.quote.id,
          },
          {},
          {
            tenantId: snapshot.quote.tenantId,
            organizationId: snapshot.quote.organizationId,
          },
        ),
        em.find(SalesDocumentTagAssignment, {
          documentId: snapshot.quote.id,
          documentKind: "quote",
        }),
      ]);
      addresses.forEach((entry) => {
        entry.documentKind = "order";
        entry.documentId = order.id;
        entry.order = order;
        entry.quote = null;
        entry.updatedAt = new Date();
      });
      notes.forEach((note) => {
        note.contextType = "order";
        note.contextId = order.id;
        note.order = order;
        note.quote = null;
        note.updatedAt = new Date();
      });
      tags.forEach((assignment) => {
        assignment.documentKind = "order";
        assignment.documentId = order.id;
        assignment.order = order;
        assignment.quote = null;
        assignment.updatedAt = new Date();
      });

      const documentCustomValues = quoteCustomFields[snapshot.quote.id];
      if (documentCustomValues && Object.keys(documentCustomValues).length) {
        await setRecordCustomFields(em, {
          entityId: E.sales.sales_order,
          recordId: order.id,
          organizationId: snapshot.quote.organizationId,
          tenantId: snapshot.quote.tenantId,
          values: documentCustomValues,
        });
      }
      const lineCustomEntries = quoteLineCustomFields as Record<
        string,
        Record<string, unknown>
      >;
      if (lineCustomEntries && Object.keys(lineCustomEntries).length) {
        for (const [lineId, values] of Object.entries(lineCustomEntries)) {
          if (!values || !Object.keys(values).length) continue;
          if (!orderLineMap.has(lineId)) continue;
          await setRecordCustomFields(em, {
            entityId: E.sales.sales_order_line,
            recordId: lineId,
            organizationId: snapshot.quote.organizationId,
            tenantId: snapshot.quote.tenantId,
            values,
          });
        }
      }

      if (snapshot.recurrence) {
        persistOrderRecurrence(em, order, snapshot.recurrence, existingRecurrence);
        await em.nativeDelete(SalesQuoteRecurrence, {
          quote: quote.id,
          tenantId: quote.tenantId,
          organizationId: quote.organizationId,
        });
      }
      await em.nativeDelete(SalesQuoteAdjustment, { quote: snapshot.quote.id });
      await em.nativeDelete(SalesQuoteLine, { quote: snapshot.quote.id });
      await markDocumentCreationKeysRemoved(em, {
        tenantId: quote.tenantId,
        organizationId: quote.organizationId,
        documentKind: "quote",
        documentIds: [quote.id],
      });
      em.remove(quote);
      await em.flush();

      const result = { orderId: order.id };
      if (ctx.beforeTransactionalWrite) {
        const after = await loadOrderSnapshot(em.fork({ keepTransactionContext: true }), order.id);
        lockedOrderGraphSnapshots.set(result, { before: null, after });
      }
      return { result, order };
    };
    if (callerEm) {
      const { result, order } = await runConversion(callerEm);
      await deferAfterTransactionCommit(callerEm, async () => {
        const dataEngine = await queueConvertedOrderSideEffects(ctx, "created", order, !replayingConversion);
        await flushCrudSideEffects(dataEngine, ctx.bulkImport);
      });
      if (!replayingConversion) {
        await deferAfterTransactionCommit(callerEm, async () => {
          const notificationScope = ctx.container.createScope();
          try {
            notificationScope.register({
              em: asValue(callerEm.fork({ disableContextResolution: true, useContext: false })),
            });
            await notifyStaffOfCreatedOrder({ ...ctx, container: notificationScope, transactionalEm: undefined }, order);
          } finally {
            await notificationScope.dispose();
          }
        });
      }
      await deferAfterTransactionCommit(callerEm, () => emitOrderLifecycleEventsForTransition({ order, previousStatus: null }));
      return result;
    }
    const { result, order } = typeof transactionalEm.transactional === "function"
      ? await transactionalEm.transactional(runConversion)
      : await runConversion(rootEm);
    if (!replayingConversion) await notifyStaffOfCreatedOrder(ctx, order);
    await queueConvertedOrderSideEffects(ctx, "created", order, !replayingConversion);
    await emitOrderLifecycleEventsForTransition({ order, previousStatus: null });
    return result;
  },
  redo({ input, ctx }) {
    return convertQuoteToOrderCommand.execute(input, ctx, true);
  },
  captureAfter: async (_input, result, ctx) => {
    const locked = lockedOrderGraphSnapshots.get(result);
    if (locked) return locked.after;
    // Prefer the caller's transactional EM so the just-created (still
    // uncommitted) order is visible when building the audit "after" snapshot.
    const em =
      ctx.transactionalEm ??
      (ctx.container.resolve("em") as EntityManager).fork();
    return loadOrderSnapshot(em, result.orderId);
  },
  buildLog: async ({ snapshots, result }) => {
    const before = snapshots.before as QuoteGraphSnapshot | undefined;
    const after = snapshots.after as OrderGraphSnapshot | undefined;
    if (!before) return null;
    const { translate } = await resolveTranslations();
    return {
      actionLabel: translate(
        "sales.audit.quotes.convert",
        "Convert quote to order",
      ),
      resourceKind: "sales.order",
      resourceId: result.orderId,
      tenantId: before.quote.tenantId,
      organizationId: before.quote.organizationId,
      snapshotBefore: before,
      snapshotAfter: after ?? null,
      payload: {
        undo: {
          quote: before,
          order: after ?? null,
        } satisfies QuoteConvertUndoPayload,
      },
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<QuoteConvertUndoPayload>(logEntry);
    const quoteSnapshot = payload?.quote;
    const orderSnapshot = payload?.order;
    if (!quoteSnapshot) return;
    ensureQuoteScope(
      ctx,
      quoteSnapshot.quote.organizationId,
      quoteSnapshot.quote.tenantId,
    );
    let removedOrder: SalesOrder | undefined;
    const revertConversion = async (em: EntityManager, orderExists: boolean) => {
      if (orderSnapshot) {
        const orderId = orderSnapshot.order.id;
        const orderLineIds = orderSnapshot.lines.map((line) => line.id);
        const existingOrder = orderExists
          ? await findOneWithDecryption(em, SalesOrder, { id: orderId }, undefined, { tenantId: quoteSnapshot.quote.tenantId, organizationId: quoteSnapshot.quote.organizationId })
          : null;
        if (existingOrder) {
          await deleteOrderGraphRows(em, existingOrder, { shipments: await em.find(SalesShipment, { order: orderId }) });
          em.remove(existingOrder);
          removedOrder = existingOrder;
        }
        await em.nativeDelete(CustomFieldValue, {
          entityId: E.sales.sales_order,
          recordId: orderId,
        });
        if (orderLineIds.length) {
          await em.nativeDelete(CustomFieldValue, {
            entityId: E.sales.sales_order_line,
            recordId: { $in: orderLineIds } as any,
          });
        }
      }
      const noteIds = quoteSnapshot.notes.map((note) => note.id);
      if (noteIds.length) {
        await em.nativeDelete(SalesNote, { id: { $in: noteIds } });
      }
      await restoreQuoteGraph(em, { ...quoteSnapshot, lines: await normalizeLoggedOmnibusLines(ctx, quoteSnapshot.quote, quoteSnapshot.lines) }, ctx);
      await em.flush();
      await restoreDocumentCreationKey(em, {
        tenantId: quoteSnapshot.quote.tenantId,
        organizationId: quoteSnapshot.quote.organizationId,
        documentKind: "quote",
        documentId: quoteSnapshot.quote.id,
      });
    };
    if (orderSnapshot) {
      await withVerifiedOrderGraph(
        ctx,
        orderSnapshot,
        {
          orderId: orderSnapshot.order.id,
          tenantId: orderSnapshot.order.tenantId,
          organizationId: orderSnapshot.order.organizationId,
        },
        revertConversion,
      );
      if (removedOrder) {
        await emitOrderDeletedEvent(removedOrder);
        await queueConvertedOrderSideEffects(ctx, "deleted", removedOrder);
      }
      return;
    }
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    await em.transactional((tx) => revertConversion(tx, false));
  },
} satisfies CommandHandler<ConvertQuoteToOrderInput, { orderId: string }>;

// Nested rather than spread flat: a line payload already has a `totalNetAmount`
// that means the line's, not the document's.
const orderLineUpsertSchema = orderLineCreateSchema.extend({
  id: z.string().uuid().optional(),
  orderTotals: orderHeaderTotalsSchema.optional(),
});

const orderLinePartialUpdateSchema = orderLineUpdateSchema.extend({
  orderId: z.string().uuid(),
  organizationId: z.string().uuid(),
  tenantId: z.string().uuid(),
  orderTotals: orderHeaderTotalsSchema.optional(),
});

function parseOrderLineUpsert(rawBody: Record<string, unknown>) {
  return rawBody.id === undefined
    ? orderLineUpsertSchema.parse(rawBody)
    : orderLinePartialUpdateSchema.parse(rawBody);
}

const orderLineDeleteSchema = z.object({
  id: z.string().uuid(),
  orderId: z.string().uuid(),
  orderTotals: orderHeaderTotalsSchema.optional(),
});

const quoteLineUpsertSchema = quoteLineCreateSchema.extend({
  id: z.string().uuid().optional(),
});

const quoteLinePartialUpdateSchema = quoteLineUpdateSchema.extend({
  quoteId: z.string().uuid(),
  organizationId: z.string().uuid(),
  tenantId: z.string().uuid(),
});

function parseQuoteLineUpsert(rawBody: Record<string, unknown>) {
  return rawBody.id === undefined
    ? quoteLineUpsertSchema.parse(rawBody)
    : quoteLinePartialUpdateSchema.parse(rawBody);
}

const quoteLineDeleteSchema = z.object({
  id: z.string().uuid(),
  quoteId: z.string().uuid(),
});

const orderAdjustmentUpsertSchema = orderAdjustmentCreateSchema
  .extend({
    id: z.string().uuid().optional(),
  })
  .superRefine(enforceAdjustmentSign);

const orderAdjustmentDeleteSchema = z.object({
  id: z.string().uuid(),
  orderId: z.string().uuid(),
});

const quoteAdjustmentUpsertSchema = quoteAdjustmentCreateSchema
  .extend({
    id: z.string().uuid().optional(),
  })
  .superRefine(enforceAdjustmentSign);

const quoteAdjustmentDeleteSchema = z.object({
  id: z.string().uuid(),
  quoteId: z.string().uuid(),
});

const SHIPPED_QUANTITY_TOLERANCE = 1e-6;

// Locked outright on a shipped line: none of these may move at all. Amounts are
// compared through their exact siblings, rates within the float tolerance.
const SHIPPED_LINE_LOCKED_AMOUNT_FIELDS = [
  "unitPriceNet",
  "unitPriceGross",
  "discountAmount",
] as const;

const SHIPPED_LINE_LOCKED_RATE_FIELDS = ["discountPercent", "taxRate"] as const;

// Line totals are derived, not authored: clients recompute and echo them on every
// submit, so raising the quantity of a shipped line legitimately changes them. They
// are still writable straight through, so they cannot simply be ignored either.
// The invariant that separates a quantity edit from moving money is the per-unit
// economics — total per unit must stay put, whatever the quantity does. That also
// keeps discounted lines working, since a proportional total scales with quantity.
const SHIPPED_LINE_DERIVED_TOTAL_FIELDS = [
  "totalNetAmount",
  "totalGrossAmount",
] as const;

const SHIPPED_LINE_REFERENCE_FIELDS = [
  "kind",
  "productId",
  "productVariantId",
  "serviceId",
] as const;

type ShippedLineLockedAmountField = (typeof SHIPPED_LINE_LOCKED_AMOUNT_FIELDS)[number];

type ShippedLineComparable = Pick<
  SalesLineSnapshot,
  | "quantity"
  | "quantityUnit"
  | ShippedLineLockedAmountField
  | `${ShippedLineLockedAmountField}Exact`
  | (typeof SHIPPED_LINE_LOCKED_RATE_FIELDS)[number]
  | (typeof SHIPPED_LINE_DERIVED_TOTAL_FIELDS)[number]
  | (typeof SHIPPED_LINE_REFERENCE_FIELDS)[number]
  | `${(typeof SHIPPED_LINE_DERIVED_TOTAL_FIELDS)[number]}Exact`
>;

const SHIPPED_TOTAL_FLOAT_RELATIVE_TOLERANCE = 1e-9;

/**
 * Whether `nextTotal` still carries the per-unit economics of `previousTotal`
 * once rescaled from `previousQuantity` to `nextQuantity`. Both totals may be
 * stored rounded to `decimalPlaces`, so each can be off by half a unit at that
 * scale, and the previous one's error grows with the quantity ratio. Float
 * products sent by older clients stay within the relative float tolerance.
 */
function isRescaledShippedTotal(
  nextTotal: string,
  previousTotal: string,
  previousQuantity: number,
  nextQuantity: number,
  decimalPlaces: number,
): boolean {
  const quantityRatio = absDecimal(divideDecimals(nextQuantity, previousQuantity));
  const expectedTotal = divideDecimals(
    multiplyDecimals(previousTotal, nextQuantity),
    previousQuantity,
  );
  const storedPlaces = Math.max(decimalPlaces, countDecimalPlaces(previousTotal));
  const roundingTolerance = multiplyDecimals(
    toDecimal(`5e-${storedPlaces + 1}`),
    addDecimals(1, quantityRatio),
  );
  const tolerance = maxDecimal(
    multiplyDecimals(absDecimal(expectedTotal), SHIPPED_TOTAL_FLOAT_RELATIVE_TOLERANCE),
    roundingTolerance,
  );
  return absDecimal(subtractDecimals(nextTotal, expectedTotal)).lte(tolerance);
}

const hasNumericChange = (
  next: number | null | undefined,
  previous: number | null | undefined,
): boolean => {
  if (next === undefined || next === null) return false;
  if (previous === undefined || previous === null) return true;
  return Math.abs(next - previous) > SHIPPED_QUANTITY_TOLERANCE;
};

const hasExactNumericChange = (
  next: number | null | undefined,
  previous: number | null | undefined,
): boolean => {
  if (next === undefined || next === null) {
    return previous !== undefined && previous !== null;
  }
  if (previous === undefined || previous === null) return true;
  return Math.abs(next - previous) > SHIPPED_QUANTITY_TOLERANCE;
};

/**
 * Whether a locked amount moves, compared exactly. A discount is stored rounded to
 * the amount precision, so the next one is rounded the same way before comparing;
 * unit prices are stored as sent.
 */
function hasShippedLineAmountChange(
  next: Partial<ShippedLineComparable>,
  previous: ShippedLineComparable,
  field: ShippedLineLockedAmountField,
  exact: boolean,
  amountDecimalPlaces: number,
): boolean {
  const nextAmount = resolveExactDecimal(next[`${field}Exact`], next[field]);
  const previousAmount = resolveExactDecimal(previous[`${field}Exact`], previous[field]);
  if (nextAmount === null) return exact && previousAmount !== null;
  if (previousAmount === null) return true;
  const comparable =
    field === "discountAmount"
      ? roundDecimal(nextAmount, Math.max(amountDecimalPlaces, countDecimalPlaces(previousAmount)))
      : nextAmount;
  return !decimalsEqual(comparable, previousAmount);
}

const hasUnitChange = (
  next: string | null | undefined,
  previous: string | null | undefined,
): boolean => {
  if (next === undefined) return false;
  const normalizedPrevious = (previous ?? "").trim().toLowerCase();
  if (next === null) return normalizedPrevious.length > 0;
  if (!normalizedPrevious) return false;
  return next.trim().toLowerCase() !== normalizedPrevious;
};

const hasExactUnitChange = (
  next: string | null | undefined,
  previous: string | null | undefined,
): boolean =>
  (next ?? "").trim().toLowerCase() !==
  (previous ?? "").trim().toLowerCase();

function hasShippedLineTotalChange(
  next: Partial<ShippedLineComparable>,
  previous: ShippedLineComparable,
  nextQuantity: number | null | undefined,
  exact: boolean,
  amountDecimalPlaces: number,
): boolean {
  const numericChange = exact ? hasExactNumericChange : hasNumericChange;
  const previousQuantity = previous.quantity;
  const canScale =
    typeof previousQuantity === "number" &&
    Math.abs(previousQuantity) > SHIPPED_QUANTITY_TOLERANCE &&
    typeof nextQuantity === "number";

  return SHIPPED_LINE_DERIVED_TOTAL_FIELDS.some((field) => {
    const nextTotal = next[field];
    const previousTotal = previous[field];
    // Without a scalable quantity pair there is nothing to derive the expected
    // total from, so fall back to locking the value outright.
    if (!canScale || typeof previousTotal !== "number") {
      return numericChange(nextTotal, previousTotal);
    }
    if (nextTotal === undefined || nextTotal === null) {
      return exact ? numericChange(nextTotal, previousTotal) : false;
    }
    const nextExact = resolveExactDecimal(next[`${field}Exact` as const], nextTotal);
    const previousExact = resolveExactDecimal(
      previous[`${field}Exact` as const],
      previousTotal,
    );
    if (nextExact === null || previousExact === null) {
      return numericChange(nextTotal, previousTotal);
    }
    return !isRescaledShippedTotal(
      nextExact,
      previousExact,
      previousQuantity as number,
      nextQuantity as number,
      amountDecimalPlaces,
    );
  });
}

function hasShippedLinePricingChange(
  next: Partial<ShippedLineComparable>,
  previous: ShippedLineComparable,
  nextQuantity: number | null | undefined,
  exact: boolean,
  amountDecimalPlaces: number,
): boolean {
  const numericChange = exact ? hasExactNumericChange : hasNumericChange;
  return (
    SHIPPED_LINE_LOCKED_AMOUNT_FIELDS.some((field) =>
      hasShippedLineAmountChange(next, previous, field, exact, amountDecimalPlaces),
    ) ||
    SHIPPED_LINE_LOCKED_RATE_FIELDS.some((field) =>
      numericChange(next[field], previous[field]),
    ) ||
    hasShippedLineTotalChange(
      next,
      previous,
      nextQuantity,
      exact,
      amountDecimalPlaces,
    ) ||
    (exact
      ? hasExactUnitChange(next.quantityUnit, previous.quantityUnit)
      : hasUnitChange(next.quantityUnit, previous.quantityUnit))
  );
}

function hasShippedLineReferenceChange(
  next: Partial<ShippedLineComparable>,
  previous: ShippedLineComparable,
  exact: boolean,
): boolean {
  return SHIPPED_LINE_REFERENCE_FIELDS.some((field) => {
    const nextValue = next[field];
    if (nextValue === undefined && !exact) return false;
    return (nextValue ?? null) !== (previous[field] ?? null);
  });
}

async function assertShippedOrderLineChangeAllowed(
  existingSnapshot: SalesLineSnapshot,
  nextSnapshot: Partial<ShippedLineComparable> | null,
  shippedQuantity: number,
  exact: boolean,
  amountDecimalPlaces: number,
): Promise<void> {
  if (shippedQuantity <= 0) return;

  const requestedQuantity = nextSnapshot
    ? exact
      ? nextSnapshot.quantity
      : (nextSnapshot.quantity ?? existingSnapshot.quantity)
    : 0;
  const nextQuantity = requestedQuantity == null
    ? requestedQuantity
    : toNumeric(requestedQuantity);
  const quantityInvalid =
    nextQuantity === undefined ||
    nextQuantity < shippedQuantity - SHIPPED_QUANTITY_TOLERANCE;
  const referenceChanged =
    nextSnapshot !== null &&
    hasShippedLineReferenceChange(nextSnapshot, existingSnapshot, exact);
  const pricingChanged =
    nextSnapshot !== null &&
    hasShippedLinePricingChange(
      nextSnapshot,
      existingSnapshot,
      nextQuantity,
      exact,
      amountDecimalPlaces,
    );
  if (!quantityInvalid && !referenceChanged && !pricingChanged) return;

  const { translate } = await resolveTranslations();
  if (quantityInvalid) {
    throw new CrudHttpError(409, {
      error: translate(
        "sales.documents.items.errorQuantityBelowShipped",
        "You cannot lower the quantity below the {{shipped}} already shipped.",
        { shipped: shippedQuantity },
      ),
    });
  }
  if (referenceChanged) {
    throw new CrudHttpError(409, {
      error: translate(
        "sales.documents.items.errorReferenceShipped",
        "You cannot change the item type or catalog reference of a line that has shipped items.",
      ),
    });
  }
  throw new CrudHttpError(409, {
    error: translate(
      "sales.documents.items.errorPriceShipped",
      "You cannot change the price or unit of a line that has shipped items.",
    ),
  });
}

/**
 * Shipment guard for one line, against an already-loaded shipped-quantity map.
 * A bulk write loads that map once for the whole order instead of once per
 * line; the per-line command keeps loading it itself via
 * {@link assertShippedOrderLineEditable}.
 */
async function assertShippedOrderLineEditableAgainst(
  shippedQuantityByLine: Map<string, number>,
  existingSnapshot: SalesLineSnapshot | null,
  parsed: Partial<ShippedLineComparable>,
  amountDecimalPlaces: number,
): Promise<void> {
  const lineId = existingSnapshot?.id;
  if (!existingSnapshot || !lineId) return;
  await assertShippedOrderLineChangeAllowed(
    existingSnapshot,
    parsed,
    shippedQuantityByLine.get(lineId) ?? 0,
    false,
    amountDecimalPlaces,
  );
}

async function assertShippedOrderLineEditable(
  em: EntityManager,
  order: SalesOrder,
  existingSnapshot: SalesLineSnapshot | null,
  parsed: Partial<ShippedLineComparable>,
  amountDecimalPlaces: number,
): Promise<void> {
  if (!existingSnapshot?.id) return;
  const shippedQuantityByLine = await loadShippedQuantityByLine(
    em,
    order.id,
    {
      tenantId: order.tenantId,
      organizationId: order.organizationId,
    },
    { includeUndispatched: true },
  );
  await assertShippedOrderLineEditableAgainst(
    shippedQuantityByLine,
    existingSnapshot,
    parsed,
    amountDecimalPlaces,
  );
}

async function assertShippedOrderGraphRestorable(
  em: EntityManager,
  order: SalesOrder,
  existingLines: SalesOrderLine[],
  snapshot: OrderGraphSnapshot,
): Promise<void> {
  const shippedByLine = await loadShippedQuantityByLine(
    em,
    order.id,
    {
      tenantId: order.tenantId,
      organizationId: order.organizationId,
    },
    { includeUndispatched: true },
  );
  if (shippedByLine.size === 0) return;

  const snapshotLinesById = new Map(
    snapshot.lines.flatMap((line) => (line.id ? [[line.id, line] as const] : [])),
  );
  for (const line of existingLines) {
    const shippedQuantity = shippedByLine.get(line.id) ?? 0;
    if (shippedQuantity <= 0) continue;
    await assertShippedOrderLineChangeAllowed(
      mapOrderLineEntityToSnapshot(line),
      snapshotLinesById.get(line.id) ?? null,
      shippedQuantity,
      true,
      DEFAULT_AMOUNT_DECIMAL_PLACES,
    );
  }
}

const FULFILLED_ORDER_STATUS = "fulfilled";

const isFulfilledOrder = (order: SalesOrder): boolean => {
  const normalize = (value: string | null | undefined): string =>
    (value ?? "").trim().toLowerCase();
  return (
    normalize(order.status) === FULFILLED_ORDER_STATUS ||
    normalize(order.fulfillmentStatus) === FULFILLED_ORDER_STATUS
  );
};

async function assertOrderAcceptsNewLine(
  order: SalesOrder,
  existingSnapshot: SalesLineSnapshot | null,
): Promise<void> {
  if (existingSnapshot) return;
  if (!isFulfilledOrder(order)) return;
  const { translate } = await resolveTranslations();
  throw new CrudHttpError(409, {
    error: translate(
      "sales.documents.items.errorAddToFulfilled",
      "You cannot add a new item to a fulfilled order. Change the order status first.",
    ),
  });
}

type OrderLineUpsertInput =
  | (Omit<z.infer<typeof orderLineUpsertSchema>, "orderId"> & {
      orderId?: string;
    })
  | z.infer<typeof orderLinePartialUpdateSchema>;

type OrderLineUpsertDependencies = {
  em: EntityManager;
  order: SalesOrder;
  uomResolver: UomResolver;
  resolveTaxCalculationService: () => TaxCalculationService | null;
  resolveAmountDecimalPlaces: (currencyCode: string) => Promise<number>;
};

/** Amount precision per currency code, resolved at most once per code. */
function createAmountDecimalPlacesResolver(
  container: CommandRuntimeContext["container"],
  scope: { tenantId: string; organizationId: string },
): (currencyCode: string) => Promise<number> {
  const resolved = new Map<string, Promise<number>>();
  return (currencyCode) => {
    let places = resolved.get(currencyCode);
    if (!places) {
      places = resolveCurrencyAmountDecimalPlaces(container, { code: currencyCode, ...scope });
      resolved.set(currencyCode, places);
    }
    return places;
  };
}

function resolveUpsertLineCurrencyCode(
  parsed: { currencyCode?: string | null },
  existingSnapshot: SalesLineSnapshot | null,
  documentCurrencyCode: string,
): string {
  return parsed.currencyCode ?? existingSnapshot?.currencyCode ?? documentCurrencyCode;
}

/**
 * Resolve `taxCalculationService` lazily and at most once. A line that already
 * carries both net and gross never needs it, and a bulk write must not resolve
 * it once per line.
 */
function createTaxCalculationServiceResolver(container: {
  resolve: (name: string) => unknown;
}): () => TaxCalculationService | null {
  let resolved = false;
  let service: TaxCalculationService | null = null;
  return () => {
    if (resolved) return service;
    resolved = true;
    try {
      service = container.resolve(
        "taxCalculationService",
      ) as TaxCalculationService;
    } catch {
      service = null;
    }
    return service;
  };
}

type UpsertLineUnitPriceFields = Pick<
  Partial<ShippedLineComparable>,
  | "unitPriceNet"
  | "unitPriceNetExact"
  | "unitPriceGross"
  | "unitPriceGrossExact"
  | "taxRate"
>;

/**
 * Unit prices an upsert starts from. A caller that sends one side reprices the
 * line, so the other side is derived from it instead of being carried over.
 * Sending back the stored price is not a reprice: the stored pair stays, which
 * also keeps the economics of a shipped line. Under `external` the caller owns
 * the amounts, so a missing side is only ever carried over.
 */
function resolveUpsertLineUnitPrices(
  parsed: UpsertLineUnitPriceFields & { priceMode?: string | null },
  existingSnapshot: ShippedLineComparable | null,
  amountDecimalPlaces: number,
  external = false,
): {
  unitPriceNet: number | null;
  unitPriceGross: number | null;
  derivationMode: "net" | "gross" | null;
} {
  const suppliedNet = parsed.unitPriceNet ?? null;
  const suppliedGross = parsed.unitPriceGross ?? null;
  const suppliedField =
    (suppliedNet === null) === (suppliedGross === null)
      ? null
      : suppliedGross !== null
        ? ("unitPriceGross" as const)
        : ("unitPriceNet" as const);
  const repricesOneSide =
    !external &&
    suppliedField !== null &&
    (existingSnapshot === null ||
      hasNumericChange(parsed.taxRate, existingSnapshot.taxRate) ||
      hasShippedLineAmountChange(
        parsed,
        existingSnapshot,
        suppliedField,
        false,
        amountDecimalPlaces,
      ));
  if (repricesOneSide) {
    return {
      unitPriceNet: suppliedNet,
      unitPriceGross: suppliedGross,
      derivationMode: suppliedGross !== null ? "gross" : "net",
    };
  }
  return {
    unitPriceNet: suppliedNet ?? existingSnapshot?.unitPriceNet ?? null,
    unitPriceGross: suppliedGross ?? existingSnapshot?.unitPriceGross ?? null,
    derivationMode:
      parsed.priceMode === "gross"
        ? "gross"
        : parsed.priceMode === "net"
          ? "net"
          : null,
  };
}

/**
 * Whether the unit net is only the rounded form of `gross / (1 + rate)`. The
 * line math then has to start from the gross price, as it does for a line
 * created with a gross price only; otherwise the rounding is multiplied by the
 * quantity. A net that a tax hook changed is kept.
 */
function isRoundedNetOfGross(
  netExact: string | null,
  grossExact: string | null,
  taxRate: number | null,
  amountDecimalPlaces: number,
): boolean {
  if (netExact === null || grossExact === null) return false;
  return decimalsEqual(
    netExact,
    deriveExactLineNetFromGross(null, grossExact, taxRate, amountDecimalPlaces),
  );
}

/**
 * Resolve one order-line upsert entry into the line snapshot it should become:
 * price-mode net/gross fallback, metadata merge, UoM normalization and the
 * unit-price conversion that follows a unit change, then the merged snapshot.
 *
 * Shared by `sales.orders.lines.upsert` and `sales.orders.lines.upsert_many` so
 * the per-line semantics cannot drift between them. Guards, line numbering,
 * totals and persistence stay with the callers — this builds a value and
 * touches nothing.
 */
async function buildUpsertedOrderLineSnapshot(
  dependencies: OrderLineUpsertDependencies,
  parsed: OrderLineUpsertInput,
  existingSnapshot: SalesPersistedLineSnapshot | null,
  fallbackLineNumber: number,
): Promise<SalesPersistedLineSnapshot> {
  const {
    em,
    order,
    uomResolver,
    resolveTaxCalculationService,
    resolveAmountDecimalPlaces,
  } = dependencies;
  const priceMode =
    parsed.priceMode === "gross"
      ? "gross"
      : parsed.priceMode === "net"
        ? "net"
        : null;
  const external = isExternalAmountsMode(order.totalsMode ?? "computed");
  const lineAmountDecimalPlaces = await resolveAmountDecimalPlaces(
    resolveUpsertLineCurrencyCode(parsed, existingSnapshot, order.currencyCode),
  );
  const resolvedUnitPrices = resolveUpsertLineUnitPrices(
    parsed,
    existingSnapshot,
    lineAmountDecimalPlaces,
    external,
  );
  const derivationMode = resolvedUnitPrices.derivationMode;
  let unitPriceNet = resolvedUnitPrices.unitPriceNet;
  let unitPriceGross = resolvedUnitPrices.unitPriceGross;
  let taxRate = parsed.taxRate ?? existingSnapshot?.taxRate ?? null;
  const unitPriceSupplied = unitPriceNet !== null || unitPriceGross !== null;
  let unitPriceExactFromTax: { net?: string; gross?: string } | null = null;
  let netFollowsGross = false;
  if (derivationMode && (unitPriceNet === null || unitPriceGross === null)) {
    const taxService = resolveTaxCalculationService();
    if (taxService) {
      const taxAmountInput =
        derivationMode === "gross"
          ? (unitPriceGross ?? unitPriceNet ?? 0)
          : (unitPriceNet ?? unitPriceGross ?? 0);
      const taxResult = await taxService.calculateUnitAmounts({
        amount: taxAmountInput,
        amountExact: exactFor(
          taxAmountInput,
          parsed.unitPriceGrossExact,
          parsed.unitPriceNetExact,
          existingSnapshot?.unitPriceGrossExact,
          existingSnapshot?.unitPriceNetExact,
        ),
        amountDecimalPlaces: lineAmountDecimalPlaces,
        mode: derivationMode,
        organizationId: parsed.organizationId,
        tenantId: parsed.tenantId,
        taxRateId: parsed.taxRateId ?? undefined,
        taxRate: taxRate ?? undefined,
      });
      const netMissing = unitPriceNet === null;
      unitPriceNet = unitPriceNet ?? taxResult.netAmount;
      unitPriceGross = unitPriceGross ?? taxResult.grossAmount;
      unitPriceExactFromTax = { net: taxResult.netAmountExact, gross: taxResult.grossAmountExact };
      taxRate = taxResult.taxRate ?? taxRate;
      netFollowsGross =
        !external &&
        netMissing &&
        isRoundedNetOfGross(
          exactFor(unitPriceNet, unitPriceExactFromTax.net),
          exactFor(
            unitPriceGross,
            parsed.unitPriceGrossExact,
            existingSnapshot?.unitPriceGrossExact,
          ),
          taxRate,
          lineAmountDecimalPlaces,
        );
    }
  }

  const metadata =
    typeof parsed.metadata === "object" && parsed.metadata
      ? { ...parsed.metadata }
      : existingSnapshot?.metadata
        ? cloneJson(existingSnapshot.metadata)
        : {};
  if (parsed.priceId) metadata.priceId = parsed.priceId;
  if (priceMode) metadata.priceMode = priceMode;

  const statusEntryId =
    parsed.statusEntryId ?? existingSnapshot?.statusEntryId ?? null;
  const lineId = parsed.id ?? existingSnapshot?.id ?? randomUUID();
  const lineUomPrices = () => {
    const netExactCandidates = [
      parsed.unitPriceNetExact,
      existingSnapshot?.unitPriceNetExact,
      unitPriceExactFromTax?.net,
    ];
    return {
      unitPriceNet: unitPriceNet ?? 0,
      unitPriceNetExact: exactFor(unitPriceNet ?? 0, ...netExactCandidates),
      unitPriceGross: unitPriceGross ?? unitPriceNet ?? 0,
      unitPriceGrossExact: exactFor(
        unitPriceGross ?? unitPriceNet ?? 0,
        parsed.unitPriceGrossExact,
        existingSnapshot?.unitPriceGrossExact,
        unitPriceExactFromTax?.gross,
        ...netExactCandidates,
      ),
    };
  };
  const normalizedFirstPass = await normalizeWithCarriedUnitFallback(
    buildLineUomInput(parsed, existingSnapshot),
    isCarriedOverLineUnit(parsed, existingSnapshot),
    (candidate) =>
      normalizeLineUom({
        em,
        resolver: uomResolver,
        organizationId: order.organizationId,
        tenantId: order.tenantId,
        amountDecimalPlaces: lineAmountDecimalPlaces,
        line: { ...candidate, ...lineUomPrices() },
      }),
  );
  const lineUomInput = normalizedFirstPass.lineUomInput;
  let normalizedUom = normalizedFirstPass.result;
  const convertedPrices: ReturnType<typeof convertLineUnitPricesOnUnitChange> =
    canConvertLineUnitPrices(parsed, lineUomInput, existingSnapshot)
      ? convertLineUnitPricesOnUnitChange({
          existingSnapshot,
          nextQuantityUnit: normalizedUom.quantityUnit,
          nextUomSnapshot: normalizedUom.uomSnapshot,
          unitPriceNet,
          unitPriceNetExact: exactFor(
            unitPriceNet,
            parsed.unitPriceNetExact,
            existingSnapshot?.unitPriceNetExact,
            unitPriceExactFromTax?.net,
          ),
          unitPriceGross,
          unitPriceGrossExact: exactFor(
            unitPriceGross,
            parsed.unitPriceGrossExact,
            existingSnapshot?.unitPriceGrossExact,
            unitPriceExactFromTax?.gross,
          ),
          amountDecimalPlaces: lineAmountDecimalPlaces,
        })
      : { unitPriceNet, unitPriceGross, didConvert: false };
  if (convertedPrices.didConvert) {
    netFollowsGross = false;
    unitPriceNet = convertedPrices.unitPriceNet;
    unitPriceGross = convertedPrices.unitPriceGross;
    unitPriceExactFromTax = {
      net: convertedPrices.unitPriceNetExact ?? undefined,
      gross: convertedPrices.unitPriceGrossExact ?? undefined,
    };
    normalizedUom = await normalizeLineUom({
      em,
      resolver: uomResolver,
      organizationId: order.organizationId,
      tenantId: order.tenantId,
      amountDecimalPlaces: lineAmountDecimalPlaces,
      line: { ...lineUomInput, ...lineUomPrices() },
    });
  }
  const snapshotUnitNet = netFollowsGross
    ? null
    : (unitPriceNet ?? (unitPriceGross === null ? 0 : null));
  const snapshotUnitGross =
    unitPriceGross ?? (external ? (unitPriceNet ?? 0) : unitPriceNet === null ? 0 : null);
  const updatedSnapshot: SalesPersistedLineSnapshot = {
    id: lineId,
    lineNumber:
      parsed.lineNumber ??
      existingSnapshot?.lineNumber ??
      fallbackLineNumber,
    kind: parsed.kind ?? existingSnapshot?.kind ?? "product",
    productId: parsed.productId !== undefined ? parsed.productId : (existingSnapshot?.productId ?? null),
    productVariantId:
      parsed.productVariantId !== undefined ? parsed.productVariantId : (existingSnapshot?.productVariantId ?? null),
    serviceId: parsed.serviceId !== undefined ? parsed.serviceId : (existingSnapshot?.serviceId ?? null),
    name: parsed.name ?? existingSnapshot?.name ?? null,
    description: parsed.description ?? existingSnapshot?.description ?? null,
    comment: parsed.comment ?? existingSnapshot?.comment ?? null,
    quantity: normalizedUom.quantity,
    quantityUnit: normalizedUom.quantityUnit,
    normalizedQuantity: normalizedUom.normalizedQuantity,
    normalizedUnit: normalizedUom.normalizedUnit,
    uomSnapshot: normalizedUom.uomSnapshot
      ? cloneJson(normalizedUom.uomSnapshot)
      : null,
    currencyCode:
      parsed.currencyCode ??
      existingSnapshot?.currencyCode ??
      order.currencyCode,
    unitPriceNet: snapshotUnitNet,
    unitPriceNetExact: exactFor(
      snapshotUnitNet,
      parsed.unitPriceNetExact,
      existingSnapshot?.unitPriceNetExact,
      unitPriceExactFromTax?.net,
    ),
    unitPriceGross: snapshotUnitGross,
    unitPriceGrossExact: exactFor(
      snapshotUnitGross,
      parsed.unitPriceGrossExact,
      existingSnapshot?.unitPriceGrossExact,
      unitPriceExactFromTax?.gross,
      parsed.unitPriceNetExact,
      existingSnapshot?.unitPriceNetExact,
    ),
    ...resolveUpsertDiscountFields(
      parsed.discountAmount,
      parsed.discountAmountBasis,
      existingSnapshot,
      parsed.discountAmountExact,
    ),
    discountPercent:
      parsed.discountPercent ?? existingSnapshot?.discountPercent ?? 0,
    taxRate: taxRate ?? 0,
    totalNetAmount:
      parsed.totalNetAmount ?? existingSnapshot?.totalNetAmount ?? null,
    totalNetAmountExact:
      parsed.totalNetAmount !== undefined && parsed.totalNetAmount !== null
        ? parsed.totalNetAmountExact
        : (existingSnapshot?.totalNetAmountExact ?? null),
    ...resolveUpsertTotalsOrigin(parsed.totalNetAmount, existingSnapshot),
    configuration:
      parsed.configuration ?? existingSnapshot?.configuration ?? null,
    promotionCode:
      parsed.promotionCode ?? existingSnapshot?.promotionCode ?? null,
    metadata,
    customFieldSetId:
      parsed.customFieldSetId ?? existingSnapshot?.customFieldSetId ?? null,
    customFields:
      parsed.customFields && typeof parsed.customFields === "object"
        ? cloneJson(parsed.customFields)
        : (existingSnapshot?.customFields ?? null),
    amountsMode: order.totalsMode ?? "computed",
    statusEntryId,
    catalogSnapshot:
      parsed.catalogSnapshot !== undefined
        ? parsed.catalogSnapshot
        : (existingSnapshot?.catalogSnapshot ?? null),
    promotionSnapshot:
      parsed.promotionSnapshot ?? existingSnapshot?.promotionSnapshot ?? null,
  };
  // `taxAmount` and `totalGrossAmount` are the engine's own output read back off
  // the row, so carrying them verbatim pinned a line's gross to its pre-edit
  // value whenever the caller changed quantity or pricing without supplying
  // totals (#6459). Dropping them when the pricing moved makes the calculation
  // recompute instead. Both commands go through here, so neither can drift.
  Object.assign(
    updatedSnapshot,
    resolveUpsertCalculatedAmounts(parsed, updatedSnapshot, existingSnapshot, lineAmountDecimalPlaces),
  );

  await assertLineReferencesConsistent(updatedSnapshot, updatedSnapshot.lineNumber ?? 1);

  if (external) {
    await assertExternalLineComplete(
      {
        ...updatedSnapshot,
        unitPriceNet: unitPriceSupplied ? unitPriceNet : null,
        unitPriceNetExact: unitPriceSupplied ? updatedSnapshot.unitPriceNetExact : null,
      },
      updatedSnapshot.lineNumber ?? 1,
    );
  }

  return updatedSnapshot;
}

const orderLineUpsertCommand: CommandHandler<
  { body?: Record<string, unknown>; query?: Record<string, unknown> },
  { orderId: string; lineId: string }
> = {
  id: "sales.orders.lines.upsert",
  replayAuthorization: { features: ["sales.orders.manage"] },
  async prepare(input) {
    return markLockedGraphWrite(input);
  },
  async execute(input, ctx) {
    const rawBody = (input?.body as Record<string, unknown> | undefined) ?? {};
    const parsed = withExactAmounts(
      parseOrderLineUpsert(rawBody),
      rawBody,
      LINE_EXACT_AMOUNT_FIELDS,
    );
    return writeLockedOrderGraph(input, ctx, parsed.orderId, await translateOrderNotFound(), async (em, order) => {
      await assertOrderRecurrenceUnlocked(em, order);
      const [existingLines, adjustments] = await Promise.all([
        em.find(SalesOrderLine, { order }, { orderBy: { lineNumber: "asc" } }),
        em.find(
          SalesOrderAdjustment,
          { order },
          { orderBy: { position: "asc" } },
        ),
      ]);
      const lineSnapshots = existingLines.map(mapOrderLineEntityToSnapshot);
      const existingSnapshot = parsed.id
        ? (lineSnapshots.find((line) => line.id === parsed.id) ?? null)
        : null;
      if (parsed.id && !existingSnapshot) orderLineUpsertSchema.parse(rawBody);
      const totalsMode: SalesAmountsMode = order.totalsMode ?? "computed";
      await assertUniformAmountsMode(totalsMode, [parsed]);
      const orderTotals = parsed.orderTotals
        ? withExactAmounts(parsed.orderTotals, rawBody.orderTotals, EXTERNAL_HEADER_FIELDS)
        : parsed.orderTotals;
      if (isExternalAmountsMode(totalsMode)) {
        await requireOrderTotalsForExternalWrite(orderTotals);
      }
      const suppliedTotals: Partial<SalesDocumentAmounts> | null = isExternalAmountsMode(totalsMode)
        ? buildExternalHeaderTotals(orderTotals)
        : null;
      await assertOrderAcceptsNewLine(order, existingSnapshot);
      const resolveAmountDecimalPlaces = createAmountDecimalPlacesResolver(ctx.container, {
        tenantId: parsed.tenantId,
        organizationId: parsed.organizationId,
      });
      await assertShippedOrderLineEditable(
        em,
        order,
        existingSnapshot,
        parsed,
        await resolveAmountDecimalPlaces(
          resolveUpsertLineCurrencyCode(parsed, existingSnapshot, order.currencyCode),
        ),
      );
      const uomResolver = createUomResolver(ctx.container);
      const updatedSnapshot = await buildUpsertedOrderLineSnapshot(
        {
          em,
          order,
          uomResolver,
          resolveTaxCalculationService: createTaxCalculationServiceResolver(
            ctx.container,
          ),
          resolveAmountDecimalPlaces,
        },
        parsed,
        existingSnapshot,
        lineSnapshots.length + 1,
      );
      await assertLineServicesExistInScope(
        em,
        { tenantId: order.tenantId, organizationId: order.organizationId },
        changedLineServiceReference(updatedSnapshot, existingSnapshot?.serviceId),
      );
      const lineId = updatedSnapshot.id;
      const mergedLines = parsed.id && !readOmnibusReplaySnapshots(ctx)?.has(parsed.id)
        ? lineSnapshots.map((line) =>
            line.id === parsed.id ? updatedSnapshot : line,
          )
        : [...lineSnapshots, updatedSnapshot];
      const nextLines = resequenceLinesForUpsert(
        mergedLines,
        lineId,
        parsed.lineNumber ?? null,
        existingSnapshot?.lineNumber ?? null,
      );

      const sourceInputs = nextLines.map((line, index) => ({
        ...line,
        statusEntryId: (line as any).statusEntryId ?? null,
        catalogSnapshot: (line as any).catalogSnapshot ?? null,
        promotionSnapshot: (line as any).promotionSnapshot ?? null,
        organizationId: order.organizationId,
        tenantId: order.tenantId,
        orderId: order.id,
        lineNumber: line.lineNumber ?? index + 1,
      }));
      const calcLines: SalesLineSnapshot[] = sourceInputs.map((line, index) =>
        createLineSnapshotFromInput(line, line.lineNumber ?? index + 1),
      );
      const adjustmentDrafts = adjustments.map(mapOrderAdjustmentToDraft);
      const salesCalculationService =
        ctx.container.resolve<SalesCalculationService>("salesCalculationService");
      const calculationContext = buildCalculationContext({
        tenantId: order.tenantId,
        organizationId: order.organizationId,
        currencyCode: order.currencyCode,
        shippingSnapshot: order.shippingMethodSnapshot,
        paymentSnapshot: order.paymentMethodSnapshot,
        shippingMethodId: order.shippingMethodId ?? null,
        paymentMethodId: order.paymentMethodId ?? null,
        shippingMethodCode: order.shippingMethodCode ?? null,
        paymentMethodCode: order.paymentMethodCode ?? null,
      });
      const calculation = await calculateDocumentTotalsInCurrency(salesCalculationService, {
        documentKind: "order",
        lines: calcLines,
        adjustments: adjustmentDrafts,
        context: calculationContext,
        existingTotals: resolveExistingPaymentTotals(order),
        totalsMode,
        suppliedTotals,
      });
      await applyOrderLineResults({
        em,
        order,
        calculation,
        sourceLines: sourceInputs,
        existingLines,
        omnibusContext: ctx,
        replaySnapshots: readOmnibusReplaySnapshots(ctx),
      });
      applyOrderTotals(order, calculation.totals, calculation.lines.length);
      return { result: { orderId: order.id, lineId }, calculation };
    });
  },
  captureAfter: async (_input, result, ctx) =>
    captureLockedOrderGraphAfter(ctx, result, result.orderId),
  buildLog: async ({ result, snapshots }) => {
    const before = resolveLockedOrderGraphBefore(result, snapshots.before);
    const after = snapshots.after as OrderGraphSnapshot | undefined;
    if (!after) return null;
    const { translate } = await resolveTranslations();
    return {
      actionLabel: translate(
        "sales.audit.orders.lines.upsert",
        "Upsert order line",
      ),
      resourceKind: "sales.order",
      resourceId: result.orderId,
      tenantId: after.order.tenantId,
      organizationId: after.order.organizationId,
      snapshotBefore: before ?? null,
      snapshotAfter: after,
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<OrderUndoPayload>(logEntry);
    const before = payload?.before;
    if (!before) return;
    await undoOrderGraph(ctx, before, payload?.after);
  },
  redo: async ({ input, ctx, logEntry }) => {
    const payload = extractUndoPayload<OrderUndoPayload>(logEntry);
    if (!payload?.before || !payload.after) {
      throw badRequest("[internal] sales line redo snapshot unavailable");
    }
    const previousIds = new Set(payload.before.lines.map((line) => line.id));
    const created = await normalizeLoggedOmnibusLines(ctx, payload.after.order, payload.after.lines.filter((line) => !previousIds.has(line.id)));
    const replayCtx: OmnibusReplayContext = {
      ...ctx,
      [omnibusReplaySnapshots]: new Map(created.map((line) => [line.id, snapshotForReplay(line)])),
    };
    const body = input.body ?? {};
    const lineId = typeof body.id === "string" ? body.id : created[0]?.id;
    if (!lineId) throw badRequest("[internal] sales line redo id unavailable");
    return orderLineUpsertCommand.execute(replayLineInput(input, { ...body, id: lineId }), replayCtx);
  },
};

const orderLineDeleteCommand: CommandHandler<
  { body?: Record<string, unknown>; query?: Record<string, unknown> },
  { orderId: string; lineId: string }
> = {
  id: "sales.orders.lines.delete",
  replayAuthorization: { features: ["sales.orders.manage"] },
  async prepare(input) {
    return markLockedGraphWrite(input);
  },
  async execute(input, ctx) {
    const { translate } = await resolveTranslations();
    const rawBody = (input?.body as Record<string, unknown> | undefined) ?? {};
    const parsed = orderLineDeleteSchema.parse(rawBody);
    return writeLockedOrderGraph(input, ctx, parsed.orderId, translate(
      "sales.documents.detail.error",
      "Document not found or inaccessible.",
    ), async (em, order) => {
      await assertOrderRecurrenceUnlocked(em, order);
      const shipmentCount = await em.count(SalesShipmentItem, {
        orderLine: parsed.id,
        shipment: { deletedAt: null },
      });
      if (shipmentCount > 0) {
        throw new CrudHttpError(409, {
          error: translate(
            "sales.documents.items.errorDeleteShipped",
            "Cannot delete a line that has shipped items.",
          ),
        });
      }
      const existingLines = await em.find(
        SalesOrderLine,
        { order },
        { orderBy: { lineNumber: "asc" } },
      );
      const adjustments = await em.find(
        SalesOrderAdjustment,
        { order },
        { orderBy: { position: "asc" } },
      );
      const filtered = existingLines.filter((line) => line.id !== parsed.id);
      if (filtered.length === existingLines.length) {
        throw notFound(translate(
            "sales.documents.detail.error",
            "Document not found or inaccessible.",
          ));
      }
      if (filtered.length === 0) {
        throw new CrudHttpError(409, {
          error: translate(
            "sales.documents.items.errorDeleteLast",
            "An order must contain at least one line item.",
          ),
        });
      }
      const totalsMode: SalesAmountsMode = order.totalsMode ?? "computed";
      const orderTotals = parsed.orderTotals
        ? withExactAmounts(parsed.orderTotals, rawBody.orderTotals, EXTERNAL_HEADER_FIELDS)
        : parsed.orderTotals;
      if (isExternalAmountsMode(totalsMode)) {
        await requireOrderTotalsForExternalWrite(orderTotals);
      }
      const suppliedTotals: Partial<SalesDocumentAmounts> | null = isExternalAmountsMode(totalsMode)
        ? buildExternalHeaderTotals(orderTotals)
        : null;
      const sourceInputs = filtered.map((line, index) => ({
        ...mapOrderLineEntityToSnapshot(line),
        statusEntryId: line.statusEntryId ?? null,
        catalogSnapshot: line.catalogSnapshot
          ? cloneJson(line.catalogSnapshot)
          : null,
        promotionSnapshot: line.promotionSnapshot
          ? cloneJson(line.promotionSnapshot)
          : null,
        organizationId: order.organizationId,
        tenantId: order.tenantId,
        orderId: order.id,
        lineNumber: index + 1,
      }));
      const calcLines = sourceInputs.map((line, index) =>
        createLineSnapshotFromInput(line, line.lineNumber ?? index + 1),
      );
      const adjustmentDrafts = adjustments.map(mapOrderAdjustmentToDraft);
      const salesCalculationService =
        ctx.container.resolve<SalesCalculationService>("salesCalculationService");
      const calculationContext = buildCalculationContext({
        tenantId: order.tenantId,
        organizationId: order.organizationId,
        currencyCode: order.currencyCode,
        shippingSnapshot: order.shippingMethodSnapshot,
        paymentSnapshot: order.paymentMethodSnapshot,
        shippingMethodId: order.shippingMethodId ?? null,
        paymentMethodId: order.paymentMethodId ?? null,
        shippingMethodCode: order.shippingMethodCode ?? null,
        paymentMethodCode: order.paymentMethodCode ?? null,
      });
      const calculation = await calculateDocumentTotalsInCurrency(salesCalculationService, {
        documentKind: "order",
        lines: calcLines,
        adjustments: adjustmentDrafts,
        context: calculationContext,
        existingTotals: resolveExistingPaymentTotals(order),
        totalsMode,
        suppliedTotals,
      });
      await applyOrderLineResults({
        em,
        order,
        calculation,
        sourceLines: sourceInputs,
        existingLines,
      });
      applyOrderTotals(order, calculation.totals, calculation.lines.length);
      return { result: { orderId: order.id, lineId: parsed.id }, calculation };
    });
  },
  captureAfter: async (_input, result, ctx) =>
    captureLockedOrderGraphAfter(ctx, result, result.orderId),
  buildLog: async ({ result, snapshots }) => {
    const before = resolveLockedOrderGraphBefore(result, snapshots.before);
    const after = snapshots.after as OrderGraphSnapshot | undefined;
    if (!after) return null;
    const { translate } = await resolveTranslations();
    return {
      actionLabel: translate(
        "sales.audit.orders.lines.delete",
        "Delete order line",
      ),
      resourceKind: "sales.order",
      resourceId: result.orderId,
      tenantId: after.order.tenantId,
      organizationId: after.order.organizationId,
      snapshotBefore: before ?? null,
      snapshotAfter: after,
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<OrderUndoPayload>(logEntry);
    const before = payload?.before;
    if (!before) return;
    await undoOrderGraph(ctx, before, payload?.after);
  },
};

/**
 * Place `line` in `lines` at the position the caller asked for.
 *
 * A supplied `targetPosition` is a 1-based destination, not a sort key: the
 * line is pulled out of its current slot and spliced back in there, so moving
 * a line one step in either direction is expressible (sorting a list that
 * contains ties is not — see the per-line command). Without a target position
 * an existing line keeps its slot and a new line is appended.
 */
function placeOrderLine(
  lines: SalesPersistedLineSnapshot[],
  line: SalesPersistedLineSnapshot,
  targetPosition: number | null,
): SalesPersistedLineSnapshot[] {
  const currentIndex = lines.findIndex((entry) => entry.id === line.id);
  const remaining =
    currentIndex === -1
      ? [...lines]
      : [...lines.slice(0, currentIndex), ...lines.slice(currentIndex + 1)];
  if (targetPosition == null) {
    if (currentIndex === -1) {
      remaining.push(line);
      return remaining;
    }
    remaining.splice(currentIndex, 0, line);
    return remaining;
  }
  const index = Math.min(Math.max(targetPosition - 1, 0), remaining.length);
  remaining.splice(index, 0, line);
  return remaining;
}

/**
 * Write a whole set of order-line changes in one aggregate load.
 *
 * `sales.orders.lines.upsert` is per line: each call reloads the order, all of
 * its lines and adjustments, recalculates the document and flushes, so writing
 * N lines costs O(N²) in rows read. This command takes the same per-line
 * bodies as a list, loads the aggregate once, resolves every line in memory
 * against one UoM resolver, calculates totals once and flushes once — O(N) —
 * and produces the end state N sequential single upserts would produce.
 *
 * All-or-nothing: a refusal on any line or delete aborts the whole batch.
 */
// Internal command option. Keep header changes out of the public line-edit body.
const bulkOrderChangesSchema = z.object({
  expectedDeliveryAt: z.coerce.date().optional(),
  noteAdditions: z.array(z.string().trim().min(1).max(4000)),
});

const orderLineBulkUpsertCommand: CommandHandler<
  { body?: Record<string, unknown>; query?: Record<string, unknown>; orderChanges?: z.input<typeof bulkOrderChangesSchema> },
  { orderId: string; lineIds: string[] }
> = {
  id: "sales.orders.lines.upsert_many",
  replayAuthorization: { features: ["sales.orders.manage"] },
  async prepare(input) {
    return markLockedGraphWrite(input);
  },
  async execute(input, ctx) {
    const { translate } = await resolveTranslations();
    const rawBody = (input?.body as Record<string, unknown> | undefined) ?? {};
    const parsedBody = orderLineBulkUpsertSchema.parse(rawBody);
    const parsed = {
      ...parsedBody,
      lines: withExactListAmounts(parsedBody.lines, rawBody, "lines", LINE_EXACT_AMOUNT_FIELDS) ?? parsedBody.lines,
    };
    return writeLockedOrderGraph(input, ctx, parsed.orderId, await translateOrderNotFound(), async (em, order) => {
      await assertOrderRecurrenceUnlocked(em, order);
      const totalsMode: SalesAmountsMode = order.totalsMode ?? "computed";
      await assertUniformAmountsMode(totalsMode, parsed.lines);
      const orderTotals = parsed.orderTotals
        ? withExactAmounts(parsed.orderTotals, rawBody.orderTotals, EXTERNAL_HEADER_FIELDS)
        : parsed.orderTotals;
      if (isExternalAmountsMode(totalsMode)) {
        await requireOrderTotalsForExternalWrite(orderTotals);
      }
      const suppliedTotals: Partial<SalesDocumentAmounts> | null = isExternalAmountsMode(totalsMode)
        ? buildExternalHeaderTotals(orderTotals)
        : null;

      const [existingLines, adjustments] = await Promise.all([
        em.find(SalesOrderLine, { order }, { orderBy: { lineNumber: "asc" } }),
        em.find(
          SalesOrderAdjustment,
          { order },
          { orderBy: { position: "asc" } },
        ),
      ]);
      const existingSnapshotsById = new Map(
        existingLines.map((line) => [line.id, mapOrderLineEntityToSnapshot(line)]),
      );

      // An entry id names a line to update. One this order does not have is
      // refused rather than created: it is a line deleted since the caller read
      // the order, or one belonging to another order.
      const deleteIds = new Set(parsed.deleteIds);
      const referencedIds = [
        ...deleteIds,
        ...parsed.lines.flatMap((line) => (line.id ? [line.id] : [])),
      ];
      for (const id of referencedIds) {
        if (existingSnapshotsById.has(id) || readOmnibusReplaySnapshots(ctx)?.has(id)) continue;
        throw notFound(
          translate(
            "sales.documents.detail.error",
            "Document not found or inaccessible.",
          ),
        );
      }
      if (deleteIds.size) {
        const shippedItems = await em.find(SalesShipmentItem, {
          orderLine: { $in: [...deleteIds] },
          shipment: { deletedAt: null },
        });
        if (shippedItems.length) {
          throw new CrudHttpError(409, {
            error: translate(
              "sales.documents.items.errorDeleteShipped",
              "Cannot delete a line that has shipped items.",
            ),
          });
        }
      }

      const editsExistingLine = parsed.lines.some(
        (line) => line.id != null && existingSnapshotsById.has(line.id),
      );
      const shippedQuantityByLine = editsExistingLine
        ? await loadShippedQuantityByLine(
            em,
            order.id,
            {
              tenantId: order.tenantId,
              organizationId: order.organizationId,
            },
            { includeUndispatched: true },
          )
        : new Map<string, number>();

      const dependencies: OrderLineUpsertDependencies = {
        em,
        order,
        uomResolver: createUomResolver(ctx.container),
        resolveTaxCalculationService: createTaxCalculationServiceResolver(
          ctx.container,
        ),
        resolveAmountDecimalPlaces: createAmountDecimalPlacesResolver(ctx.container, {
          tenantId: parsed.tenantId,
          organizationId: parsed.organizationId,
        }),
      };
      let nextLines = [...existingSnapshotsById.values()].filter(
        (line) => !deleteIds.has(line.id),
      );
      const lineIds: string[] = [];
      const serviceReferences: LineServiceReference[] = [];
      for (const entry of parsed.lines) {
        const existingSnapshot = entry.id
          ? (existingSnapshotsById.get(entry.id) ?? null)
          : null;
        await assertOrderAcceptsNewLine(order, existingSnapshot);
        await assertShippedOrderLineEditableAgainst(
          shippedQuantityByLine,
          existingSnapshot,
          entry,
          await dependencies.resolveAmountDecimalPlaces(
            resolveUpsertLineCurrencyCode(entry, existingSnapshot, order.currencyCode),
          ),
        );
        const upserted = await buildUpsertedOrderLineSnapshot(
          dependencies,
          {
            ...entry,
            organizationId: parsed.organizationId,
            tenantId: parsed.tenantId,
          },
          existingSnapshot,
          nextLines.length + 1,
        );
        serviceReferences.push(
          ...changedLineServiceReference(upserted, existingSnapshot?.serviceId),
        );
        nextLines = placeOrderLine(nextLines, upserted, entry.lineNumber ?? null);
        lineIds.push(upserted.id);
      }
      await assertLineServicesExistInScope(
        em,
        { tenantId: order.tenantId, organizationId: order.organizationId },
        serviceReferences,
      );

      if (!nextLines.length) {
        throw new CrudHttpError(409, {
          error: translate(
            "sales.documents.items.errorDeleteLast",
            "An order must contain at least one line item.",
          ),
        });
      }

      const sourceInputs = nextLines.map((line, index) => ({
        ...line,
        statusEntryId: line.statusEntryId ?? null,
        catalogSnapshot: line.catalogSnapshot ?? null,
        promotionSnapshot: line.promotionSnapshot ?? null,
        organizationId: order.organizationId,
        tenantId: order.tenantId,
        orderId: order.id,
        lineNumber: index + 1,
      }));
      const calcLines: SalesLineSnapshot[] = sourceInputs.map((line, index) =>
        createLineSnapshotFromInput(line, line.lineNumber ?? index + 1),
      );
      const adjustmentDrafts = adjustments.map(mapOrderAdjustmentToDraft);
      const salesCalculationService =
        ctx.container.resolve<SalesCalculationService>("salesCalculationService");
      const calculationContext = buildCalculationContext({
        tenantId: order.tenantId,
        organizationId: order.organizationId,
        currencyCode: order.currencyCode,
        shippingSnapshot: order.shippingMethodSnapshot,
        paymentSnapshot: order.paymentMethodSnapshot,
        shippingMethodId: order.shippingMethodId ?? null,
        paymentMethodId: order.paymentMethodId ?? null,
        shippingMethodCode: order.shippingMethodCode ?? null,
        paymentMethodCode: order.paymentMethodCode ?? null,
      });
      const calculation = await calculateDocumentTotalsInCurrency(salesCalculationService, {
        documentKind: "order",
        lines: calcLines,
        adjustments: adjustmentDrafts,
        context: calculationContext,
        existingTotals: resolveExistingPaymentTotals(order),
        totalsMode,
        suppliedTotals,
      });
      await applyOrderLineResults({
        em,
        order,
        calculation,
        sourceLines: sourceInputs,
        existingLines,
        omnibusContext: ctx,
        replaySnapshots: readOmnibusReplaySnapshots(ctx),
      });
      applyOrderTotals(order, calculation.totals, calculation.lines.length);
      if (input.orderChanges) {
        const { expectedDeliveryAt, noteAdditions } = bulkOrderChangesSchema.parse(input.orderChanges);
        if (expectedDeliveryAt) order.expectedDeliveryAt = expectedDeliveryAt;
        if (noteAdditions.length) {
          order.comments = z.string().max(4000).parse([order.comments, ...noteAdditions].filter(Boolean).join("\n"));
        }
      }
      return { result: { orderId: order.id, lineIds }, calculation };
    });
  },
  captureAfter: async (_input, result, ctx) =>
    captureLockedOrderGraphAfter(ctx, result, result.orderId),
  buildLog: async ({ result, snapshots }) => {
    const before = resolveLockedOrderGraphBefore(result, snapshots.before);
    const after = snapshots.after as OrderGraphSnapshot | undefined;
    if (!after) return null;
    const { translate } = await resolveTranslations();
    return {
      actionLabel: translate(
        "sales.audit.orders.lines.upsert_many",
        "Update order lines",
      ),
      resourceKind: "sales.order",
      resourceId: result.orderId,
      tenantId: after.order.tenantId,
      organizationId: after.order.organizationId,
      snapshotBefore: before ?? null,
      snapshotAfter: after,
      payload: {
        undo: { before, after, lineIds: result.lineIds } satisfies OrderLineBulkUndoPayload,
      },
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<OrderLineBulkUndoPayload>(logEntry);
    const before = payload?.before;
    if (!before) return;
    // Same path as every other order-graph undo: it locks the order, refuses
    // with 409 when the graph moved since the batch ran — a payment, shipment
    // or note recorded afterwards would otherwise be hard-deleted by the
    // restore (#6462, #6833) — restores inside one transaction, and refreshes
    // the query index.
    await undoOrderGraph(ctx, before, payload?.after);
  },
  redo: async ({ input, ctx, logEntry }) => {
    const payload = extractUndoPayload<OrderLineBulkUndoPayload>(logEntry);
    if (!payload?.before || !payload.after) {
      throw badRequest("[internal] sales line redo snapshot unavailable");
    }
    const previousIds = new Set(payload.before.lines.map((line) => line.id));
    const created = await normalizeLoggedOmnibusLines(ctx, payload.after.order, payload.after.lines.filter((line) => !previousIds.has(line.id)));
    const replayCtx: OmnibusReplayContext = {
      ...ctx,
      [omnibusReplaySnapshots]: new Map(created.map((line) => [line.id, snapshotForReplay(line)])),
    };
    const body = input.body ?? {};
    const originalLines = Array.isArray(body.lines) ? body.lines : [];
    let lineIds = payload.lineIds;
    if (!lineIds) {
      const parsed = orderLineBulkUpsertSchema.parse(body);
      const deleteIds = new Set(parsed.deleteIds);
      let projectedLines = payload.before.lines
        .filter((line) => !deleteIds.has(line.id))
        .sort((left, right) => left.lineNumber - right.lineNumber);
      const snapshotsById = new Map(payload.after.lines.map((line) => [line.id, line]));
      let createdIndex = 0;
      const provisionalIds = parsed.lines.map((entry) => {
        const line = entry.id ? snapshotsById.get(entry.id) : created[createdIndex++];
        if (!line) throw badRequest("[internal] sales line redo snapshot unavailable");
        projectedLines = placeOrderLine(projectedLines, line, entry.lineNumber ?? null);
        return line.id;
      });
      const finalLines = [...payload.after.lines].sort((left, right) => left.lineNumber - right.lineNumber);
      const finalIds = new Map(projectedLines.map((line, index) => [line.id, finalLines[index]?.id]));
      lineIds = provisionalIds.map((id) => {
        const originalId = previousIds.has(id) ? id : finalIds.get(id);
        if (!originalId) throw badRequest("[internal] sales line redo id unavailable");
        return originalId;
      });
    }
    if (lineIds.length !== originalLines.length) throw badRequest("[internal] sales line redo line count mismatch");
    const lines = originalLines.map((line, index) => ({ ...line, id: lineIds[index] }));
    return orderLineBulkUpsertCommand.execute(replayLineInput(input, { ...body, lines }), replayCtx);
  },
};

const quoteLineUpsertCommand: CommandHandler<
  { body?: Record<string, unknown>; query?: Record<string, unknown> },
  { quoteId: string; lineId: string }
> = {
  id: "sales.quotes.lines.upsert",
  replayAuthorization: { features: ["sales.quotes.manage"] },
  async prepare(input) {
    return markLockedGraphWrite(input);
  },
  async execute(input, ctx) {
    const rawBody = (input?.body as Record<string, unknown> | undefined) ?? {};
    const parsed = withExactAmounts(
      parseQuoteLineUpsert(rawBody),
      rawBody,
      LINE_EXACT_AMOUNT_FIELDS,
    );
    await assertAmountsModeUnsupportedOnQuote([parsed]);
    return writeLockedQuoteGraph(input, ctx, parsed.quoteId, await translateQuoteNotFound(), async (em, quote) => {
      const [existingLines, adjustments] = await Promise.all([
        em.find(SalesQuoteLine, { quote }, { orderBy: { lineNumber: "asc" } }),
        em.find(
          SalesQuoteAdjustment,
          { quote },
          { orderBy: { position: "asc" } },
        ),
      ]);
      const lineSnapshots = existingLines.map(mapQuoteLineEntityToSnapshot);
      const existingSnapshot = parsed.id
        ? (lineSnapshots.find((line) => line.id === parsed.id) ?? null)
        : null;
      if (parsed.id && !existingSnapshot) quoteLineUpsertSchema.parse(rawBody);
      const priceMode =
        parsed.priceMode === "gross"
          ? "gross"
          : parsed.priceMode === "net"
            ? "net"
            : null;
      let taxRate = parsed.taxRate ?? existingSnapshot?.taxRate ?? null;
      let unitPriceExactFromTax: { net?: string; gross?: string } | null = null;
      const lineAmountDecimalPlaces = await resolveCurrencyAmountDecimalPlaces(ctx.container, {
        code: parsed.currencyCode ?? existingSnapshot?.currencyCode ?? quote.currencyCode,
        tenantId: parsed.tenantId,
        organizationId: parsed.organizationId,
      });
      const resolvedUnitPrices = resolveUpsertLineUnitPrices(
        parsed,
        existingSnapshot,
        lineAmountDecimalPlaces,
      );
      const derivationMode = resolvedUnitPrices.derivationMode;
      let unitPriceNet = resolvedUnitPrices.unitPriceNet;
      let unitPriceGross = resolvedUnitPrices.unitPriceGross;
      let netFollowsGross = false;
      if (derivationMode && (unitPriceNet === null || unitPriceGross === null)) {
        let taxService: TaxCalculationService | null = null;
        try {
          taxService = ctx.container.resolve(
            "taxCalculationService",
          ) as TaxCalculationService;
        } catch {
          taxService = null;
        }
        if (taxService) {
          const taxAmountInput =
            derivationMode === "gross"
              ? (unitPriceGross ?? unitPriceNet ?? 0)
              : (unitPriceNet ?? unitPriceGross ?? 0);
          const taxResult = await taxService.calculateUnitAmounts({
            amount: taxAmountInput,
            amountExact: exactFor(
              taxAmountInput,
              parsed.unitPriceGrossExact,
              parsed.unitPriceNetExact,
              existingSnapshot?.unitPriceGrossExact,
              existingSnapshot?.unitPriceNetExact,
            ),
            amountDecimalPlaces: lineAmountDecimalPlaces,
            mode: derivationMode,
            organizationId: parsed.organizationId,
            tenantId: parsed.tenantId,
            taxRateId: parsed.taxRateId ?? undefined,
            taxRate: taxRate ?? undefined,
          });
          const netMissing = unitPriceNet === null;
          unitPriceNet = unitPriceNet ?? taxResult.netAmount;
          unitPriceGross = unitPriceGross ?? taxResult.grossAmount;
          unitPriceExactFromTax = { net: taxResult.netAmountExact, gross: taxResult.grossAmountExact };
          taxRate = taxResult.taxRate ?? taxRate;
          netFollowsGross =
            netMissing &&
            isRoundedNetOfGross(
              exactFor(unitPriceNet, unitPriceExactFromTax.net),
              exactFor(
                unitPriceGross,
                parsed.unitPriceGrossExact,
                existingSnapshot?.unitPriceGrossExact,
              ),
              taxRate,
              lineAmountDecimalPlaces,
            );
        }
      }
      const metadata =
        typeof parsed.metadata === "object" && parsed.metadata
          ? { ...parsed.metadata }
          : existingSnapshot?.metadata
            ? cloneJson(existingSnapshot.metadata)
            : {};
      if (parsed.priceId) metadata.priceId = parsed.priceId;
      if (priceMode) metadata.priceMode = priceMode;

      const statusEntryId =
        parsed.statusEntryId ?? (existingSnapshot as any)?.statusEntryId ?? null;
      const lineId = parsed.id ?? existingSnapshot?.id ?? randomUUID();
      const lineUomPrices = () => {
        const netExactCandidates = [
          parsed.unitPriceNetExact,
          existingSnapshot?.unitPriceNetExact,
          unitPriceExactFromTax?.net,
        ];
        return {
          unitPriceNet: unitPriceNet ?? 0,
          unitPriceNetExact: exactFor(unitPriceNet ?? 0, ...netExactCandidates),
          unitPriceGross: unitPriceGross ?? unitPriceNet ?? 0,
          unitPriceGrossExact: exactFor(
            unitPriceGross ?? unitPriceNet ?? 0,
            parsed.unitPriceGrossExact,
            existingSnapshot?.unitPriceGrossExact,
            unitPriceExactFromTax?.gross,
            ...netExactCandidates,
          ),
        };
      };
      const uomResolver = createUomResolver(ctx.container);
      const normalizedFirstPass = await normalizeWithCarriedUnitFallback(
        buildLineUomInput(parsed, existingSnapshot),
        isCarriedOverLineUnit(parsed, existingSnapshot),
        (candidate) =>
          normalizeLineUom({
            em,
            resolver: uomResolver,
            organizationId: quote.organizationId,
            tenantId: quote.tenantId,
            amountDecimalPlaces: lineAmountDecimalPlaces,
            line: { ...candidate, ...lineUomPrices() },
          }),
      );
      const lineUomInput = normalizedFirstPass.lineUomInput;
      let normalizedUom = normalizedFirstPass.result;
      const convertedPrices: ReturnType<typeof convertLineUnitPricesOnUnitChange> =
        canConvertLineUnitPrices(parsed, lineUomInput, existingSnapshot)
          ? convertLineUnitPricesOnUnitChange({
              existingSnapshot,
              nextQuantityUnit: normalizedUom.quantityUnit,
              nextUomSnapshot: normalizedUom.uomSnapshot,
              unitPriceNet,
              unitPriceNetExact: exactFor(
                unitPriceNet,
                parsed.unitPriceNetExact,
                existingSnapshot?.unitPriceNetExact,
                unitPriceExactFromTax?.net,
              ),
              unitPriceGross,
              unitPriceGrossExact: exactFor(
                unitPriceGross,
                parsed.unitPriceGrossExact,
                existingSnapshot?.unitPriceGrossExact,
                unitPriceExactFromTax?.gross,
              ),
              amountDecimalPlaces: lineAmountDecimalPlaces,
            })
          : { unitPriceNet, unitPriceGross, didConvert: false };
      if (convertedPrices.didConvert) {
        netFollowsGross = false;
        unitPriceNet = convertedPrices.unitPriceNet;
        unitPriceGross = convertedPrices.unitPriceGross;
        unitPriceExactFromTax = {
          net: convertedPrices.unitPriceNetExact ?? undefined,
          gross: convertedPrices.unitPriceGrossExact ?? undefined,
        };
        normalizedUom = await normalizeLineUom({
          em,
          resolver: uomResolver,
          organizationId: quote.organizationId,
          tenantId: quote.tenantId,
          amountDecimalPlaces: lineAmountDecimalPlaces,
          line: { ...lineUomInput, ...lineUomPrices() },
        });
      }
      const snapshotUnitNet = netFollowsGross
        ? null
        : (unitPriceNet ?? (unitPriceGross === null ? 0 : null));
      const updatedSnapshot: SalesLineSnapshot & {
        statusEntryId?: string | null;
        catalogSnapshot?: Record<string, unknown> | null;
        promotionSnapshot?: Record<string, unknown> | null;
      } = {
        id: lineId,
        lineNumber:
          parsed.lineNumber ??
          existingSnapshot?.lineNumber ??
          lineSnapshots.length + 1,
        kind: parsed.kind ?? existingSnapshot?.kind ?? "product",
        productId: parsed.productId !== undefined ? parsed.productId : (existingSnapshot?.productId ?? null),
        productVariantId:
          parsed.productVariantId !== undefined ? parsed.productVariantId : (existingSnapshot?.productVariantId ?? null),
        serviceId: parsed.serviceId !== undefined ? parsed.serviceId : (existingSnapshot?.serviceId ?? null),
        name: parsed.name ?? existingSnapshot?.name ?? null,
        description: parsed.description ?? existingSnapshot?.description ?? null,
        comment: parsed.comment ?? existingSnapshot?.comment ?? null,
        quantity: normalizedUom.quantity,
        quantityUnit: normalizedUom.quantityUnit,
        normalizedQuantity: normalizedUom.normalizedQuantity,
        normalizedUnit: normalizedUom.normalizedUnit,
        uomSnapshot: normalizedUom.uomSnapshot
          ? cloneJson(normalizedUom.uomSnapshot)
          : null,
        currencyCode:
          parsed.currencyCode ??
          existingSnapshot?.currencyCode ??
          quote.currencyCode,
        unitPriceNet: snapshotUnitNet,
        unitPriceNetExact: exactFor(
          snapshotUnitNet,
          parsed.unitPriceNetExact,
          existingSnapshot?.unitPriceNetExact,
          unitPriceExactFromTax?.net,
        ),
        unitPriceGross: unitPriceGross ?? (unitPriceNet === null ? 0 : null),
        unitPriceGrossExact: exactFor(
          unitPriceGross ?? (unitPriceNet === null ? 0 : null),
          parsed.unitPriceGrossExact,
          existingSnapshot?.unitPriceGrossExact,
          unitPriceExactFromTax?.gross,
          parsed.unitPriceNetExact,
          existingSnapshot?.unitPriceNetExact,
        ),
        ...resolveUpsertDiscountFields(
          parsed.discountAmount,
          parsed.discountAmountBasis,
          existingSnapshot,
          parsed.discountAmountExact,
        ),
        discountPercent:
          parsed.discountPercent ?? existingSnapshot?.discountPercent ?? 0,
        taxRate: taxRate ?? 0,
        totalNetAmount:
          parsed.totalNetAmount ?? existingSnapshot?.totalNetAmount ?? null,
        totalNetAmountExact:
          parsed.totalNetAmount !== undefined && parsed.totalNetAmount !== null
            ? parsed.totalNetAmountExact
            : (existingSnapshot?.totalNetAmountExact ?? null),
        ...resolveUpsertTotalsOrigin(parsed.totalNetAmount, existingSnapshot),
        configuration:
          parsed.configuration ?? existingSnapshot?.configuration ?? null,
        promotionCode:
          parsed.promotionCode ?? existingSnapshot?.promotionCode ?? null,
        metadata,
        customFieldSetId:
          parsed.customFieldSetId ?? existingSnapshot?.customFieldSetId ?? null,
        customFields:
          parsed.customFields && typeof parsed.customFields === "object"
            ? cloneJson(parsed.customFields)
            : ((existingSnapshot as any)?.customFields ?? null),
      };
      Object.assign(
        updatedSnapshot,
        resolveUpsertCalculatedAmounts(parsed, updatedSnapshot, existingSnapshot, lineAmountDecimalPlaces),
      );
      (updatedSnapshot as any).statusEntryId = statusEntryId;
      (updatedSnapshot as any).catalogSnapshot =
        parsed.catalogSnapshot !== undefined
          ? parsed.catalogSnapshot
          : ((existingSnapshot as any)?.catalogSnapshot ?? null);
      (updatedSnapshot as any).promotionSnapshot =
        parsed.promotionSnapshot ??
        (existingSnapshot as any)?.promotionSnapshot ??
        null;
      await assertLineReferencesConsistent(updatedSnapshot, updatedSnapshot.lineNumber ?? 1);
      await assertLineServicesExistInScope(
        em,
        { tenantId: quote.tenantId, organizationId: quote.organizationId },
        changedLineServiceReference(updatedSnapshot, existingSnapshot?.serviceId),
      );

      const mergedLines = parsed.id && !readOmnibusReplaySnapshots(ctx)?.has(parsed.id)
        ? lineSnapshots.map((line) =>
            line.id === parsed.id ? updatedSnapshot : line,
          )
        : [...lineSnapshots, updatedSnapshot];
      const nextLines = resequenceLinesForUpsert(
        mergedLines,
        lineId,
        parsed.lineNumber ?? null,
        existingSnapshot?.lineNumber ?? null,
      );

      const sourceInputs = nextLines.map((line, index) => ({
        ...line,
        statusEntryId: (line as any).statusEntryId ?? null,
        catalogSnapshot: (line as any).catalogSnapshot ?? null,
        promotionSnapshot: (line as any).promotionSnapshot ?? null,
        organizationId: quote.organizationId,
        tenantId: quote.tenantId,
        quoteId: quote.id,
        lineNumber: line.lineNumber ?? index + 1,
      }));
      const calcLines: SalesLineSnapshot[] = sourceInputs.map((line, index) =>
        createLineSnapshotFromInput(line, line.lineNumber ?? index + 1),
      );
      const adjustmentDrafts = adjustments.map(mapQuoteAdjustmentToDraft);
      const salesCalculationService =
        ctx.container.resolve<SalesCalculationService>("salesCalculationService");
      const calculationContext = buildCalculationContext({
        tenantId: quote.tenantId,
        organizationId: quote.organizationId,
        currencyCode: quote.currencyCode,
        shippingSnapshot: quote.shippingMethodSnapshot,
        paymentSnapshot: quote.paymentMethodSnapshot,
        shippingMethodId: quote.shippingMethodId ?? null,
        paymentMethodId: quote.paymentMethodId ?? null,
        shippingMethodCode: quote.shippingMethodCode ?? null,
        paymentMethodCode: quote.paymentMethodCode ?? null,
      });
      const calculation = await calculateDocumentTotalsInCurrency(salesCalculationService, {
        documentKind: "quote",
        lines: calcLines,
        adjustments: adjustmentDrafts,
        context: calculationContext,
      });
      await applyQuoteLineResults({
        em,
        quote,
        calculation,
        sourceLines: sourceInputs,
        existingLines,
        omnibusContext: ctx,
        replaySnapshots: readOmnibusReplaySnapshots(ctx),
      });
      applyQuoteTotals(quote, calculation.totals, calculation.lines.length);
      await invalidateSentQuoteAcceptance(em, quote);
      quote.updatedAt = new Date();
      return { result: { quoteId: quote.id, lineId }, calculation };
    });
  },
  captureAfter: async (_input, result, ctx) =>
    captureLockedQuoteGraphAfter(ctx, result, result.quoteId),
  buildLog: async ({ result, snapshots }) => {
    const before = resolveLockedQuoteGraphBefore(result, snapshots.before);
    const after = snapshots.after as QuoteGraphSnapshot | undefined;
    if (!after) return null;
    const { translate } = await resolveTranslations();
    return {
      actionLabel: translate(
        "sales.audit.quotes.lines.upsert",
        "Upsert quote line",
      ),
      resourceKind: "sales.quote",
      resourceId: result.quoteId,
      tenantId: after.quote.tenantId,
      organizationId: after.quote.organizationId,
      snapshotBefore: before ?? null,
      snapshotAfter: after,
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<QuoteUndoPayload>(logEntry);
    const before = payload?.before;
    if (!before) return;
    await undoQuoteGraph(ctx, before, payload?.after);
  },
  redo: async ({ input, ctx, logEntry }) => {
    const payload = extractUndoPayload<QuoteUndoPayload>(logEntry);
    if (!payload?.before || !payload.after) {
      throw badRequest("[internal] sales line redo snapshot unavailable");
    }
    const previousIds = new Set(payload.before.lines.map((line) => line.id));
    const created = await normalizeLoggedOmnibusLines(ctx, payload.after.quote, payload.after.lines.filter((line) => !previousIds.has(line.id)));
    const replayCtx: OmnibusReplayContext = {
      ...ctx,
      [omnibusReplaySnapshots]: new Map(created.map((line) => [line.id, snapshotForReplay(line)])),
    };
    const body = input.body ?? {};
    const lineId = typeof body.id === "string" ? body.id : created[0]?.id;
    if (!lineId) throw badRequest("[internal] sales line redo id unavailable");
    return quoteLineUpsertCommand.execute(replayLineInput(input, { ...body, id: lineId }), replayCtx);
  },
};

const quoteLineDeleteCommand: CommandHandler<
  { body?: Record<string, unknown>; query?: Record<string, unknown> },
  { quoteId: string; lineId: string }
> = {
  id: "sales.quotes.lines.delete",
  replayAuthorization: { features: ["sales.quotes.manage"] },
  async prepare(input) {
    return markLockedGraphWrite(input);
  },
  async execute(input, ctx) {
    const parsed = quoteLineDeleteSchema.parse(
      (input?.body as Record<string, unknown> | undefined) ?? {},
    );
    return writeLockedQuoteGraph(input, ctx, parsed.quoteId, await translateQuoteNotFound(), async (em, quote) => {
      const existingLines = await em.find(
        SalesQuoteLine,
        { quote },
        { orderBy: { lineNumber: "asc" } },
      );
      const adjustments = await em.find(
        SalesQuoteAdjustment,
        { quote },
        { orderBy: { position: "asc" } },
      );
      const filtered = existingLines.filter((line) => line.id !== parsed.id);
      if (filtered.length === existingLines.length) {
        throw notFound("Quote line not found");
      }
      const sourceInputs = filtered.map((line, index) => ({
        ...mapQuoteLineEntityToSnapshot(line),
        statusEntryId: line.statusEntryId ?? null,
        catalogSnapshot: line.catalogSnapshot
          ? cloneJson(line.catalogSnapshot)
          : null,
        promotionSnapshot: line.promotionSnapshot
          ? cloneJson(line.promotionSnapshot)
          : null,
        organizationId: quote.organizationId,
        tenantId: quote.tenantId,
        quoteId: quote.id,
        lineNumber: index + 1,
      }));
      const calcLines = sourceInputs.map((line, index) =>
        createLineSnapshotFromInput(line, line.lineNumber ?? index + 1),
      );
      const adjustmentDrafts = adjustments.map(mapQuoteAdjustmentToDraft);
      const salesCalculationService =
        ctx.container.resolve<SalesCalculationService>("salesCalculationService");
      const calculationContext = buildCalculationContext({
        tenantId: quote.tenantId,
        organizationId: quote.organizationId,
        currencyCode: quote.currencyCode,
        shippingSnapshot: quote.shippingMethodSnapshot,
        paymentSnapshot: quote.paymentMethodSnapshot,
        shippingMethodId: quote.shippingMethodId ?? null,
        paymentMethodId: quote.paymentMethodId ?? null,
        shippingMethodCode: quote.shippingMethodCode ?? null,
        paymentMethodCode: quote.paymentMethodCode ?? null,
      });
      const calculation = await calculateDocumentTotalsInCurrency(salesCalculationService, {
        documentKind: "quote",
        lines: calcLines,
        adjustments: adjustmentDrafts,
        context: calculationContext,
      });
      await applyQuoteLineResults({
        em,
        quote,
        calculation,
        sourceLines: sourceInputs,
        existingLines,
      });
      applyQuoteTotals(quote, calculation.totals, calculation.lines.length);
      await invalidateSentQuoteAcceptance(em, quote);
      quote.updatedAt = new Date();
      return { result: { quoteId: quote.id, lineId: parsed.id }, calculation };
    });
  },
  captureAfter: async (_input, result, ctx) =>
    captureLockedQuoteGraphAfter(ctx, result, result.quoteId),
  buildLog: async ({ result, snapshots }) => {
    const before = resolveLockedQuoteGraphBefore(result, snapshots.before);
    const after = snapshots.after as QuoteGraphSnapshot | undefined;
    if (!after) return null;
    const { translate } = await resolveTranslations();
    return {
      actionLabel: translate(
        "sales.audit.quotes.lines.delete",
        "Delete quote line",
      ),
      resourceKind: "sales.quote",
      resourceId: result.quoteId,
      tenantId: after.quote.tenantId,
      organizationId: after.quote.organizationId,
      snapshotBefore: before ?? null,
      snapshotAfter: after,
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<QuoteUndoPayload>(logEntry);
    const before = payload?.before;
    if (!before) return;
    await undoQuoteGraph(ctx, before, payload?.after);
  },
};

const orderAdjustmentUpsertCommand: CommandHandler<
  { body?: Record<string, unknown>; query?: Record<string, unknown> },
  { orderId: string; adjustmentId: string }
> = {
  id: "sales.orders.adjustments.upsert",
  replayAuthorization: { features: ["sales.orders.manage"] },
  async prepare(input) {
    return markLockedGraphWrite(input);
  },
  async execute(input, ctx) {
    const parsed = withExactAmounts(
      orderAdjustmentUpsertSchema.parse(
        (input?.body as Record<string, unknown> | undefined) ?? {},
      ),
      input?.body,
      ADJUSTMENT_EXACT_AMOUNT_FIELDS,
    );
    return writeLockedOrderGraph(input, ctx, parsed.orderId, await translateOrderNotFound(), async (em, order) => {
      await assertOrderRecurrenceUnlocked(em, order);
      if (isExternalAmountsMode(order.totalsMode ?? "computed")) await refuseOnExternalOrder();
      if (parsed.scope === "line") {
        throw new CrudHttpError(400, {
          error: "Line-scoped adjustments are not supported yet.",
        });
      }

      const [existingLines, existingAdjustments] = await Promise.all([
        em.find(SalesOrderLine, { order }, { orderBy: { lineNumber: "asc" } }),
        em.find(
          SalesOrderAdjustment,
          { order },
          { orderBy: { position: "asc" } },
        ),
      ]);
      const lineSnapshots = existingLines.map(mapOrderLineEntityToSnapshot);
      const adjustmentDrafts = existingAdjustments.map(mapOrderAdjustmentToDraft);
      const existingSnapshot = parsed.id
        ? (adjustmentDrafts.find((adj) => adj.id === parsed.id) ?? null)
        : null;
      const adjustmentId = parsed.id ?? existingSnapshot?.id ?? randomUUID();
      const calculatorKey =
        parsed.calculatorKey ?? existingSnapshot?.calculatorKey ?? null;
      let metadata = sanitizeProviderAdjustmentMetadata(
        calculatorKey,
        typeof parsed.metadata === "object" && parsed.metadata
          ? cloneJson(parsed.metadata)
          : existingSnapshot?.metadata
            ? cloneJson(existingSnapshot.metadata)
            : null,
      );
      if (
        parsed.id &&
        calculatorKey &&
        (calculatorKey.startsWith("shipping-provider:") ||
          calculatorKey.startsWith("payment-provider:"))
      ) {
        metadata = { ...(metadata ?? {}), manualOverride: true };
      }
      let nextAdjustments = parsed.id
        ? adjustmentDrafts.map((adj) =>
            adj.id === parsed.id
              ? {
                  ...adj,
                  id: adjustmentId,
                  scope: parsed.scope ?? adj.scope ?? "order",
                  kind: parsed.kind ?? adj.kind ?? "custom",
                  code: parsed.code ?? adj.code ?? null,
                  label: parsed.label ?? adj.label ?? null,
                  calculatorKey:
                    parsed.calculatorKey ?? adj.calculatorKey ?? null,
                  promotionId: parsed.promotionId ?? adj.promotionId ?? null,
                  rate: parsed.rate ?? adj.rate ?? null,
                  amountNet: parsed.amountNet ?? adj.amountNet ?? null,
                  amountNetExact:
                    parsed.amountNet !== undefined && parsed.amountNet !== null
                      ? parsed.amountNetExact
                      : (adj.amountNetExact ?? null),
                  amountGross: parsed.amountGross ?? adj.amountGross ?? null,
                  amountGrossExact:
                    parsed.amountGross !== undefined && parsed.amountGross !== null
                      ? parsed.amountGrossExact
                      : (adj.amountGrossExact ?? null),
                  currencyCode:
                    parsed.currencyCode ?? adj.currencyCode ?? order.currencyCode,
                  metadata,
                  customFields:
                    parsed.customFields !== undefined
                      ? parsed.customFields
                      : ((adj as any).customFields ?? null),
                  position:
                    parsed.position ?? adj.position ?? adjustmentDrafts.length,
                }
              : adj,
          )
        : [
            ...adjustmentDrafts,
            {
              id: adjustmentId,
              scope: parsed.scope ?? "order",
              kind: parsed.kind ?? "custom",
              code: parsed.code ?? null,
              label: parsed.label ?? null,
              calculatorKey: parsed.calculatorKey ?? null,
              promotionId: parsed.promotionId ?? null,
              rate: parsed.rate ?? null,
              amountNet: parsed.amountNet ?? null,
              amountNetExact: parsed.amountNetExact ?? null,
              amountGross: parsed.amountGross ?? null,
              amountGrossExact: parsed.amountGrossExact ?? null,
              currencyCode: parsed.currencyCode ?? order.currencyCode,
              metadata,
              customFields: parsed.customFields ?? null,
              position: parsed.position ?? adjustmentDrafts.length,
            },
          ];

      nextAdjustments = nextAdjustments
        .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
        .map((adj, index) => ({ ...adj, position: adj.position ?? index }));

      const sourceLines = lineSnapshots.map((line, index) => ({
        ...line,
        statusEntryId: (line as any).statusEntryId ?? null,
        catalogSnapshot: (line as any).catalogSnapshot ?? null,
        promotionSnapshot: (line as any).promotionSnapshot ?? null,
        organizationId: order.organizationId,
        tenantId: order.tenantId,
        orderId: order.id,
        lineNumber: line.lineNumber ?? index + 1,
      }));
      const calcLines = sourceLines.map((line, index) =>
        createLineSnapshotFromInput(line, line.lineNumber ?? index + 1),
      );
      const salesCalculationService =
        ctx.container.resolve<SalesCalculationService>("salesCalculationService");
      const calculationContext = buildCalculationContext({
        tenantId: order.tenantId,
        organizationId: order.organizationId,
        currencyCode: order.currencyCode,
        shippingSnapshot: order.shippingMethodSnapshot,
        paymentSnapshot: order.paymentMethodSnapshot,
        shippingMethodId: order.shippingMethodId ?? null,
        paymentMethodId: order.paymentMethodId ?? null,
        shippingMethodCode: order.shippingMethodCode ?? null,
        paymentMethodCode: order.paymentMethodCode ?? null,
      });
      const effectiveAdjustment = nextAdjustments.find(
        (adj) => adj.id === adjustmentId,
      );
      if (effectiveAdjustment?.kind === "return") {
        const baselineAdjustments = nextAdjustments.filter(
          (adj) => adj.id !== adjustmentId,
        );
        const baselineCalculation =
          await calculateDocumentTotalsInCurrency(salesCalculationService, {
            documentKind: "order",
            lines: calcLines,
            adjustments: baselineAdjustments,
            context: calculationContext,
            existingTotals: resolveExistingPaymentTotals(order),
          });
        const issues = validateReturnAdjustmentWithinRemaining({
          kind: "return",
          amountNet:
            effectiveAdjustment.amountNet ?? effectiveAdjustment.amountGross ?? 0,
          amountNetExact:
            effectiveAdjustment.amountNet !== null && effectiveAdjustment.amountNet !== undefined
              ? effectiveAdjustment.amountNetExact
              : effectiveAdjustment.amountGrossExact,
          amountGross:
            effectiveAdjustment.amountGross ?? effectiveAdjustment.amountNet ?? 0,
          amountGrossExact:
            effectiveAdjustment.amountGross !== null && effectiveAdjustment.amountGross !== undefined
              ? effectiveAdjustment.amountGrossExact
              : effectiveAdjustment.amountNetExact,
          remainingNet: Number(
            baselineCalculation.totals?.grandTotalNetAmount ?? 0,
          ),
          remainingNetExact: baselineCalculation.totals?.grandTotalNetAmountExact,
          remainingGross: Number(
            baselineCalculation.totals?.grandTotalGrossAmount ?? 0,
          ),
          remainingGrossExact: baselineCalculation.totals?.grandTotalGrossAmountExact,
          amountDecimalPlaces: await resolveCurrencyAmountDecimalPlaces(ctx.container, {
            code: calculationContext.currencyCode,
            tenantId: calculationContext.tenantId,
            organizationId: calculationContext.organizationId,
          }),
        });
        if (issues.length > 0) {
          const { translate } = await resolveTranslations();
          const grossIssue = issues.find((issue) => issue.path === "amountGross");
          const netIssue = issues.find((issue) => issue.path === "amountNet");
          const fieldErrors: Record<string, string> = {};
          if (grossIssue) {
            fieldErrors.amountGross = translate(
              "sales.adjustments.error.returnExceedsRemainingGrandTotalGross",
              RETURN_ADJUSTMENT_EXCEEDS_REMAINING_GROSS_MESSAGE,
            );
          }
          if (netIssue) {
            fieldErrors.amountNet = translate(
              "sales.adjustments.error.returnExceedsRemainingGrandTotalNet",
              RETURN_ADJUSTMENT_EXCEEDS_REMAINING_NET_MESSAGE,
            );
          }
          throw new CrudHttpError(400, {
            error:
              fieldErrors.amountGross ??
              fieldErrors.amountNet ??
              translate(
                "sales.adjustments.error.returnExceedsRemainingGrandTotalGross",
                RETURN_ADJUSTMENT_EXCEEDS_REMAINING_GROSS_MESSAGE,
              ),
            fieldErrors,
          });
        }
      }
      const calculation = await calculateDocumentTotalsInCurrency(salesCalculationService, {
        documentKind: "order",
        lines: calcLines,
        adjustments: nextAdjustments,
        context: calculationContext,
        existingTotals: resolveExistingPaymentTotals(order),
      });
      const adjustmentInputs = nextAdjustments.map((adj, index) => ({
        organizationId: order.organizationId,
        tenantId: order.tenantId,
        orderId: order.id,
        scope: adj.scope ?? "order",
        kind: adj.kind ?? "custom",
        code: adj.code ?? undefined,
        label: adj.label ?? undefined,
        calculatorKey: adj.calculatorKey ?? undefined,
        promotionId: adj.promotionId ?? undefined,
        rate: adj.rate ?? undefined,
        amountNet: adj.amountNet ?? undefined,
        amountGross: adj.amountGross ?? undefined,
        currencyCode: adj.currencyCode ?? order.currencyCode,
        metadata: adj.metadata ?? undefined,
        customFields: (adj as any).customFields ?? undefined,
        position: adj.position ?? index,
      }));
      await replaceOrderAdjustments(em, order, calculation, adjustmentInputs);
      applyOrderTotals(order, calculation.totals, calculation.lines.length);
      order.updatedAt = new Date();
      return { result: { orderId: order.id, adjustmentId }, calculation };
    });
  },
  captureAfter: async (_input, result, ctx) =>
    captureLockedOrderGraphAfter(ctx, result, result.orderId),
  buildLog: async ({ input, snapshots, result }) => {
    const before = resolveLockedOrderGraphBefore(result, snapshots.before);
    const after = snapshots.after as OrderGraphSnapshot | undefined;
    if (!after) return null;
    const { translate } = await resolveTranslations();
    return {
      actionLabel: translate(
        "sales.audit.orders.adjustments.upsert",
        "Upsert order adjustment",
      ),
      resourceKind: "sales.order",
      resourceId: result.orderId,
      tenantId: after.order.tenantId,
      organizationId: after.order.organizationId,
      snapshotBefore: before ?? null,
      snapshotAfter: after,
      redoInput: sanitizeDocumentCommandInput(input),
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<OrderUndoPayload>(logEntry);
    const before = payload?.before;
    if (!before) return;
    await undoOrderGraph(ctx, before, payload?.after);
  },
};

const orderAdjustmentDeleteCommand: CommandHandler<
  { body?: Record<string, unknown>; query?: Record<string, unknown> },
  { orderId: string; adjustmentId: string }
> = {
  id: "sales.orders.adjustments.delete",
  replayAuthorization: { features: ["sales.orders.manage"] },
  async prepare(input) {
    return markLockedGraphWrite(input);
  },
  async execute(input, ctx) {
    const parsed = orderAdjustmentDeleteSchema.parse(
      (input?.body as Record<string, unknown> | undefined) ?? {},
    );
    return writeLockedOrderGraph(input, ctx, parsed.orderId, await translateOrderNotFound(), async (em, order) => {
      await assertOrderRecurrenceUnlocked(em, order);
      if (isExternalAmountsMode(order.totalsMode ?? "computed")) await refuseOnExternalOrder();
      const [existingLines, adjustments] = await Promise.all([
        em.find(SalesOrderLine, { order }, { orderBy: { lineNumber: "asc" } }),
        em.find(
          SalesOrderAdjustment,
          { order },
          { orderBy: { position: "asc" } },
        ),
      ]);
      const filtered = adjustments.filter((adj) => adj.id !== parsed.id);
      if (filtered.length === adjustments.length) {
        throw notFound("Adjustment not found");
      }
      const lineSnapshots = existingLines.map(mapOrderLineEntityToSnapshot);
      const calcLines = lineSnapshots.map((line, index) =>
        createLineSnapshotFromInput(
          {
            ...line,
            organizationId: order.organizationId,
            tenantId: order.tenantId,
            orderId: order.id,
            lineNumber: line.lineNumber ?? index + 1,
            statusEntryId: (line as any).statusEntryId ?? null,
            catalogSnapshot: (line as any).catalogSnapshot ?? null,
            promotionSnapshot: (line as any).promotionSnapshot ?? null,
          },
          line.lineNumber ?? index + 1,
        ),
      );
      const adjustmentDrafts = filtered.map(mapOrderAdjustmentToDraft);
      const salesCalculationService =
        ctx.container.resolve<SalesCalculationService>("salesCalculationService");
      const calculationContext = buildCalculationContext({
        tenantId: order.tenantId,
        organizationId: order.organizationId,
        currencyCode: order.currencyCode,
        shippingSnapshot: order.shippingMethodSnapshot,
        paymentSnapshot: order.paymentMethodSnapshot,
        shippingMethodId: order.shippingMethodId ?? null,
        paymentMethodId: order.paymentMethodId ?? null,
        shippingMethodCode: order.shippingMethodCode ?? null,
        paymentMethodCode: order.paymentMethodCode ?? null,
      });
      const calculation = await calculateDocumentTotalsInCurrency(salesCalculationService, {
        documentKind: "order",
        lines: calcLines,
        adjustments: adjustmentDrafts,
        context: calculationContext,
        existingTotals: resolveExistingPaymentTotals(order),
      });
      const adjustmentInputs = adjustmentDrafts.map((adj, index) => ({
        organizationId: order.organizationId,
        tenantId: order.tenantId,
        orderId: order.id,
        scope: adj.scope ?? "order",
        kind: adj.kind ?? "custom",
        code: adj.code ?? undefined,
        label: adj.label ?? undefined,
        calculatorKey: adj.calculatorKey ?? undefined,
        promotionId: adj.promotionId ?? undefined,
        rate: adj.rate ?? undefined,
        amountNet: adj.amountNet ?? undefined,
        amountGross: adj.amountGross ?? undefined,
        currencyCode: adj.currencyCode ?? order.currencyCode,
        metadata: adj.metadata ?? undefined,
        position: adj.position ?? index,
      }));
      await replaceOrderAdjustments(em, order, calculation, adjustmentInputs);
      applyOrderTotals(order, calculation.totals, calculation.lines.length);
      order.updatedAt = new Date();
      return { result: { orderId: order.id, adjustmentId: parsed.id }, calculation };
    });
  },
  captureAfter: async (_input, result, ctx) =>
    captureLockedOrderGraphAfter(ctx, result, result.orderId),
  buildLog: async ({ snapshots, result }) => {
    const before = resolveLockedOrderGraphBefore(result, snapshots.before);
    const after = snapshots.after as OrderGraphSnapshot | undefined;
    if (!after) return null;
    const { translate } = await resolveTranslations();
    return {
      actionLabel: translate(
        "sales.audit.orders.adjustments.delete",
        "Delete order adjustment",
      ),
      resourceKind: "sales.order",
      resourceId: result.orderId,
      tenantId: after.order.tenantId,
      organizationId: after.order.organizationId,
      snapshotBefore: before ?? null,
      snapshotAfter: after,
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<OrderUndoPayload>(logEntry);
    const before = payload?.before;
    if (!before) return;
    await undoOrderGraph(ctx, before, payload?.after);
  },
};

const quoteAdjustmentUpsertCommand: CommandHandler<
  { body?: Record<string, unknown>; query?: Record<string, unknown> },
  { quoteId: string; adjustmentId: string }
> = {
  id: "sales.quotes.adjustments.upsert",
  replayAuthorization: { features: ["sales.quotes.manage"] },
  async prepare(input) {
    return markLockedGraphWrite(input);
  },
  async execute(input, ctx) {
    const parsed = withExactAmounts(
      quoteAdjustmentUpsertSchema.parse(
        (input?.body as Record<string, unknown> | undefined) ?? {},
      ),
      input?.body,
      ADJUSTMENT_EXACT_AMOUNT_FIELDS,
    );
    return writeLockedQuoteGraph(input, ctx, parsed.quoteId, await translateQuoteNotFound(), async (em, quote) => {
      if (parsed.scope === "line") {
        throw new CrudHttpError(400, {
          error: "Line-scoped adjustments are not supported yet.",
        });
      }

      const [existingLines, existingAdjustments] = await Promise.all([
        em.find(SalesQuoteLine, { quote }, { orderBy: { lineNumber: "asc" } }),
        em.find(
          SalesQuoteAdjustment,
          { quote },
          { orderBy: { position: "asc" } },
        ),
      ]);
      const lineSnapshots = existingLines.map(mapQuoteLineEntityToSnapshot);
      const adjustmentDrafts = existingAdjustments.map(mapQuoteAdjustmentToDraft);
      const existingSnapshot = parsed.id
        ? (adjustmentDrafts.find((adj) => adj.id === parsed.id) ?? null)
        : null;
      const adjustmentId = parsed.id ?? existingSnapshot?.id ?? randomUUID();
      const calculatorKey =
        parsed.calculatorKey ?? existingSnapshot?.calculatorKey ?? null;
      let metadata = sanitizeProviderAdjustmentMetadata(
        calculatorKey,
        typeof parsed.metadata === "object" && parsed.metadata
          ? cloneJson(parsed.metadata)
          : existingSnapshot?.metadata
            ? cloneJson(existingSnapshot.metadata)
            : null,
      );
      if (
        parsed.id &&
        calculatorKey &&
        (calculatorKey.startsWith("shipping-provider:") ||
          calculatorKey.startsWith("payment-provider:"))
      ) {
        metadata = { ...(metadata ?? {}), manualOverride: true };
      }
      let nextAdjustments = parsed.id
        ? adjustmentDrafts.map((adj) =>
            adj.id === parsed.id
              ? {
                  ...adj,
                  id: adjustmentId,
                  scope: parsed.scope ?? adj.scope ?? "order",
                  kind: parsed.kind ?? adj.kind ?? "custom",
                  code: parsed.code ?? adj.code ?? null,
                  label: parsed.label ?? adj.label ?? null,
                  calculatorKey:
                    parsed.calculatorKey ?? adj.calculatorKey ?? null,
                  promotionId: parsed.promotionId ?? adj.promotionId ?? null,
                  rate: parsed.rate ?? adj.rate ?? null,
                  amountNet: parsed.amountNet ?? adj.amountNet ?? null,
                  amountNetExact:
                    parsed.amountNet !== undefined && parsed.amountNet !== null
                      ? parsed.amountNetExact
                      : (adj.amountNetExact ?? null),
                  amountGross: parsed.amountGross ?? adj.amountGross ?? null,
                  amountGrossExact:
                    parsed.amountGross !== undefined && parsed.amountGross !== null
                      ? parsed.amountGrossExact
                      : (adj.amountGrossExact ?? null),
                  currencyCode:
                    parsed.currencyCode ?? adj.currencyCode ?? quote.currencyCode,
                  metadata,
                  customFields:
                    parsed.customFields !== undefined
                      ? parsed.customFields
                      : ((adj as any).customFields ?? null),
                  position:
                    parsed.position ?? adj.position ?? adjustmentDrafts.length,
                }
              : adj,
          )
        : [
            ...adjustmentDrafts,
            {
              id: adjustmentId,
              scope: parsed.scope ?? "order",
              kind: parsed.kind ?? "custom",
              code: parsed.code ?? null,
              label: parsed.label ?? null,
              calculatorKey: parsed.calculatorKey ?? null,
              promotionId: parsed.promotionId ?? null,
              rate: parsed.rate ?? null,
              amountNet: parsed.amountNet ?? null,
              amountNetExact: parsed.amountNetExact ?? null,
              amountGross: parsed.amountGross ?? null,
              amountGrossExact: parsed.amountGrossExact ?? null,
              currencyCode: parsed.currencyCode ?? quote.currencyCode,
              metadata,
              customFields: parsed.customFields ?? null,
              position: parsed.position ?? adjustmentDrafts.length,
            },
          ];

      nextAdjustments = nextAdjustments
        .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
        .map((adj, index) => ({ ...adj, position: adj.position ?? index }));

      const sourceLines = lineSnapshots.map((line, index) => ({
        ...line,
        statusEntryId: (line as any).statusEntryId ?? null,
        catalogSnapshot: (line as any).catalogSnapshot ?? null,
        promotionSnapshot: (line as any).promotionSnapshot ?? null,
        organizationId: quote.organizationId,
        tenantId: quote.tenantId,
        quoteId: quote.id,
        lineNumber: line.lineNumber ?? index + 1,
      }));
      const calcLines = sourceLines.map((line, index) =>
        createLineSnapshotFromInput(line, line.lineNumber ?? index + 1),
      );
      const salesCalculationService =
        ctx.container.resolve<SalesCalculationService>("salesCalculationService");
      const calculationContext = buildCalculationContext({
        tenantId: quote.tenantId,
        organizationId: quote.organizationId,
        currencyCode: quote.currencyCode,
        shippingSnapshot: quote.shippingMethodSnapshot,
        paymentSnapshot: quote.paymentMethodSnapshot,
        shippingMethodId: quote.shippingMethodId ?? null,
        paymentMethodId: quote.paymentMethodId ?? null,
        shippingMethodCode: quote.shippingMethodCode ?? null,
        paymentMethodCode: quote.paymentMethodCode ?? null,
      });
      const effectiveAdjustment = nextAdjustments.find(
        (adj) => adj.id === adjustmentId,
      );
      if (effectiveAdjustment?.kind === "return") {
        const baselineAdjustments = nextAdjustments.filter(
          (adj) => adj.id !== adjustmentId,
        );
        const baselineCalculation =
          await calculateDocumentTotalsInCurrency(salesCalculationService, {
            documentKind: "quote",
            lines: calcLines,
            adjustments: baselineAdjustments,
            context: calculationContext,
          });
        const issues = validateReturnAdjustmentWithinRemaining({
          kind: "return",
          amountNet:
            effectiveAdjustment.amountNet ?? effectiveAdjustment.amountGross ?? 0,
          amountNetExact:
            effectiveAdjustment.amountNet !== null && effectiveAdjustment.amountNet !== undefined
              ? effectiveAdjustment.amountNetExact
              : effectiveAdjustment.amountGrossExact,
          amountGross:
            effectiveAdjustment.amountGross ?? effectiveAdjustment.amountNet ?? 0,
          amountGrossExact:
            effectiveAdjustment.amountGross !== null && effectiveAdjustment.amountGross !== undefined
              ? effectiveAdjustment.amountGrossExact
              : effectiveAdjustment.amountNetExact,
          remainingNet: Number(
            baselineCalculation.totals?.grandTotalNetAmount ?? 0,
          ),
          remainingNetExact: baselineCalculation.totals?.grandTotalNetAmountExact,
          remainingGross: Number(
            baselineCalculation.totals?.grandTotalGrossAmount ?? 0,
          ),
          remainingGrossExact: baselineCalculation.totals?.grandTotalGrossAmountExact,
          amountDecimalPlaces: await resolveCurrencyAmountDecimalPlaces(ctx.container, {
            code: calculationContext.currencyCode,
            tenantId: calculationContext.tenantId,
            organizationId: calculationContext.organizationId,
          }),
        });
        if (issues.length > 0) {
          const { translate } = await resolveTranslations();
          const grossIssue = issues.find((issue) => issue.path === "amountGross");
          const netIssue = issues.find((issue) => issue.path === "amountNet");
          const fieldErrors: Record<string, string> = {};
          if (grossIssue) {
            fieldErrors.amountGross = translate(
              "sales.adjustments.error.returnExceedsRemainingGrandTotalGross",
              RETURN_ADJUSTMENT_EXCEEDS_REMAINING_GROSS_MESSAGE,
            );
          }
          if (netIssue) {
            fieldErrors.amountNet = translate(
              "sales.adjustments.error.returnExceedsRemainingGrandTotalNet",
              RETURN_ADJUSTMENT_EXCEEDS_REMAINING_NET_MESSAGE,
            );
          }
          throw new CrudHttpError(400, {
            error:
              fieldErrors.amountGross ??
              fieldErrors.amountNet ??
              translate(
                "sales.adjustments.error.returnExceedsRemainingGrandTotalGross",
                RETURN_ADJUSTMENT_EXCEEDS_REMAINING_GROSS_MESSAGE,
              ),
            fieldErrors,
          });
        }
      }
      const calculation = await calculateDocumentTotalsInCurrency(salesCalculationService, {
        documentKind: "quote",
        lines: calcLines,
        adjustments: nextAdjustments,
        context: calculationContext,
      });
      const adjustmentInputs = nextAdjustments.map((adj, index) => ({
        organizationId: quote.organizationId,
        tenantId: quote.tenantId,
        quoteId: quote.id,
        scope: adj.scope ?? "order",
        kind: adj.kind ?? "custom",
        code: adj.code ?? undefined,
        label: adj.label ?? undefined,
        calculatorKey: adj.calculatorKey ?? undefined,
        promotionId: adj.promotionId ?? undefined,
        rate: adj.rate ?? undefined,
        amountNet: adj.amountNet ?? undefined,
        amountGross: adj.amountGross ?? undefined,
        currencyCode: adj.currencyCode ?? quote.currencyCode,
        metadata: adj.metadata ?? undefined,
        customFields: (adj as any).customFields ?? undefined,
        position: adj.position ?? index,
      }));
      await replaceQuoteAdjustments(em, quote, calculation, adjustmentInputs);
      applyQuoteTotals(quote, calculation.totals, calculation.lines.length);
      await invalidateSentQuoteAcceptance(em, quote);
      quote.updatedAt = new Date();
      return { result: { quoteId: quote.id, adjustmentId }, calculation };
    });
  },
  captureAfter: async (_input, result, ctx) =>
    captureLockedQuoteGraphAfter(ctx, result, result.quoteId),
  buildLog: async ({ input, snapshots, result }) => {
    const before = resolveLockedQuoteGraphBefore(result, snapshots.before);
    const after = snapshots.after as QuoteGraphSnapshot | undefined;
    if (!after) return null;
    const { translate } = await resolveTranslations();
    return {
      actionLabel: translate(
        "sales.audit.quotes.adjustments.upsert",
        "Upsert quote adjustment",
      ),
      resourceKind: "sales.quote",
      resourceId: result.quoteId,
      tenantId: after.quote.tenantId,
      organizationId: after.quote.organizationId,
      snapshotBefore: before ?? null,
      snapshotAfter: after,
      redoInput: sanitizeDocumentCommandInput(input),
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<QuoteUndoPayload>(logEntry);
    const before = payload?.before;
    if (!before) return;
    await undoQuoteGraph(ctx, before, payload?.after);
  },
};

const quoteAdjustmentDeleteCommand: CommandHandler<
  { body?: Record<string, unknown>; query?: Record<string, unknown> },
  { quoteId: string; adjustmentId: string }
> = {
  id: "sales.quotes.adjustments.delete",
  replayAuthorization: { features: ["sales.quotes.manage"] },
  async prepare(input) {
    return markLockedGraphWrite(input);
  },
  async execute(input, ctx) {
    const parsed = quoteAdjustmentDeleteSchema.parse(
      (input?.body as Record<string, unknown> | undefined) ?? {},
    );
    return writeLockedQuoteGraph(input, ctx, parsed.quoteId, await translateQuoteNotFound(), async (em, quote) => {
      const [existingLines, adjustments] = await Promise.all([
        em.find(SalesQuoteLine, { quote }, { orderBy: { lineNumber: "asc" } }),
        em.find(
          SalesQuoteAdjustment,
          { quote },
          { orderBy: { position: "asc" } },
        ),
      ]);
      const filtered = adjustments.filter((adj) => adj.id !== parsed.id);
      if (filtered.length === adjustments.length) {
        throw notFound("Adjustment not found");
      }
      const lineSnapshots = existingLines.map(mapQuoteLineEntityToSnapshot);
      const calcLines = lineSnapshots.map((line, index) =>
        createLineSnapshotFromInput(
          {
            ...line,
            organizationId: quote.organizationId,
            tenantId: quote.tenantId,
            quoteId: quote.id,
            lineNumber: line.lineNumber ?? index + 1,
            statusEntryId: (line as any).statusEntryId ?? null,
            catalogSnapshot: (line as any).catalogSnapshot ?? null,
            promotionSnapshot: (line as any).promotionSnapshot ?? null,
          },
          line.lineNumber ?? index + 1,
        ),
      );
      const adjustmentDrafts = filtered.map(mapQuoteAdjustmentToDraft);
      const salesCalculationService =
        ctx.container.resolve<SalesCalculationService>("salesCalculationService");
      const calculationContext = buildCalculationContext({
        tenantId: quote.tenantId,
        organizationId: quote.organizationId,
        currencyCode: quote.currencyCode,
        shippingSnapshot: quote.shippingMethodSnapshot,
        paymentSnapshot: quote.paymentMethodSnapshot,
        shippingMethodId: quote.shippingMethodId ?? null,
        paymentMethodId: quote.paymentMethodId ?? null,
        shippingMethodCode: quote.shippingMethodCode ?? null,
        paymentMethodCode: quote.paymentMethodCode ?? null,
      });
      const calculation = await calculateDocumentTotalsInCurrency(salesCalculationService, {
        documentKind: "quote",
        lines: calcLines,
        adjustments: adjustmentDrafts,
        context: calculationContext,
      });
      const adjustmentInputs = adjustmentDrafts.map((adj, index) => ({
        organizationId: quote.organizationId,
        tenantId: quote.tenantId,
        quoteId: quote.id,
        scope: adj.scope ?? "order",
        kind: adj.kind ?? "custom",
        code: adj.code ?? undefined,
        label: adj.label ?? undefined,
        calculatorKey: adj.calculatorKey ?? undefined,
        promotionId: adj.promotionId ?? undefined,
        rate: adj.rate ?? undefined,
        amountNet: adj.amountNet ?? undefined,
        amountGross: adj.amountGross ?? undefined,
        currencyCode: adj.currencyCode ?? quote.currencyCode,
        metadata: adj.metadata ?? undefined,
        position: adj.position ?? index,
      }));
      await replaceQuoteAdjustments(em, quote, calculation, adjustmentInputs);
      applyQuoteTotals(quote, calculation.totals, calculation.lines.length);
      await invalidateSentQuoteAcceptance(em, quote);
      quote.updatedAt = new Date();
      return { result: { quoteId: quote.id, adjustmentId: parsed.id }, calculation };
    });
  },
  captureAfter: async (_input, result, ctx) =>
    captureLockedQuoteGraphAfter(ctx, result, result.quoteId),
  buildLog: async ({ snapshots, result }) => {
    const before = resolveLockedQuoteGraphBefore(result, snapshots.before);
    const after = snapshots.after as QuoteGraphSnapshot | undefined;
    if (!after) return null;
    const { translate } = await resolveTranslations();
    return {
      actionLabel: translate(
        "sales.audit.quotes.adjustments.delete",
        "Delete quote adjustment",
      ),
      resourceKind: "sales.quote",
      resourceId: result.quoteId,
      tenantId: after.quote.tenantId,
      organizationId: after.quote.organizationId,
      snapshotBefore: before ?? null,
      snapshotAfter: after,
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<QuoteUndoPayload>(logEntry);
    const before = payload?.before;
    if (!before) return;
    await undoQuoteGraph(ctx, before, payload?.after);
  },
};

// ---------------------------------------------------------------------------
// Invoice CRUD commands
// ---------------------------------------------------------------------------

const invoiceCrudEvents: CrudEventsConfig<SalesInvoice> = {
  module: "sales",
  entity: "invoice",
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
};

type InvoiceRecordScope = { organizationId: string; tenantId: string };

/**
 * Refuses invoice lines whose `orderLineId` is not a live order line in the
 * invoice's organization and tenant, so a line never links another tenant's order line.
 */
async function assertInvoiceOrderLinesInScope(
  em: EntityManager,
  lines: InvoiceLineInput[] | null | undefined,
  scope: InvoiceRecordScope,
): Promise<void> {
  const orderLineIds = [...new Set((lines ?? []).flatMap((line) => (line.orderLineId ? [line.orderLineId] : [])))];
  if (!orderLineIds.length) return;
  const found = await em.count(SalesOrderLine, {
    id: { $in: orderLineIds },
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  });
  if (found !== orderLineIds.length) {
    const { translate } = await resolveTranslations();
    throw new CrudHttpError(400, {
      error: translate(
        "sales.documents.errors.invoiceOrderLineNotFound",
        "Referenced order line not found in current scope.",
      ),
    });
  }
}

/**
 * Returns the snapshot lines' order line ids that still have a row, soft-deleted
 * ones included. Undo links only those, as the `order_line_id` foreign key
 * (`on delete set null`) would have left the line had it existed meanwhile.
 */
async function loadRestorableOrderLineIds(
  em: EntityManager,
  lines: InvoiceLineSnapshot[],
  scope: InvoiceRecordScope,
): Promise<Set<string>> {
  const orderLineIds = [...new Set(lines.flatMap((line) => (line.orderLineId ? [line.orderLineId] : [])))];
  if (!orderLineIds.length) return new Set();
  const rows = await findWithDecryption(
    em,
    SalesOrderLine,
    { id: { $in: orderLineIds }, organizationId: scope.organizationId, tenantId: scope.tenantId },
    { fields: ["id"] },
    scope,
  );
  return new Set(rows.map((row) => row.id));
}

/**
 * Maps one invoice line input to a new line entity. Create and line replacement
 * share it, so a line stores the same net and order line link on both paths.
 * Callers check `orderLineId` with `assertInvoiceOrderLinesInScope` first.
 */
function buildInvoiceLineEntity(
  em: EntityManager,
  invoice: SalesInvoice,
  line: WithExactAmounts<InvoiceLineInput, (typeof LINE_EXACT_AMOUNT_FIELDS)[number]>,
  index: number,
  fallbackCurrencyCode: string,
): SalesInvoiceLine {
  return em.create(SalesInvoiceLine, {
    id: randomUUID(),
    invoice,
    orderLine: line.orderLineId ? em.getReference(SalesOrderLine, line.orderLineId) : null,
    organizationId: invoice.organizationId,
    tenantId: invoice.tenantId,
    lineNumber: line.lineNumber ?? index + 1,
    kind: line.kind ?? "product",
    serviceId: line.serviceId ?? null,
    name: line.name ?? null,
    sku: line.sku ?? null,
    description: line.description ?? null,
    quantity: toNumericString(line.quantity ?? 0),
    quantityUnit: line.quantityUnit ?? null,
    normalizedQuantity: toNumericString(line.normalizedQuantity ?? 0),
    normalizedUnit: line.normalizedUnit ?? null,
    uomSnapshot: line.uomSnapshot ?? null,
    currencyCode: line.currencyCode ?? fallbackCurrencyCode,
    unitPriceNet: exactAmountString(line.unitPriceNetExact, line.unitPriceNet ?? 0),
    unitPriceGross: exactAmountString(line.unitPriceGrossExact, line.unitPriceGross ?? 0),
    discountAmount: exactAmountString(line.discountAmountExact, line.discountAmount ?? 0),
    discountPercent: toNumericString(line.discountPercent ?? 0),
    taxRate: toNumericString(line.taxRate ?? 0),
    taxAmount: exactAmountString(line.taxAmountExact, line.taxAmount ?? 0),
    totalNetAmount: deriveExactLineNetFromGross(
      exactAmountString(line.totalNetAmountExact, line.totalNetAmount ?? 0),
      exactAmountString(line.totalGrossAmountExact, line.totalGrossAmount ?? 0),
      line.taxRate ?? 0,
    ),
    totalGrossAmount: exactAmountString(line.totalGrossAmountExact, line.totalGrossAmount ?? 0),
    metadata: line.metadata ?? null,
  });
}

/**
 * Re-creates a line from an undo snapshot with its original id and stored values.
 * Its order line is linked only when `restorableOrderLineIds` still has it.
 */
function restoreInvoiceLineEntity(
  em: EntityManager,
  invoice: SalesInvoice,
  line: InvoiceLineSnapshot,
  restorableOrderLineIds: Set<string>,
): SalesInvoiceLine {
  return em.create(SalesInvoiceLine, {
    id: line.id,
    invoice,
    orderLine:
      line.orderLineId && restorableOrderLineIds.has(line.orderLineId)
        ? em.getReference(SalesOrderLine, line.orderLineId)
        : null,
    organizationId: invoice.organizationId,
    tenantId: invoice.tenantId,
    lineNumber: line.lineNumber,
    kind: line.kind as SalesLineKind,
    serviceId: line.serviceId ?? null,
    name: line.name,
    sku: line.sku,
    description: line.description,
    quantity: line.quantity,
    quantityUnit: line.quantityUnit,
    normalizedQuantity: line.normalizedQuantity,
    normalizedUnit: line.normalizedUnit,
    uomSnapshot: line.uomSnapshot as SalesInvoiceLine["uomSnapshot"],
    currencyCode: line.currencyCode,
    unitPriceNet: line.unitPriceNet,
    unitPriceGross: line.unitPriceGross,
    discountAmount: line.discountAmount,
    discountPercent: line.discountPercent,
    taxRate: line.taxRate,
    taxAmount: line.taxAmount,
    totalNetAmount: line.totalNetAmount,
    totalGrossAmount: line.totalGrossAmount,
    metadata: line.metadata,
  });
}

/**
 * Narrows `customFields` input to a non-empty plain object. `null`, arrays and
 * primitives store nothing, as `setDocumentCustomFieldsIfSupplied` treats them.
 */
function narrowInvoiceCustomFieldInput(value: unknown): Record<string, unknown> | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  return Object.keys(record).length ? record : null;
}

/**
 * Writes invoice custom fields inside the caller's transaction. `setRecordCustomFields`
 * does not sanitize rich text, so values are sanitized first. Values are not
 * validated against their definitions, as on orders; a value that cannot be
 * stored fails the write and rolls the invoice back, so an invoice is never
 * stored without the custom fields (for example its Company link) it was sent
 * with. Callers run it in its own `withAtomicFlush` phase: it queries, and a
 * query in the same phase as pending changes can drop them.
 */
async function writeInvoiceCustomFields(
  em: EntityManager,
  invoiceId: string,
  scope: InvoiceRecordScope,
  customFields: unknown,
): Promise<void> {
  const values = narrowInvoiceCustomFieldInput(customFields);
  if (!values) return;
  const sanitized = await sanitizeCustomFieldHtmlRichTextValuesServer(em, {
    entityId: E.sales.sales_invoice,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    values,
  });
  await setRecordCustomFields(em, {
    entityId: E.sales.sales_invoice,
    recordId: invoiceId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    values: normalizeCustomFieldValues(sanitized),
  });
}

async function resetInvoiceCustomFields(
  em: EntityManager,
  invoiceId: string,
  scope: InvoiceRecordScope,
  resetValues: Record<string, unknown>,
): Promise<void> {
  if (!Object.keys(resetValues).length) return;
  await setRecordCustomFields(em, {
    entityId: E.sales.sales_invoice,
    recordId: invoiceId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    values: toSnapshotCustomFieldWriteValues(resetValues),
  });
}

function isEmptyInvoiceCustomFieldValue(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    value === "" ||
    (Array.isArray(value) && value.length === 0)
  );
}

/**
 * Clearing a custom field leaves a row that reads back `cf_x: null`, so empty
 * values (`null`, `undefined`, `''`, `[]`) are dropped and `{}` is treated as
 * `null` before two snapshots are compared. `0` and `false` stay values.
 * Array values (multi-value fields, which `loadCustomFieldValues` reads without
 * `orderBy`) are sorted by their JSON form.
 */
function compactInvoiceCustomFields(
  values: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!values || typeof values !== "object") return null;
  const entries = Object.entries(values)
    .filter(([, value]) => !isEmptyInvoiceCustomFieldValue(value))
    .map(([key, value]): [string, unknown] => [
      key,
      Array.isArray(value)
        ? value
            .map((entry: unknown) => ({ entry, sortKey: JSON.stringify(entry) }))
            .sort((left, right) =>
              left.sortKey < right.sortKey ? -1 : left.sortKey > right.sortKey ? 1 : 0,
            )
            .map(({ entry }) => entry)
        : value,
    ]);
  return entries.length ? Object.fromEntries(entries) : null;
}

/**
 * JSON form of an invoice snapshot for the undo staleness check. Arrays inside
 * the header and line JSON (`metadata`, `uomSnapshot`) keep their order, so a
 * reordered array counts as a change. Only the line collection (matched by id)
 * and multi-value custom fields, which are read back without a stable order,
 * are compared regardless of order.
 */
function comparableInvoiceSnapshot(snapshot: InvoiceGraphSnapshot): unknown {
  const customFields = compactInvoiceCustomFields(snapshot.invoice.customFields);
  const lines = (snapshot.lines ?? [])
    .map((line) => ({ ...line, serviceId: line.serviceId ?? null }))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return JSON.parse(
    JSON.stringify({
      invoice: {
        ...snapshot.invoice,
        customFields,
      },
      lines,
    }),
  );
}

/**
 * True when the stored invoice still matches the snapshot a write left behind.
 * Undo of `sales.invoices.create` and `sales.invoices.update` refuses otherwise,
 * because restoring `before` would overwrite another actor's later change.
 */
function invoiceMatchesSnapshot(
  current: InvoiceGraphSnapshot | null,
  expected: InvoiceGraphSnapshot | null | undefined,
): boolean {
  if (!current || !expected) return false;
  return isDeepStrictEqual(comparableInvoiceSnapshot(current), comparableInvoiceSnapshot(expected));
}

/**
 * Counts the rows that would be silently unlinked or stranded if the invoice
 * were deleted: payment allocations and credit memos (`on delete set null`,
 * soft-deleted credit memos included) and invoice notes (no foreign key).
 * Allocation and credit-memo inserts wait for the create undo's `FOR UPDATE`
 * lock; a note has no foreign key, so one written between this count and the
 * delete is not blocked and stays behind.
 */
async function countInvoiceDependants(
  em: EntityManager,
  invoiceId: string,
  scope: InvoiceRecordScope,
): Promise<number> {
  const [allocationCount, creditMemoCount, noteCount] = await Promise.all([
    em.count(SalesPaymentAllocation, {
      invoice: invoiceId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    }),
    em.count(SalesCreditMemo, {
      invoice: invoiceId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    }),
    em.count(SalesNote, {
      contextType: "invoice",
      contextId: invoiceId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    }),
  ]);
  return allocationCount + creditMemoCount + noteCount;
}

/**
 * Refuses a line replacement on an invoice a payment allocation references, until
 * #7202 settles how allocations maintain the invoice's paid and outstanding
 * amounts. The caller holds `FOR UPDATE` on the invoice row: an allocation
 * insert takes a foreign-key `KEY SHARE` lock, which `FOR NO KEY UPDATE` admits,
 * so under the weaker lock one could commit between this count and the
 * replacement.
 */
async function assertInvoiceLinesNotHeldByPayment(
  em: EntityManager,
  invoiceId: string,
  scope: InvoiceRecordScope,
): Promise<void> {
  const allocationCount = await em.count(SalesPaymentAllocation, {
    invoice: invoiceId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  });
  if (allocationCount === 0) return;
  const { translate } = await resolveTranslations();
  throw new CrudHttpError(409, {
    error: translate(
      "sales.invoices.errors.replaceLinesHeldByPayment",
      "Invoice lines cannot be replaced while a payment is allocated to the invoice.",
    ),
    code: INVOICE_LINES_HELD_BY_PAYMENT_CODE,
  });
}

/**
 * Locks the invoice for create undo with `FOR UPDATE`, not `lockSalesDocumentRow`:
 * `FOR NO KEY UPDATE` still admits the `KEY SHARE` lock of a foreign-key insert,
 * so an allocation committed after the dependant count would be unlinked by the delete.
 */
async function lockInvoiceForCreateUndo(
  em: EntityManager,
  invoiceId: string,
  scope: InvoiceRecordScope,
): Promise<SalesInvoice | null> {
  return findOneWithDecryption(
    em,
    SalesInvoice,
    { id: invoiceId, deletedAt: null, ...scope },
    { lockMode: LockMode.PESSIMISTIC_WRITE },
    scope,
  );
}

function restoreInvoiceHeader(invoice: SalesInvoice, before: InvoiceGraphSnapshot): void {
  invoice.invoiceNumber = before.invoice.invoiceNumber;
  invoice.statusEntryId = before.invoice.statusEntryId;
  invoice.status = before.invoice.status;
  invoice.issueDate = before.invoice.issueDate ? new Date(before.invoice.issueDate as string) : null;
  invoice.dueDate = before.invoice.dueDate ? new Date(before.invoice.dueDate as string) : null;
  invoice.currencyCode = before.invoice.currencyCode;
  invoice.subtotalNetAmount = before.invoice.subtotalNetAmount;
  invoice.subtotalGrossAmount = before.invoice.subtotalGrossAmount;
  invoice.discountTotalAmount = before.invoice.discountTotalAmount;
  invoice.taxTotalAmount = before.invoice.taxTotalAmount;
  invoice.grandTotalNetAmount = before.invoice.grandTotalNetAmount;
  invoice.grandTotalGrossAmount = before.invoice.grandTotalGrossAmount;
  invoice.paidTotalAmount = before.invoice.paidTotalAmount;
  invoice.outstandingAmount = before.invoice.outstandingAmount;
  invoice.metadata = before.invoice.metadata;
  invoice.updatedAt = new Date();
}

/**
 * `after` snapshots `sales.invoices.create` captures inside its transaction, keyed
 * by the result object, so a write by another actor between commit and
 * `captureAfter` cannot become part of what create undo accepts as unchanged.
 */
const invoiceCreateSnapshots = new WeakMap<object, InvoiceGraphSnapshot | null>();

const createInvoiceCommand: CommandHandler<
  InvoiceCreateInput,
  { invoiceId: string }
> = {
  id: "sales.invoices.create",
  replayAuthorization: {
    features: ["sales.invoices.manage"],
  },
  authorizeReplay: createDocumentCreateAuthorizeReplay("invoice"),
  async execute(rawInput, ctx) {
    const initial = invoiceCreateInputSchema.parse(rawInput ?? {});
    const invoiceNumber = await resolveDocumentCreateNumber(ctx, initial, "invoice", initial.invoiceNumber);
    const parsed = withExactAmounts(
      invoiceCreateSchema.parse({ ...initial, invoiceNumber }),
      rawInput,
      DOCUMENT_TOTAL_EXACT_AMOUNT_FIELDS,
    );
    const ensuredInvoiceNumber = parsed.invoiceNumber ?? invoiceNumber;
    if (!ensuredInvoiceNumber) {
      throw new CrudHttpError(400, { error: "Invoice number is required." });
    }
    const inputLines = parsed.lines ?? [];
    for (let i = 0; i < inputLines.length; i++) {
      const line = inputLines[i];
      await assertLineReferencesConsistent(
        { kind: line.kind ?? "product", serviceId: line.serviceId ?? null },
        line.lineNumber ?? i + 1,
      );
    }
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    const replay = readDocumentCreateReplay(ctx, parsed);
    const isReplay = Boolean(replay);
    const { invoice, after } = await withSalesDocumentWorkflowTransaction(em, async (em) => {
      const status = await resolveSalesStatusValue(
        em,
        parsed.statusEntryId ?? null,
        { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
      );

      // Validate orderId belongs to same org/tenant
      if (parsed.orderId) {
        const orderExists = await findOneWithDecryption(
          em,
          SalesOrder,
          {
            id: parsed.orderId,
            organizationId: parsed.organizationId,
            tenantId: parsed.tenantId,
            deletedAt: null,
          },
          !isReplay && isSalesDocumentWorkflowGuardEnabled() ? { lockMode: LockMode.PESSIMISTIC_WRITE } : {},
          {
            tenantId: parsed.tenantId,
            organizationId: parsed.organizationId,
          },
        );
        if (!orderExists) {
          throw new CrudHttpError(400, { error: "Referenced order not found in current scope." });
        }
        if (!isReplay) {
          await enforceSalesDocumentWorkflowPolicy(ctx, orderExists, "invoice");
        }
      }
      await assertInvoiceOrderLinesInScope(em, parsed.lines, {
        organizationId: parsed.organizationId,
        tenantId: parsed.tenantId,
      });
      await assertLineServicesExistInScope(
        em,
        { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
        inputLines.map((line, index) => ({
          serviceId: line.serviceId,
          lineNumber: line.lineNumber ?? index + 1,
        })),
        { includeDeleted: true },
      );

      const invoiceId = replay?.id ?? randomUUID();
      const invoice = em.create(SalesInvoice, {
        id: invoiceId,
        organizationId: parsed.organizationId,
        tenantId: parsed.tenantId,
        invoiceNumber: ensuredInvoiceNumber,
        order: parsed.orderId ? em.getReference(SalesOrder, parsed.orderId) : null,
        statusEntryId: parsed.statusEntryId ?? null,
        status,
        issueDate: parsed.issueDate ?? new Date(),
        dueDate: parsed.dueDate ?? null,
        currencyCode: parsed.currencyCode,
        subtotalNetAmount: exactAmountString(parsed.subtotalNetAmountExact, parsed.subtotalNetAmount ?? 0),
        subtotalGrossAmount: exactAmountString(parsed.subtotalGrossAmountExact, parsed.subtotalGrossAmount ?? 0),
        discountTotalAmount: exactAmountString(parsed.discountTotalAmountExact, parsed.discountTotalAmount ?? 0),
        taxTotalAmount: exactAmountString(parsed.taxTotalAmountExact, parsed.taxTotalAmount ?? 0),
        grandTotalNetAmount: exactAmountString(parsed.grandTotalNetAmountExact, parsed.grandTotalNetAmount ?? 0),
        grandTotalGrossAmount: exactAmountString(parsed.grandTotalGrossAmountExact, parsed.grandTotalGrossAmount ?? 0),
        paidTotalAmount: exactAmountString(parsed.paidTotalAmountExact, parsed.paidTotalAmount ?? 0),
        outstandingAmount: exactAmountString(parsed.outstandingAmountExact, parsed.outstandingAmount ?? 0),
        metadata: parsed.metadata ?? null,
        customFieldSetId: parsed.customFieldSetId ?? null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      let after: InvoiceGraphSnapshot | null = null;
      await withAtomicFlush(
        em,
        [
          () => {
            em.persist(invoice);
            (parsed.lines ?? []).forEach((line, index) => {
              em.persist(
                buildInvoiceLineEntity(
                  em,
                  invoice,
                  withExactAmounts(line, rawListItem(rawInput, "lines", index), LINE_EXACT_AMOUNT_FIELDS),
                  index,
                  parsed.currencyCode,
                ),
              );
            });
          },
          async () => {
            await writeInvoiceCustomFields(
              em,
              invoiceId,
              { organizationId: parsed.organizationId, tenantId: parsed.tenantId },
              parsed.customFields,
            );
          },
          async () => {
            em.clear();
            after = await loadInvoiceSnapshot(em, invoiceId);
          },
        ],
        { transaction: true, label: "sales.invoices.create" },
      );
      return { invoice, after };
    });
    const result = { invoiceId: invoice.id };
    invoiceCreateSnapshots.set(result, after);

    const dataEngine = ctx.container.resolve("dataEngine") as DataEngine;
    await emitCrudSideEffects({
      dataEngine,
      action: "created",
      entity: invoice,
      identifiers: {
        id: invoice.id,
        organizationId: invoice.organizationId,
        tenantId: invoice.tenantId,
      },
      events: invoiceCrudEvents,
      indexer: { entityType: E.sales.sales_invoice },
    });

    await invalidateCrudCache(
      ctx.container,
      "sales.invoice",
      {
        id: invoice.id,
        organizationId: invoice.organizationId,
        tenantId: invoice.tenantId,
      },
      ctx.auth?.tenantId ?? null,
      "created",
    );

    return result;
  },
  captureAfter: async (_input, result, ctx) => {
    if (invoiceCreateSnapshots.has(result)) return invoiceCreateSnapshots.get(result) ?? null;
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    return loadInvoiceSnapshot(em, result.invoiceId);
  },
  buildLog: async ({ result, snapshots }) => {
    const after = snapshots.after as InvoiceGraphSnapshot | undefined;
    if (!after) return null;
    const { translate } = await resolveTranslations();
    return {
      actionLabel: translate("sales.audit.invoices.create", "Create invoice"),
      resourceKind: "sales.invoice",
      resourceId: result.invoiceId,
      tenantId: after.invoice.tenantId,
      organizationId: after.invoice.organizationId,
      snapshotAfter: after,
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<InvoiceUndoPayload>(logEntry);
    const after = payload?.after;
    if (!after) return;
    const scope: InvoiceRecordScope = {
      organizationId: after.invoice.organizationId,
      tenantId: after.invoice.tenantId,
    };
    ensureOrganizationScope(ctx, scope.organizationId);
    ensureTenantScope(ctx, scope.tenantId);
    const removed: { invoice: SalesInvoice | null; lines: DeletableEntity[] } = {
      invoice: null,
      lines: [],
    };
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    await em.transactional(async (tx) => {
      const invoice = await lockInvoiceForCreateUndo(tx, after.invoice.id, scope);
      if (!invoice) return throwDocumentUndoStale("invoice");
      const current = await loadInvoiceSnapshot(tx, invoice.id);
      if (!invoiceMatchesSnapshot(current, after)) return throwDocumentUndoStale("invoice");
      if ((await countInvoiceDependants(tx, invoice.id, scope)) > 0) {
        return throwDocumentUndoStale("invoice");
      }
      removed.lines = (current?.lines ?? []).map((line) => ({ id: line.id, ...scope }));
      removed.invoice = invoice;
      tx.clear();
      await tx.nativeDelete(CustomFieldValue, {
        entityId: E.sales.sales_invoice,
        recordId: invoice.id,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      });
      await tx.nativeDelete(SalesInvoiceLine, { invoice: invoice.id, ...scope });
      await tx.nativeDelete(SalesInvoice, { id: invoice.id, ...scope });
    });
    const invoice = removed.invoice;
    if (!invoice) return;
    const dataEngine = ctx.container.resolve("dataEngine") as DataEngine;
    await queueDeletionSideEffects(dataEngine, removed.lines, E.sales.sales_invoice_line);
    await emitCrudUndoSideEffects({
      dataEngine,
      action: "deleted",
      entity: invoice,
      identifiers: {
        id: invoice.id,
        organizationId: invoice.organizationId,
        tenantId: invoice.tenantId,
      },
      indexer: { entityType: E.sales.sales_invoice },
    });
  },
  async redo({ input, ctx, logEntry }) {
    const original = extractUndoPayload<InvoiceUndoPayload>(logEntry)?.after?.invoice;
    if (!original) return createInvoiceCommand.execute(input, ctx);
    const replayCtx: DocumentCreateReplayContext = {
      ...ctx,
      [documentCreateReplay]: {
        id: original.id,
        documentNumber: original.invoiceNumber,
        tenantId: original.tenantId,
        organizationId: original.organizationId,
        lines: [],
      },
    };
    const issueDate = original.issueDate ? new Date(original.issueDate) : input.issueDate;
    const dueDate = original.dueDate ? new Date(original.dueDate) : input.dueDate;
    return createInvoiceCommand.execute({ ...input, issueDate, dueDate }, replayCtx);
  },
};

const invoiceUpdateChangeKeys = [
  "invoiceNumber",
  "statusEntryId",
  "status",
  "issueDate",
  "dueDate",
  "currencyCode",
  "subtotalNetAmount",
  "subtotalGrossAmount",
  "discountTotalAmount",
  "taxTotalAmount",
  "grandTotalNetAmount",
  "grandTotalGrossAmount",
  "paidTotalAmount",
  "outstandingAmount",
  "metadata",
  "customFields",
] as const;

function toAuditISOString(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === "string") {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  return null;
}

function auditValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left instanceof Date || right instanceof Date) {
    const leftIso = toAuditISOString(left);
    const rightIso = toAuditISOString(right);
    return leftIso !== null && rightIso !== null && leftIso === rightIso;
  }
  return isDeepStrictEqual(left, right);
}

function buildAuditChanges(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  keys: readonly string[],
): Record<string, { from: unknown; to: unknown }> {
  const changedKeys = keys.filter((key) => !auditValuesEqual(before[key], after[key]));
  return buildChanges(before, after, changedKeys);
}

function selectInvoiceUpdateChangeKeys(
  input: z.infer<typeof invoiceUpdateSchema>,
): Array<(typeof invoiceUpdateChangeKeys)[number]> {
  return invoiceUpdateChangeKeys.filter((key) =>
    key === "status"
      ? input.statusEntryId !== undefined
      : input[key as keyof z.infer<typeof invoiceUpdateSchema>] !== undefined,
  );
}

function applyInvoiceHeaderUpdate(
  invoice: SalesInvoice,
  input: z.infer<typeof invoiceUpdateSchema>,
  resolvedStatus: string | null | undefined,
): void {
  if (input.invoiceNumber !== undefined) invoice.invoiceNumber = input.invoiceNumber;
  if (input.statusEntryId !== undefined) {
    invoice.statusEntryId = input.statusEntryId;
    invoice.status = resolvedStatus ?? null;
  }
  if (input.issueDate !== undefined) invoice.issueDate = input.issueDate;
  if (input.dueDate !== undefined) invoice.dueDate = input.dueDate;
  if (input.currencyCode !== undefined) invoice.currencyCode = input.currencyCode;
  if (input.subtotalNetAmount !== undefined) invoice.subtotalNetAmount = exactAmountString(input.subtotalNetAmountExact, input.subtotalNetAmount);
  if (input.subtotalGrossAmount !== undefined) invoice.subtotalGrossAmount = exactAmountString(input.subtotalGrossAmountExact, input.subtotalGrossAmount);
  if (input.discountTotalAmount !== undefined) invoice.discountTotalAmount = exactAmountString(input.discountTotalAmountExact, input.discountTotalAmount);
  if (input.taxTotalAmount !== undefined) invoice.taxTotalAmount = exactAmountString(input.taxTotalAmountExact, input.taxTotalAmount);
  if (input.grandTotalNetAmount !== undefined) invoice.grandTotalNetAmount = exactAmountString(input.grandTotalNetAmountExact, input.grandTotalNetAmount);
  if (input.grandTotalGrossAmount !== undefined) invoice.grandTotalGrossAmount = exactAmountString(input.grandTotalGrossAmountExact, input.grandTotalGrossAmount);
  if (input.paidTotalAmount !== undefined) invoice.paidTotalAmount = exactAmountString(input.paidTotalAmountExact, input.paidTotalAmount);
  if (input.outstandingAmount !== undefined) invoice.outstandingAmount = exactAmountString(input.outstandingAmountExact, input.outstandingAmount);
  if (input.metadata !== undefined) invoice.metadata = input.metadata;
}

/**
 * Snapshots `sales.invoices.update` captures under its row lock, keyed by the
 * result object: zod hands `execute` a new input object, so the input cannot key
 * them. `captureAfter` and `buildLog` read them back.
 */
const invoiceUpdateSnapshots = new WeakMap<
  object,
  { before: InvoiceGraphSnapshot | null; after: InvoiceGraphSnapshot | null }
>();

const updateInvoiceCommand: CommandHandler<
  z.infer<typeof invoiceUpdateSchema>,
  { invoiceId: string }
> = {
  id: "sales.invoices.update",
  replayAuthorization: {
    features: ["sales.invoices.manage"],
  },
  authorizeReplay: createDocumentUpdateAuthorizeReplay("invoice"),
  async prepare(input, ctx) {
    const id = requireId(input);
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    const invoice = await findOneWithDecryption(
      em,
      SalesInvoice,
      { id, deletedAt: null },
      {},
      resolveRequestDecryptionScope(ctx),
    );
    if (invoice) {
      const { translate } = await resolveTranslations();
      ensureTenantScope(
        ctx,
        invoice.tenantId,
        translate("sales.documents.errors.invoiceNotFound", "Invoice not found."),
      );
      ensureOrganizationScope(ctx, invoice.organizationId);
    }
    return {};
  },
  async execute(rawInput, ctx) {
    const parsed = withExactAmounts(
      invoiceUpdateInputSchema.parse(rawInput ?? {}),
      rawInput,
      DOCUMENT_TOTAL_EXACT_AMOUNT_FIELDS,
    );
    const id = requireId(parsed);
    ensureOrganizationScope(ctx, parsed.organizationId);
    ensureTenantScope(ctx, parsed.tenantId);
    const { translate } = await resolveTranslations();
    const missingMessage = translate("sales.documents.errors.invoiceNotFound", "Invoice not found.");
    const replacementLines = parsed.replaceLines === true ? parsed.lines ?? [] : null;
    for (const [index, line] of (replacementLines ?? []).entries()) {
      await assertLineReferencesConsistent(
        { kind: line.kind ?? "product", serviceId: line.serviceId ?? null },
        line.lineNumber ?? index + 1,
      );
    }
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    let invoice!: SalesInvoice;
    let scope!: InvoiceRecordScope;
    let previousLines: DeletableEntity[] = [];
    let before: InvoiceGraphSnapshot | null = null;
    let after: InvoiceGraphSnapshot | null = null;

    await withAtomicFlush(
      em,
      [
        async () => {
          const where: Record<string, unknown> = { id, deletedAt: null };
          if (parsed.organizationId !== undefined) where.organizationId = parsed.organizationId;
          if (parsed.tenantId !== undefined) where.tenantId = parsed.tenantId;
          const existing = await findOneWithDecryption(
            em,
            SalesInvoice,
            where,
            {},
            resolveRequestDecryptionScope(ctx),
          );
          if (!existing) throw notFound(missingMessage);
          ensureTenantScope(ctx, existing.tenantId, missingMessage);
          ensureOrganizationScope(ctx, existing.organizationId);
          scope = { organizationId: existing.organizationId, tenantId: existing.tenantId };
          await assertInvoiceOrderLinesInScope(em, replacementLines, scope);
          await assertLineServicesExistInScope(
            em,
            scope,
            (replacementLines ?? []).map((line, index) => ({
              serviceId: line.serviceId,
              lineNumber: line.lineNumber ?? index + 1,
            })),
            { includeDeleted: true },
          );
          if (!(await lockSalesDocumentRow(em, "sales_invoices", id, scope))) {
            throw notFound(missingMessage);
          }
          const locked = await findOneWithDecryption(
            em,
            SalesInvoice,
            { id, deletedAt: null, ...scope },
            replacementLines ? { refresh: true, lockMode: LockMode.PESSIMISTIC_WRITE } : { refresh: true },
            scope,
          );
          if (!locked) throw notFound(missingMessage);
          await enforceSalesDocumentOptimisticLock(ctx, locked, SALES_RESOURCE_KIND_INVOICE);
          if (parsed.invoiceNumber !== undefined && parsed.invoiceNumber !== locked.invoiceNumber) {
            await ensureDocumentNumberEditPermission(ctx, locked);
          }
          if (replacementLines) await assertInvoiceLinesNotHeldByPayment(em, locked.id, scope);
          invoice = locked;
          const lockedBefore = await loadInvoiceSnapshot(em, invoice.id);
          before = lockedBefore;
          previousLines = (lockedBefore?.lines ?? []).map((line) => ({ id: line.id, ...scope }));
          let resolvedStatus: string | null | undefined;
          if (parsed.statusEntryId !== undefined) {
            resolvedStatus = await resolveSalesStatusValue(em, parsed.statusEntryId ?? null, {
              tenantId: invoice.tenantId,
              organizationId: invoice.organizationId,
            });
          }
          applyInvoiceHeaderUpdate(invoice, parsed, resolvedStatus);
          invoice.updatedAt = new Date();
        },
        async () => {
          if (!replacementLines) return;
          await em.nativeDelete(SalesInvoiceLine, { invoice: invoice.id, ...scope });
          replacementLines.forEach((line, index) => {
            em.persist(
              buildInvoiceLineEntity(
                em,
                invoice,
                withExactAmounts(line, rawListItem(rawInput, "lines", index), LINE_EXACT_AMOUNT_FIELDS),
                index,
                invoice.currencyCode,
              ),
            );
          });
        },
        async () => {
          await writeInvoiceCustomFields(em, invoice.id, scope, parsed.customFields);
        },
        async () => {
          em.clear();
          after = await loadInvoiceSnapshot(em, id);
        },
      ],
      { transaction: true, label: "sales.invoices.update" },
    );

    const result = { invoiceId: invoice.id };
    invoiceUpdateSnapshots.set(result, { before, after });

    const dataEngine = ctx.container.resolve("dataEngine") as DataEngine;
    await emitCrudSideEffects({
      dataEngine,
      action: "updated",
      entity: invoice,
      identifiers: {
        id: invoice.id,
        organizationId: invoice.organizationId,
        tenantId: invoice.tenantId,
      },
      events: invoiceCrudEvents,
      indexer: { entityType: E.sales.sales_invoice },
    });
    if (replacementLines) {
      await queueDeletionSideEffects(dataEngine, previousLines, E.sales.sales_invoice_line);
    }

    await invalidateCrudCache(
      ctx.container,
      "sales.invoice",
      {
        id: invoice.id,
        organizationId: invoice.organizationId,
        tenantId: invoice.tenantId,
      },
      ctx.auth?.tenantId ?? null,
      "updated",
    );

    return result;
  },
  captureAfter: async (_input, result, ctx) => {
    const locked = invoiceUpdateSnapshots.get(result);
    if (locked) return locked.after;
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    return loadInvoiceSnapshot(em, result.invoiceId);
  },
  buildLog: async ({ input, result, snapshots }) => {
    const before =
      invoiceUpdateSnapshots.get(result)?.before ??
      (snapshots.before as InvoiceGraphSnapshot | undefined) ??
      null;
    const after = snapshots.after as InvoiceGraphSnapshot | undefined;
    if (!after) return null;
    const { translate } = await resolveTranslations();
    const changes = before
      ? buildAuditChanges(
          before.invoice as unknown as Record<string, unknown>,
          after.invoice as unknown as Record<string, unknown>,
          selectInvoiceUpdateChangeKeys(input),
        )
      : {};
    return {
      actionLabel: translate("sales.audit.invoices.update", "Update invoice"),
      resourceKind: "sales.invoice",
      resourceId: result.invoiceId,
      tenantId: after.invoice.tenantId,
      organizationId: after.invoice.organizationId,
      snapshotBefore: before,
      snapshotAfter: after,
      changes: Object.keys(changes).length ? changes : null,
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<InvoiceUndoPayload>(logEntry);
    const before = payload?.before;
    if (!before) return;
    const after = payload?.after ?? null;
    const scope: InvoiceRecordScope = {
      organizationId: before.invoice.organizationId,
      tenantId: before.invoice.tenantId,
    };
    ensureOrganizationScope(ctx, scope.organizationId);
    ensureTenantScope(ctx, scope.tenantId);
    const linesReplaced = !!after && !sameIds(before.lines, after.lines);
    const restored: { invoice: SalesInvoice | null } = { invoice: null };
    const em = (ctx.container.resolve("em") as EntityManager).fork();

    await withAtomicFlush(
      em,
      [
        async () => {
          if (!(await lockSalesDocumentRow(em, "sales_invoices", before.invoice.id, scope))) {
            return throwDocumentUndoStale("invoice");
          }
          const current = await loadInvoiceSnapshot(em, before.invoice.id);
          if (!invoiceMatchesSnapshot(current, after)) return throwDocumentUndoStale("invoice");
          em.clear();
          const invoice = await findOneWithDecryption(
            em,
            SalesInvoice,
            { id: before.invoice.id, deletedAt: null, ...scope },
            linesReplaced ? { lockMode: LockMode.PESSIMISTIC_WRITE } : {},
            scope,
          );
          if (!invoice) return throwDocumentUndoStale("invoice");
          if (linesReplaced) await assertInvoiceLinesNotHeldByPayment(em, invoice.id, scope);
          restoreInvoiceHeader(invoice, before);
          restored.invoice = invoice;
        },
        async () => {
          const invoice = restored.invoice;
          if (!linesReplaced || !invoice) return;
          await em.nativeDelete(SalesInvoiceLine, { invoice: invoice.id, ...scope });
          const restorableOrderLineIds = await loadRestorableOrderLineIds(em, before.lines, scope);
          for (const line of before.lines) {
            em.persist(restoreInvoiceLineEntity(em, invoice, line, restorableOrderLineIds));
          }
        },
        async () => {
          await resetInvoiceCustomFields(
            em,
            before.invoice.id,
            scope,
            buildCustomFieldResetMap(
              before.invoice.customFields ?? undefined,
              after?.invoice.customFields ?? undefined,
            ),
          );
        },
      ],
      { transaction: true, label: "sales.invoices.update.undo" },
    );

    const invoice = restored.invoice;
    if (!invoice) return;
    const dataEngine = ctx.container.resolve("dataEngine") as DataEngine;
    await emitCrudUndoSideEffects({
      dataEngine,
      action: "updated",
      entity: invoice,
      identifiers: {
        id: invoice.id,
        organizationId: invoice.organizationId,
        tenantId: invoice.tenantId,
      },
      indexer: { entityType: E.sales.sales_invoice },
    });
    if (linesReplaced && after) {
      const restoredLineIds = new Set(before.lines.map((line) => line.id));
      await queueDeletionSideEffects(
        dataEngine,
        after.lines
          .filter((line) => !restoredLineIds.has(line.id))
          .map((line) => ({ id: line.id, ...scope })),
        E.sales.sales_invoice_line,
      );
    }
  },
};

const deleteInvoiceCommand: CommandHandler<
  { id: string; organizationId: string; tenantId: string },
  { invoiceId: string }
> = {
  id: "sales.invoices.delete",
  replayAuthorization: { features: ["sales.invoices.manage"] },
  async prepare(input, ctx) {
    const id = requireId(input);
    const em = ctx.container.resolve("em") as EntityManager;
    const snapshot = await loadInvoiceSnapshot(em, id);
    if (snapshot) {
      const { translate } = await resolveTranslations();
      ensureTenantScope(
        ctx,
        snapshot.invoice.tenantId,
        translate("sales.documents.detail.notFound", "Document not found."),
      );
      ensureOrganizationScope(ctx, snapshot.invoice.organizationId);
    }
    return snapshot ? { before: snapshot } : {};
  },
  async execute(rawInput, ctx) {
    const id = requireId(rawInput);
    ensureOrganizationScope(ctx, rawInput.organizationId);
    ensureTenantScope(ctx, rawInput.tenantId);
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    const scope = { organizationId: rawInput.organizationId, tenantId: rawInput.tenantId };
    let invoice!: SalesInvoice;
    await withAtomicFlush(
      em,
      [
        async () => {
          const locked = await findOneWithDecryption(
            em,
            SalesInvoice,
            { id, ...scope, deletedAt: null },
            { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
            scope,
          );
          if (!locked) {
            const { translate } = await resolveTranslations();
            throw notFound(translate("sales.documents.detail.notFound", "Document not found."));
          }
          await enforceSalesDocumentOptimisticLock(ctx, locked, SALES_RESOURCE_KIND_INVOICE);
          locked.deletedAt = new Date();
          locked.updatedAt = new Date();
          invoice = locked;
        },
      ],
      { transaction: true },
    );

    const dataEngine = ctx.container.resolve("dataEngine") as DataEngine;
    await emitCrudSideEffects({
      dataEngine,
      action: "deleted",
      entity: invoice,
      identifiers: {
        id: invoice.id,
        organizationId: invoice.organizationId,
        tenantId: invoice.tenantId,
      },
      events: invoiceCrudEvents,
      indexer: { entityType: E.sales.sales_invoice },
    });

    await invalidateCrudCache(
      ctx.container,
      "sales.invoice",
      {
        id: invoice.id,
        organizationId: invoice.organizationId,
        tenantId: invoice.tenantId,
      },
      ctx.auth?.tenantId ?? null,
      "deleted",
    );

    return { invoiceId: invoice.id };
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as InvoiceGraphSnapshot | undefined;
    if (!before) return null;
    const { translate } = await resolveTranslations();
    return {
      actionLabel: translate("sales.audit.invoices.delete", "Delete invoice"),
      resourceKind: "sales.invoice",
      resourceId: before.invoice.id,
      tenantId: before.invoice.tenantId,
      organizationId: before.invoice.organizationId,
      snapshotBefore: before,
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<InvoiceUndoPayload>(logEntry);
    const before = payload?.before;
    if (!before) return;
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    const scope = { tenantId: before.invoice.tenantId, organizationId: before.invoice.organizationId };
    ensureOrganizationScope(ctx, scope.organizationId);
    ensureTenantScope(ctx, scope.tenantId);
    const identifiers = { id: before.invoice.id, ...scope };
    const restored = await findOneWithDecryption(
      em, SalesInvoice, { ...identifiers, deletedAt: { $ne: null } }, {}, scope,
    );
    if (!restored) {
      const { translate } = await resolveTranslations();
      throw badRequest(translate("sales.documents.detail.notFound", "Document not found."));
    }
    restored.deletedAt = null;
    restored.updatedAt = new Date();
    await em.flush();

    await emitCrudUndoSideEffects({
      dataEngine: ctx.container.resolve("dataEngine") as DataEngine,
      action: "created",
      entity: restored,
      identifiers,
      indexer: { entityType: E.sales.sales_invoice },
    });
  },
};

// ---------------------------------------------------------------------------
// Credit Memo CRUD commands
// ---------------------------------------------------------------------------

const creditMemoCrudEvents: CrudEventsConfig<SalesCreditMemo> = {
  module: "sales",
  entity: "credit_memo",
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
};

const createCreditMemoCommand: CommandHandler<
  CreditMemoCreateInput,
  { creditMemoId: string }
> = {
  id: "sales.credit_memos.create",
  replayAuthorization: {
    features: ["sales.credit_memos.manage"],
  },
  authorizeReplay: createDocumentCreateAuthorizeReplay("credit_memo"),
  async execute(rawInput, ctx) {
    const initial = creditMemoCreateSchema.parse(rawInput ?? {});
    const creditMemoNumber = await resolveDocumentCreateNumber(ctx, initial, "credit_memo", initial.creditMemoNumber);
    const parsed = withExactAmounts(
      creditMemoCreateSchema.parse({ ...initial, creditMemoNumber }),
      rawInput,
      DOCUMENT_TOTAL_EXACT_AMOUNT_FIELDS,
    );
    const ensuredCreditMemoNumber = parsed.creditMemoNumber ?? creditMemoNumber;
    if (!ensuredCreditMemoNumber) {
      throw new CrudHttpError(400, { error: "Credit memo number is required." });
    }
    const inputLines = parsed.lines ?? [];
    for (let i = 0; i < inputLines.length; i++) {
      const line = inputLines[i];
      await assertLineReferencesConsistent(
        { kind: line.kind ?? "product", serviceId: line.serviceId ?? null },
        line.lineNumber ?? i + 1,
      );
    }
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    const status = await resolveSalesStatusValue(
      em,
      parsed.statusEntryId ?? null,
      { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
    );

    // Validate orderId belongs to same org/tenant
    if (parsed.orderId) {
      const orderExists = await findOneWithDecryption(
        em,
        SalesOrder,
        {
          id: parsed.orderId,
          organizationId: parsed.organizationId,
          tenantId: parsed.tenantId,
          deletedAt: null,
        },
        {},
        {
          tenantId: parsed.tenantId,
          organizationId: parsed.organizationId,
        },
      );
      if (!orderExists) {
        throw new CrudHttpError(400, { error: "Referenced order not found in current scope." });
      }
    }

    // Validate invoiceId belongs to same org/tenant
    if (parsed.invoiceId) {
      const invoiceExists = await em.findOne(SalesInvoice, {
        id: parsed.invoiceId,
        organizationId: parsed.organizationId,
        tenantId: parsed.tenantId,
        deletedAt: null,
      });
      if (!invoiceExists) {
        throw new CrudHttpError(400, { error: "Referenced invoice not found in current scope." });
      }
    }
    await assertLineServicesExistInScope(
      em,
      { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
      inputLines.map((line, index) => ({
        serviceId: line.serviceId,
        lineNumber: line.lineNumber ?? index + 1,
      })),
      { includeDeleted: true },
    );

    const creditMemoId = readDocumentCreateReplay(ctx, parsed)?.id ?? randomUUID();
    const creditMemo = em.create(SalesCreditMemo, {
      id: creditMemoId,
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      creditMemoNumber: ensuredCreditMemoNumber,
      order: parsed.orderId ? em.getReference(SalesOrder, parsed.orderId) : null,
      invoice: parsed.invoiceId ? em.getReference(SalesInvoice, parsed.invoiceId) : null,
      statusEntryId: parsed.statusEntryId ?? null,
      status,
      reason: parsed.reason ?? null,
      issueDate: parsed.issueDate ?? new Date(),
      currencyCode: parsed.currencyCode,
      subtotalNetAmount: exactAmountString(parsed.subtotalNetAmountExact, parsed.subtotalNetAmount ?? 0),
      subtotalGrossAmount: exactAmountString(parsed.subtotalGrossAmountExact, parsed.subtotalGrossAmount ?? 0),
      taxTotalAmount: exactAmountString(parsed.taxTotalAmountExact, parsed.taxTotalAmount ?? 0),
      grandTotalNetAmount: exactAmountString(parsed.grandTotalNetAmountExact, parsed.grandTotalNetAmount ?? 0),
      grandTotalGrossAmount: exactAmountString(parsed.grandTotalGrossAmountExact, parsed.grandTotalGrossAmount ?? 0),
      metadata: parsed.metadata ?? null,
      customFieldSetId: parsed.customFieldSetId ?? null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // Header + lines + custom-field writes must commit atomically.
    // setRecordCustomFields flushes mid-build, so without a transaction a
    // partial write could persist the header without its lines/custom fields.
    await withAtomicFlush(
      em,
      [
        async () => {
          em.persist(creditMemo);

          if (parsed.lines?.length) {
            for (let i = 0; i < parsed.lines.length; i++) {
              const line = withExactAmounts(
                parsed.lines[i],
                rawListItem(rawInput, "lines", i),
                LINE_EXACT_AMOUNT_FIELDS,
              );
              em.persist(
                em.create(SalesCreditMemoLine, {
                  id: randomUUID(),
                  creditMemo,
                  orderLineId: line.orderLineId ?? null,
                  organizationId: parsed.organizationId,
                  tenantId: parsed.tenantId,
                  lineNumber: line.lineNumber ?? i + 1,
                  kind: line.kind ?? "product",
                  serviceId: line.serviceId ?? null,
                  name: line.name ?? null,
                  sku: line.sku ?? null,
                  description: line.description ?? null,
                  quantity: toNumericString(line.quantity ?? 0),
                  quantityUnit: line.quantityUnit ?? null,
                  normalizedQuantity: toNumericString(line.normalizedQuantity ?? 0),
                  normalizedUnit: line.normalizedUnit ?? null,
                  uomSnapshot: line.uomSnapshot ?? null,
                  currencyCode: line.currencyCode ?? parsed.currencyCode,
                  unitPriceNet: exactAmountString(line.unitPriceNetExact, line.unitPriceNet ?? 0),
                  unitPriceGross: exactAmountString(line.unitPriceGrossExact, line.unitPriceGross ?? 0),
                  taxRate: toNumericString(line.taxRate ?? 0),
                  taxAmount: exactAmountString(line.taxAmountExact, line.taxAmount ?? 0),
                  totalNetAmount: deriveExactLineNetFromGross(exactAmountString(line.totalNetAmountExact, line.totalNetAmount ?? 0), exactAmountString(line.totalGrossAmountExact, line.totalGrossAmount ?? 0), line.taxRate ?? 0),
                  totalGrossAmount: exactAmountString(line.totalGrossAmountExact, line.totalGrossAmount ?? 0),
                  metadata: line.metadata ?? null,
                }),
              );
            }
          }

          if (parsed.customFieldSetId) {
            await setRecordCustomFields(em, {
              entityId: E.sales.sales_credit_memo,
              recordId: creditMemoId,
              organizationId: parsed.organizationId,
              tenantId: parsed.tenantId,
              values: normalizeCustomFieldValues(
                ((parsed as Record<string, unknown>).customFields as Record<string, unknown>) ?? {},
              ),
            });
          }
        },
      ],
      { transaction: true },
    );

    const dataEngine = ctx.container.resolve("dataEngine") as DataEngine;
    await emitCrudSideEffects({
      dataEngine,
      action: "created",
      entity: creditMemo,
      identifiers: {
        id: creditMemo.id,
        organizationId: creditMemo.organizationId,
        tenantId: creditMemo.tenantId,
      },
      events: creditMemoCrudEvents,
      indexer: { entityType: E.sales.sales_credit_memo },
    });

    await invalidateCrudCache(
      ctx.container,
      "sales.credit_memo",
      {
        id: creditMemo.id,
        organizationId: creditMemo.organizationId,
        tenantId: creditMemo.tenantId,
      },
      ctx.auth?.tenantId ?? null,
      "created",
    );

    return { creditMemoId: creditMemo.id };
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    return loadCreditMemoSnapshot(em, result.creditMemoId);
  },
  buildLog: async ({ result, snapshots }) => {
    const after = snapshots.after as CreditMemoGraphSnapshot | undefined;
    if (!after) return null;
    const { translate } = await resolveTranslations();
    return {
      actionLabel: translate("sales.audit.credit_memos.create", "Create credit memo"),
      resourceKind: "sales.credit_memo",
      resourceId: result.creditMemoId,
      tenantId: after.creditMemo.tenantId,
      organizationId: after.creditMemo.organizationId,
      snapshotAfter: after,
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<CreditMemoUndoPayload>(logEntry);
    const after = payload?.after;
    if (!after) return;
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    await em.transactional(async (tx) => {
      const creditMemo = await findOneWithDecryption(
        tx,
        SalesCreditMemo,
        { id: after.creditMemo.id },
        { fields: ["id", "organizationId", "tenantId"] },
      );
      if (!creditMemo) return;
      ensureOrganizationScope(ctx, creditMemo.organizationId);
      ensureTenantScope(ctx, creditMemo.tenantId);
      await tx.nativeDelete(SalesCreditMemoLine, { creditMemo: creditMemo.id });
      tx.remove(creditMemo);
      await tx.flush();
    });
  },
  async redo({ input, ctx, logEntry }) {
    const original = extractUndoPayload<CreditMemoUndoPayload>(logEntry)?.after?.creditMemo;
    if (!original) return createCreditMemoCommand.execute(input, ctx);
    const replayCtx: DocumentCreateReplayContext = {
      ...ctx,
      [documentCreateReplay]: {
        id: original.id,
        documentNumber: original.creditMemoNumber,
        tenantId: original.tenantId,
        organizationId: original.organizationId,
        lines: [],
      },
    };
    const issueDate = original.issueDate ? new Date(original.issueDate) : input.issueDate;
    return createCreditMemoCommand.execute({ ...input, issueDate }, replayCtx);
  },
};

const creditMemoUpdateChangeKeys = [
  "creditMemoNumber",
  "statusEntryId",
  "status",
  "reason",
  "issueDate",
  "currencyCode",
  "subtotalNetAmount",
  "subtotalGrossAmount",
  "taxTotalAmount",
  "grandTotalNetAmount",
  "grandTotalGrossAmount",
  "metadata",
] as const;

function selectCreditMemoUpdateChangeKeys(
  input: z.infer<typeof creditMemoUpdateSchema>,
): Array<(typeof creditMemoUpdateChangeKeys)[number]> {
  return creditMemoUpdateChangeKeys.filter((key) =>
    key === "status"
      ? input.statusEntryId !== undefined
      : input[key as keyof z.infer<typeof creditMemoUpdateSchema>] !== undefined,
  );
}

function applyCreditMemoHeaderUpdate(
  creditMemo: SalesCreditMemo,
  input: z.infer<typeof creditMemoUpdateSchema>,
  resolvedStatus: string | null | undefined,
): void {
  if (input.creditMemoNumber !== undefined) creditMemo.creditMemoNumber = input.creditMemoNumber;
  if (input.statusEntryId !== undefined) {
    creditMemo.statusEntryId = input.statusEntryId;
    creditMemo.status = resolvedStatus ?? null;
  }
  if (input.reason !== undefined) creditMemo.reason = input.reason;
  if (input.issueDate !== undefined) creditMemo.issueDate = input.issueDate;
  if (input.currencyCode !== undefined) creditMemo.currencyCode = input.currencyCode;
  if (input.subtotalNetAmount !== undefined) creditMemo.subtotalNetAmount = exactAmountString(input.subtotalNetAmountExact, input.subtotalNetAmount);
  if (input.subtotalGrossAmount !== undefined) creditMemo.subtotalGrossAmount = exactAmountString(input.subtotalGrossAmountExact, input.subtotalGrossAmount);
  if (input.taxTotalAmount !== undefined) creditMemo.taxTotalAmount = exactAmountString(input.taxTotalAmountExact, input.taxTotalAmount);
  if (input.grandTotalNetAmount !== undefined) creditMemo.grandTotalNetAmount = exactAmountString(input.grandTotalNetAmountExact, input.grandTotalNetAmount);
  if (input.grandTotalGrossAmount !== undefined) creditMemo.grandTotalGrossAmount = exactAmountString(input.grandTotalGrossAmountExact, input.grandTotalGrossAmount);
  if (input.metadata !== undefined) creditMemo.metadata = input.metadata;
}

function sameExactDecimal(
  left: string | number | null | undefined,
  right: string | number | null | undefined,
): boolean {
  const leftDecimal = parseDecimal(left);
  const rightDecimal = parseDecimal(right);
  if (!leftDecimal || !rightDecimal) return (left ?? null) === (right ?? null);
  return leftDecimal.eq(rightDecimal);
}

function isCreditMemoHeaderUndoCurrent(
  current: SalesCreditMemo,
  expected: CreditMemoGraphSnapshot["creditMemo"],
): boolean {
  if (expected.updatedAt != null && !auditValuesEqual(current.updatedAt, expected.updatedAt)) {
    return false;
  }
  return (
    current.id === expected.id &&
    current.organizationId === expected.organizationId &&
    current.tenantId === expected.tenantId &&
    current.creditMemoNumber === expected.creditMemoNumber &&
    (current.order?.id ?? null) === (expected.orderId ?? null) &&
    (current.invoice?.id ?? null) === (expected.invoiceId ?? null) &&
    (current.statusEntryId ?? null) === (expected.statusEntryId ?? null) &&
    (current.status ?? null) === (expected.status ?? null) &&
    (current.reason ?? null) === (expected.reason ?? null) &&
    auditValuesEqual(current.issueDate ?? null, expected.issueDate ?? null) &&
    current.currencyCode === expected.currencyCode &&
    sameExactDecimal(current.subtotalNetAmount, expected.subtotalNetAmount) &&
    sameExactDecimal(current.subtotalGrossAmount, expected.subtotalGrossAmount) &&
    sameExactDecimal(current.taxTotalAmount, expected.taxTotalAmount) &&
    sameExactDecimal(current.grandTotalNetAmount, expected.grandTotalNetAmount) &&
    sameExactDecimal(current.grandTotalGrossAmount, expected.grandTotalGrossAmount) &&
    auditValuesEqual(cloneJson(current.metadata ?? null), cloneJson(expected.metadata ?? null)) &&
    (current.customFieldSetId ?? null) === (expected.customFieldSetId ?? null)
  );
}

function findCreditMemoHeader(
  em: EntityManager,
  id: string,
  scope: Pick<SalesCreditMemo, "organizationId" | "tenantId">,
  options: { refresh: true; lockMode?: LockMode.PESSIMISTIC_WRITE },
) {
  return findOneWithDecryption(em, SalesCreditMemo, { id, ...scope, deletedAt: null }, options, scope);
}

const lockedCreditMemoSnapshots = new WeakMap<object, LockedGraphSnapshots<CreditMemoGraphSnapshot>>();

const updateCreditMemoCommand: CommandHandler<
  z.infer<typeof creditMemoUpdateSchema>,
  { creditMemoId: string }
> = {
  id: "sales.credit_memos.update",
  replayAuthorization: {
    features: ["sales.credit_memos.manage"],
  },
  authorizeReplay: createDocumentUpdateAuthorizeReplay("credit_memo"),
  async execute(rawInput, ctx) {
    const parsed = withExactAmounts(
      creditMemoUpdateSchema.parse(rawInput ?? {}),
      rawInput,
      DOCUMENT_TOTAL_EXACT_AMOUNT_FIELDS,
    );
    const id = requireId(parsed);
    ensureOrganizationScope(ctx, parsed.organizationId);
    ensureTenantScope(ctx, parsed.tenantId);
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    const scope = { organizationId: parsed.organizationId, tenantId: parsed.tenantId };
    const result = { creditMemoId: id };
    let creditMemo!: SalesCreditMemo;
    let before!: CreditMemoGraphSnapshot;
    await withAtomicFlush(
      em,
      [
        async () => {
          const locked = await findCreditMemoHeader(em, id, scope, {
            lockMode: LockMode.PESSIMISTIC_WRITE,
            refresh: true,
          });
          if (!locked) {
            const { translate } = await resolveTranslations();
            throw notFound(translate("sales.documents.detail.notFound", "Document not found."));
          }
          const { translate } = await resolveTranslations();
          ensureTenantScope(ctx, locked.tenantId, translate("sales.documents.detail.notFound", "Document not found."));
          ensureOrganizationScope(ctx, locked.organizationId);
          await enforceSalesDocumentOptimisticLock(ctx, locked, SALES_RESOURCE_KIND_CREDIT_MEMO);
          if (parsed.creditMemoNumber !== undefined && parsed.creditMemoNumber !== locked.creditMemoNumber) {
            await ensureDocumentNumberEditPermission(ctx, locked);
          }
          const resolvedStatus = parsed.statusEntryId === undefined
            ? undefined
            : await resolveSalesStatusValue(em, parsed.statusEntryId ?? null, {
                tenantId: locked.tenantId,
                organizationId: locked.organizationId,
              });
          before = await snapshotCreditMemoGraph(em, locked);
          applyCreditMemoHeaderUpdate(locked, parsed, resolvedStatus);
          locked.updatedAt = new Date();
        },
        async () => {
          const persisted = await findCreditMemoHeader(em, id, scope, { refresh: true });
          if (!persisted) throw new Error("[internal] Locked credit memo disappeared during update");
          creditMemo = persisted;
          const after = {
            creditMemo: snapshotCreditMemoHeader(persisted, before.creditMemo.customFields),
            lines: before.lines,
          };
          lockedCreditMemoSnapshots.set(result, { before, after });
        },
      ],
      { transaction: true },
    );

    const dataEngine = ctx.container.resolve("dataEngine") as DataEngine;
    await emitCrudSideEffects({
      dataEngine,
      action: "updated",
      entity: creditMemo,
      identifiers: {
        id: creditMemo.id,
        organizationId: creditMemo.organizationId,
        tenantId: creditMemo.tenantId,
      },
      events: creditMemoCrudEvents,
      indexer: { entityType: E.sales.sales_credit_memo },
    });

    await invalidateCrudCache(
      ctx.container,
      "sales.credit_memo",
      {
        id: creditMemo.id,
        organizationId: creditMemo.organizationId,
        tenantId: creditMemo.tenantId,
      },
      ctx.auth?.tenantId ?? null,
      "updated",
    );

    return result;
  },
  captureAfter: (_input, result) => lockedCreditMemoSnapshots.get(result)?.after,
  buildLog: async ({ input, result, snapshots }) => {
    const before = lockedCreditMemoSnapshots.get(result)?.before ??
      (snapshots.before as CreditMemoGraphSnapshot | undefined);
    const after = snapshots.after as CreditMemoGraphSnapshot | undefined;
    if (!after) return null;
    const { translate } = await resolveTranslations();
    const changes = before
      ? buildAuditChanges(
          before.creditMemo as unknown as Record<string, unknown>,
          after.creditMemo as unknown as Record<string, unknown>,
          selectCreditMemoUpdateChangeKeys(input),
        )
      : {};
    return {
      actionLabel: translate("sales.audit.credit_memos.update", "Update credit memo"),
      resourceKind: "sales.credit_memo",
      resourceId: result.creditMemoId,
      tenantId: after.creditMemo.tenantId,
      organizationId: after.creditMemo.organizationId,
      snapshotBefore: before,
      snapshotAfter: after,
      changes: Object.keys(changes).length ? changes : null,
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<CreditMemoUndoPayload>(logEntry);
    const before = payload?.before;
    if (!before) return;
    const after = payload?.after ?? (logEntry.snapshotAfter as CreditMemoGraphSnapshot | undefined);
    const scope = {
      organizationId: before.creditMemo.organizationId,
      tenantId: before.creditMemo.tenantId,
    };
    ensureOrganizationScope(ctx, scope.organizationId);
    ensureTenantScope(ctx, scope.tenantId);
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    await withAtomicFlush(
      em,
      [
        async () => {
          const creditMemo = await findCreditMemoHeader(em, before.creditMemo.id, scope, {
            lockMode: LockMode.PESSIMISTIC_WRITE,
            refresh: true,
          });
          if (!creditMemo || !after?.creditMemo || !isCreditMemoHeaderUndoCurrent(creditMemo, after.creditMemo)) {
            return throwDocumentUndoStale("credit_memo");
          }
          creditMemo.creditMemoNumber = before.creditMemo.creditMemoNumber;
          creditMemo.order = before.creditMemo.orderId
            ? em.getReference(SalesOrder, before.creditMemo.orderId)
            : null;
          creditMemo.invoice = before.creditMemo.invoiceId
            ? em.getReference(SalesInvoice, before.creditMemo.invoiceId)
            : null;
          creditMemo.statusEntryId = before.creditMemo.statusEntryId;
          creditMemo.status = before.creditMemo.status;
          creditMemo.reason = before.creditMemo.reason;
          creditMemo.issueDate = before.creditMemo.issueDate ? new Date(before.creditMemo.issueDate as string) : null;
          creditMemo.currencyCode = before.creditMemo.currencyCode;
          creditMemo.subtotalNetAmount = before.creditMemo.subtotalNetAmount;
          creditMemo.subtotalGrossAmount = before.creditMemo.subtotalGrossAmount;
          creditMemo.taxTotalAmount = before.creditMemo.taxTotalAmount;
          creditMemo.grandTotalNetAmount = before.creditMemo.grandTotalNetAmount;
          creditMemo.grandTotalGrossAmount = before.creditMemo.grandTotalGrossAmount;
          creditMemo.metadata = before.creditMemo.metadata ? cloneJson(before.creditMemo.metadata) : null;
          creditMemo.updatedAt = new Date();
        },
      ],
      { transaction: true },
    );
  },
};

const deleteCreditMemoCommand: CommandHandler<
  { id: string; organizationId: string; tenantId: string },
  { creditMemoId: string }
> = {
  id: "sales.credit_memos.delete",
  replayAuthorization: { features: ["sales.credit_memos.manage"] },
  async prepare(input, ctx) {
    const id = requireId(input);
    const em = ctx.container.resolve("em") as EntityManager;
    const snapshot = await loadCreditMemoSnapshot(em, id);
    if (snapshot) {
      const { translate } = await resolveTranslations();
      ensureTenantScope(
        ctx,
        snapshot.creditMemo.tenantId,
        translate("sales.documents.detail.notFound", "Document not found."),
      );
      ensureOrganizationScope(ctx, snapshot.creditMemo.organizationId);
    }
    return snapshot ? { before: snapshot } : {};
  },
  async execute(rawInput, ctx) {
    const id = requireId(rawInput);
    ensureOrganizationScope(ctx, rawInput.organizationId);
    ensureTenantScope(ctx, rawInput.tenantId);
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    const scope = { organizationId: rawInput.organizationId, tenantId: rawInput.tenantId };
    let creditMemo!: SalesCreditMemo;
    await withAtomicFlush(
      em,
      [
        async () => {
          const locked = await findCreditMemoHeader(em, id, scope, {
            lockMode: LockMode.PESSIMISTIC_WRITE,
            refresh: true,
          });
          if (!locked) {
            const { translate } = await resolveTranslations();
            throw notFound(translate("sales.documents.detail.notFound", "Document not found."));
          }
          await enforceSalesDocumentOptimisticLock(ctx, locked, SALES_RESOURCE_KIND_CREDIT_MEMO);
          locked.deletedAt = new Date();
          locked.updatedAt = new Date();
          creditMemo = locked;
        },
      ],
      { transaction: true },
    );

    const dataEngine = ctx.container.resolve("dataEngine") as DataEngine;
    await emitCrudSideEffects({
      dataEngine,
      action: "deleted",
      entity: creditMemo,
      identifiers: {
        id: creditMemo.id,
        organizationId: creditMemo.organizationId,
        tenantId: creditMemo.tenantId,
      },
      events: creditMemoCrudEvents,
      indexer: { entityType: E.sales.sales_credit_memo },
    });

    await invalidateCrudCache(
      ctx.container,
      "sales.credit_memo",
      {
        id: creditMemo.id,
        organizationId: creditMemo.organizationId,
        tenantId: creditMemo.tenantId,
      },
      ctx.auth?.tenantId ?? null,
      "deleted",
    );

    return { creditMemoId: creditMemo.id };
  },
  buildLog: async ({ snapshots }) => {
    const before = snapshots.before as CreditMemoGraphSnapshot | undefined;
    if (!before) return null;
    const { translate } = await resolveTranslations();
    return {
      actionLabel: translate("sales.audit.credit_memos.delete", "Delete credit memo"),
      resourceKind: "sales.credit_memo",
      resourceId: before.creditMemo.id,
      tenantId: before.creditMemo.tenantId,
      organizationId: before.creditMemo.organizationId,
      snapshotBefore: before,
    };
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<CreditMemoUndoPayload>(logEntry);
    const before = payload?.before;
    if (!before) return;
    const scope = { tenantId: before.creditMemo.tenantId, organizationId: before.creditMemo.organizationId };
    ensureOrganizationScope(ctx, scope.organizationId);
    ensureTenantScope(ctx, scope.tenantId);
    const identifiers = { id: before.creditMemo.id, ...scope };
    const em = (ctx.container.resolve("em") as EntityManager).fork();
    const restored = await em.transactional(async (tx) => {
      const creditMemo = await findOneWithDecryption(
        tx,
        SalesCreditMemo,
        { ...identifiers, deletedAt: { $ne: null } },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        scope,
      );
      if (!creditMemo) {
        const { translate } = await resolveTranslations();
        throw badRequest(translate("sales.documents.detail.notFound", "Document not found."));
      }
      creditMemo.deletedAt = null;
      creditMemo.updatedAt = new Date();
      return creditMemo;
    });

    await emitCrudUndoSideEffects({
      dataEngine: ctx.container.resolve("dataEngine") as DataEngine,
      action: "created",
      entity: restored,
      identifiers,
      indexer: { entityType: E.sales.sales_credit_memo },
    });
  },
};

registerCommand(updateQuoteCommand);
registerCommand(createQuoteCommand);
registerCommand(deleteQuoteCommand);
registerCommand(convertQuoteToOrderCommand);
registerCommand(updateOrderCommand);
registerCommand(createOrderCommand);
registerCommand(deleteOrderCommand);
registerCommand(orderLineUpsertCommand);
registerCommand(orderLineBulkUpsertCommand);
registerCommand(orderLineDeleteCommand);
registerCommand(quoteLineUpsertCommand);
registerCommand(quoteLineDeleteCommand);
registerCommand(orderAdjustmentUpsertCommand);
registerCommand(orderAdjustmentDeleteCommand);
registerCommand(quoteAdjustmentUpsertCommand);
registerCommand(quoteAdjustmentDeleteCommand);
registerCommand(createInvoiceCommand);
registerCommand(updateInvoiceCommand);
registerCommand(deleteInvoiceCommand);
registerCommand(createCreditMemoCommand);
registerCommand(updateCreditMemoCommand);
registerCommand(deleteCreditMemoCommand);

export type DocumentCreationKeyRetireResult = { retired: true } | { retired: false; documentId: string }

/**
 * Retires a document creation key so no create or restoration with it can commit afterwards.
 * Runs in its own transactions (never a caller's) and answers only after commit: `{ retired: true }`
 * when no live document holds the key, `{ retired: false, documentId }` when one does.
 */
const retireDocumentCreationKeyCommand: CommandHandler<DocumentCreationKeyRetireInput, DocumentCreationKeyRetireResult> = {
  id: 'sales.documents.retire_creation_key',
  async execute(rawInput, ctx) {
    const parsed = documentCreationKeyRetireSchema.safeParse(rawInput ?? {})
    if (!parsed.success) {
      throw new Error('[internal] sales.documents.retire_creation_key requires tenantId, organizationId, creationKey and documentKind')
    }
    const input = parsed.data
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
    ensureTenantScope(ctx, scope.tenantId)
    ensureOrganizationScope(ctx, scope.organizationId)
    const root = ctx.container.resolve('em') as EntityManager
    try {
      await root.fork().transactional(async (tx) => {
        tx.persist(
          tx.create(SalesDocumentCreationKey, {
            ...scope,
            creationKey: input.creationKey,
            documentKind: input.documentKind,
            documentId: null,
            state: 'retired',
          }),
        )
        await tx.flush()
      })
      return { retired: true }
    } catch (err) {
      if (!isDocumentCreationKeyViolation(err)) throw err
    }
    return root.fork().transactional(async (tx): Promise<DocumentCreationKeyRetireResult> => {
      const entry = await findDocumentCreationKey(
        tx,
        { ...scope, creationKey: input.creationKey },
        { lockMode: LockMode.PESSIMISTIC_WRITE, disableIdentityMap: true },
      )
      if (!entry) throw new Error('[internal] sales.documents.retire_creation_key lost the ledger row it conflicted with')
      if (entry.documentKind !== input.documentKind) throw await documentCreationKeyConflictError(scope)
      if (entry.state === 'created' && entry.documentId) return { retired: false, documentId: entry.documentId }
      if (entry.state !== 'retired') {
        await tx.nativeUpdate(
          SalesDocumentCreationKey,
          { id: entry.id, tenantId: scope.tenantId, organizationId: scope.organizationId, state: entry.state },
          { state: 'retired', updatedAt: new Date() },
        )
      }
      return { retired: true }
    })
  },
}

registerCommand(retireDocumentCreationKeyCommand)
