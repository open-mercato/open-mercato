import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CrudHttpError, isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import { parseDecimal } from '@open-mercato/shared/lib/decimal'
import { SalesPayment, SalesPaymentOperationKey, SalesDocumentCreationKey, type SalesDocumentCreationKeyKind } from '../data/entities'
import { LockMode } from '@mikro-orm/core'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

export const PAYMENT_OPERATION_KEY_INDEX = 'sales_payments_order_operation_key_unique'
export const PAYMENT_OPERATION_KEY_LEDGER_UNIQUE = 'sales_payment_operation_keys_order_key_unique'

export type PaymentOperationKeyScope = { tenantId: string; organizationId: string }

export type PaymentOperationKeyReplay = 'duplicate' | 'conflict' | 'retired'

/** A 23505 on either guard of the key: the ledger's unique pair or the payments' partial index. */
export function isPaymentOperationKeyViolation(err: unknown): boolean {
  return isUniqueViolation(err, PAYMENT_OPERATION_KEY_LEDGER_UNIQUE) || isUniqueViolation(err, PAYMENT_OPERATION_KEY_INDEX)
}

export async function findPaymentOperationKey(
  em: EntityManager,
  lookup: PaymentOperationKeyScope & { orderId: string; operationKey: string },
  options: { disableIdentityMap?: boolean } = {},
): Promise<SalesPaymentOperationKey | null> {
  return findOneWithDecryption(em, SalesPaymentOperationKey, {
    tenantId: lookup.tenantId,
    organizationId: lookup.organizationId,
    orderId: lookup.orderId,
    operationKey: lookup.operationKey,
  }, options, lookup)
}

/**
 * How a create that sent an already-recorded key is answered: the same amount
 * (decimal equality) and currency (case-insensitive) is a duplicate of the live
 * payment; anything else conflicts; a key whose payment was removed stays retired.
 */
export function resolvePaymentOperationKeyReplay(
  entry: Pick<SalesPaymentOperationKey, 'paymentId' | 'amount'>,
  request: { amount: string; currencyCode: string },
): PaymentOperationKeyReplay {
  if (!entry.paymentId) return 'retired'
  const recorded = parseDecimal(entry.amount?.amount)
  const requested = parseDecimal(request.amount)
  const sameAmount = recorded !== null && requested !== null && recorded.eq(requested)
  const sameCurrency =
    typeof entry.amount?.currencyCode === 'string' &&
    entry.amount.currencyCode.trim().toUpperCase() === request.currencyCode.trim().toUpperCase()
  return sameAmount && sameCurrency ? 'duplicate' : 'conflict'
}

/** Clears payment_id on the ledger rows of removed payments; the rows themselves are never deleted. */
export async function retirePaymentOperationKeys(
  em: EntityManager,
  scope: PaymentOperationKeyScope & { paymentIds: readonly string[] },
): Promise<void> {
  const paymentIds = Array.from(new Set(scope.paymentIds.filter((id) => typeof id === 'string' && id.length > 0)))
  if (!paymentIds.length) return
  await em.nativeUpdate(
    SalesPaymentOperationKey,
    { tenantId: scope.tenantId, organizationId: scope.organizationId, paymentId: { $in: paymentIds } },
    { paymentId: null, updatedAt: new Date() },
  )
}

/** Retires the keys of every keyed payment currently attached to an order, before the order's payments are hard-deleted. */
export async function retireOrderPaymentOperationKeys(
  em: EntityManager,
  scope: PaymentOperationKeyScope & { orderId: string },
): Promise<void> {
  const keyed = await findWithDecryption(
    em,
    SalesPayment,
    {
      order: scope.orderId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      operationKey: { $ne: null },
    },
    // Kept out of the identity map: the order-graph restore recreates these payments
    // under the same ids right after they are native-deleted.
    { fields: ['id'], disableIdentityMap: true },
    scope,
  )
  await retirePaymentOperationKeys(em, { ...scope, paymentIds: keyed.map((payment) => payment.id) })
}

/** Points a retired key back at its restored payment (redo of a create, undo of a delete, order-graph restore). */
export async function relinkPaymentOperationKey(
  em: EntityManager,
  link: PaymentOperationKeyScope & { orderId: string; operationKey: string; paymentId: string },
): Promise<void> {
  await em.nativeUpdate(
    SalesPaymentOperationKey,
    {
      tenantId: link.tenantId,
      organizationId: link.organizationId,
      originalPaymentId: link.paymentId,
      operationKey: link.operationKey,
      paymentId: null,
    },
    { paymentId: link.paymentId, updatedAt: new Date() },
  )
}

export const DOCUMENT_CREATION_KEY_SCOPE_UNIQUE = 'sales_document_creation_keys_scope_key_unique'
export const DOCUMENT_CREATION_KEY_DOCUMENT_UNIQUE = 'sales_document_creation_keys_document_unique'

export type DocumentCreationKeyScope = { tenantId: string; organizationId: string }

export type DocumentCreationKeyReplay = 'duplicate' | 'retired' | 'conflict'

type LedgerReadOptions = { lockMode?: LockMode; disableIdentityMap?: boolean }

/** A 23505 on either unique index of the ledger: the scoped key or the one-key-per-document index. */
export function isDocumentCreationKeyViolation(err: unknown): boolean {
  return isUniqueViolation(err, DOCUMENT_CREATION_KEY_SCOPE_UNIQUE) || isUniqueViolation(err, DOCUMENT_CREATION_KEY_DOCUMENT_UNIQUE)
}

export async function findDocumentCreationKey(
  em: EntityManager,
  lookup: DocumentCreationKeyScope & { creationKey: string },
  options: LedgerReadOptions = {},
): Promise<SalesDocumentCreationKey | null> {
  return findOneWithDecryption(em, SalesDocumentCreationKey, {
    tenantId: lookup.tenantId,
    organizationId: lookup.organizationId,
    creationKey: lookup.creationKey,
  }, options, { tenantId: lookup.tenantId, organizationId: lookup.organizationId })
}

async function findDocumentCreationKeyByDocument(
  em: EntityManager,
  lookup: DocumentCreationKeyScope & { documentKind: SalesDocumentCreationKeyKind; documentId: string },
  options: LedgerReadOptions = {},
): Promise<SalesDocumentCreationKey | null> {
  return findOneWithDecryption(em, SalesDocumentCreationKey, {
    tenantId: lookup.tenantId,
    organizationId: lookup.organizationId,
    documentKind: lookup.documentKind,
    documentId: lookup.documentId,
  }, options, { tenantId: lookup.tenantId, organizationId: lookup.organizationId })
}

/**
 * How a create that sent an already-recorded key is answered. Only the document kind is
 * compared, never the payload: the same kind with a live document is a duplicate, a
 * removed or retired key stays retired, another kind conflicts.
 */
export function resolveDocumentCreationKeyReplay(
  entry: Pick<SalesDocumentCreationKey, 'documentKind' | 'documentId' | 'state'>,
  documentKind: SalesDocumentCreationKeyKind,
): DocumentCreationKeyReplay {
  if (entry.documentKind !== documentKind) return 'conflict'
  if (entry.state === 'created' && entry.documentId) return 'duplicate'
  return 'retired'
}

export async function documentCreationKeyRetiredError(): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  return new CrudHttpError(409, {
    error: translate(
      'sales.documents.errors.creation_key_retired',
      'This creation key belongs to a document that was removed or retired and cannot be used again.',
    ),
    code: 'document_creation_key_retired',
  })
}

export async function documentCreationKeyConflictError(scope: DocumentCreationKeyScope): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  const conflict = new CrudHttpError(409, {
    error: translate(
      'sales.documents.errors.creation_key_conflict',
      'This creation key was already used for a different kind of document.',
    ),
    code: 'document_creation_key_conflict',
  })
  reportTelemetryError(conflict, {
    module: 'sales',
    code: 'sales.document_creation_key_conflict',
    attributes: { tenantId: scope.tenantId, organizationId: scope.organizationId },
  })
  return conflict
}

/** Answers a keyed create from its recorded ledger row: the existing document id, or a 409. */
export async function answerRecordedDocumentCreationKey(
  entry: SalesDocumentCreationKey,
  documentKind: SalesDocumentCreationKeyKind,
): Promise<string> {
  const replay = resolveDocumentCreationKeyReplay(entry, documentKind)
  if (replay === 'duplicate' && entry.documentId) return entry.documentId
  if (replay === 'retired') throw await documentCreationKeyRetiredError()
  throw await documentCreationKeyConflictError(entry)
}

/** Inserts the `created` row for a new document; runs inside the document's own transaction. */
export async function recordDocumentCreationKey(
  em: EntityManager,
  entry: DocumentCreationKeyScope & {
    creationKey: string
    documentKind: SalesDocumentCreationKeyKind
    documentId: string
  },
): Promise<void> {
  em.persist(
    em.create(SalesDocumentCreationKey, {
      tenantId: entry.tenantId,
      organizationId: entry.organizationId,
      creationKey: entry.creationKey,
      documentKind: entry.documentKind,
      documentId: entry.documentId,
      state: 'created',
    }),
  )
  await em.flush()
}

/** Sets the keys of hard-deleted documents to `removed`, keeping document_id; an unkeyed document is a no-op. */
export async function markDocumentCreationKeysRemoved(
  em: EntityManager,
  scope: DocumentCreationKeyScope & { documentKind: SalesDocumentCreationKeyKind; documentIds: readonly string[] },
): Promise<void> {
  const documentIds = Array.from(new Set(scope.documentIds.filter((id) => typeof id === 'string' && id.length > 0)))
  if (!documentIds.length) return
  await em.nativeUpdate(
    SalesDocumentCreationKey,
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      documentKind: scope.documentKind,
      documentId: { $in: documentIds },
      state: 'created',
    },
    { state: 'removed', updatedAt: new Date() },
  )
}

/**
 * Sets a restored document's key back to `created` under a row lock, in the restoring
 * transaction. A retired key refuses the restoration with 409, so every document write
 * of that transaction rolls back; an unkeyed document is a no-op.
 */
export async function restoreDocumentCreationKey(
  em: EntityManager,
  scope: DocumentCreationKeyScope & { documentKind: SalesDocumentCreationKeyKind; documentId: string },
): Promise<void> {
  const entry = await findDocumentCreationKeyByDocument(em, scope, {
    lockMode: LockMode.PESSIMISTIC_WRITE,
    disableIdentityMap: true,
  })
  if (!entry || entry.state === 'created') return
  if (entry.state === 'retired') throw await documentCreationKeyRetiredError()
  await em.nativeUpdate(
    SalesDocumentCreationKey,
    { id: entry.id, tenantId: scope.tenantId, organizationId: scope.organizationId, state: 'removed' },
    { state: 'created', updatedAt: new Date() },
  )
}
