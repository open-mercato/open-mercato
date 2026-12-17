import { createHash, randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError, isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import { decimalToNumber, decimalsEqual, resolveExactDecimal } from '@open-mercato/shared/lib/decimal'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { GatewayPaymentOperation } from '../data/entities'
import type { ManualGatewayAction } from './status-machine'
import { RECONCILIATION_KEY } from './reconciliation'

type Scope = { organizationId: string; tenantId: string }
type OperationStatus = 'in_progress' | 'succeeded' | 'failed'

const OPERATION_LEASE_MS = 10 * 60 * 1000
const OPERATION_UNIQUE_CONSTRAINT = 'gateway_payment_operations_scope_operation_unique'
const SETTLED_STATUS_KEY = '__settledTransactionStatus'

export type ClaimedPaymentOperation = {
  record: GatewayPaymentOperation
  attemptToken: string
  providerIdempotencyKey: string
}

export type PreparedPaymentOperation =
  | { kind: 'completed'; result: Record<string, unknown>; settledStatus: string | null; recordId?: string }
  | { kind: 'claimed'; claim: ClaimedPaymentOperation }

export type PaymentOperationSettlement = {
  statusChanged: boolean
  settledStatus: string
<<<<<<< HEAD
=======
  reconciliationRequired?: boolean
  storedResult?: Record<string, unknown>
}

export type PaymentOperationReconciliationSummary = {
  operationId: string
  action: string
  settledStatus: string | null
  resultStatus: string | null
  updatedAt: string | null
}

export function readPaymentOperationReconciliation(
  operation: Pick<GatewayPaymentOperation, 'operationId' | 'operationType' | 'status' | 'result' | 'updatedAt'>,
): PaymentOperationReconciliationSummary | null {
  if (
    operation.status !== 'succeeded'
    || !operation.result
    || operation.result[RECONCILIATION_REQUIRED_KEY] !== true
  ) {
    return null
  }
  const settledStatus = typeof operation.result[SETTLED_STATUS_KEY] === 'string'
    ? operation.result[SETTLED_STATUS_KEY]
    : null
  const resultStatus = typeof operation.result.status === 'string'
    ? operation.result.status
    : null
  const updatedAt = operation.updatedAt instanceof Date
    ? operation.updatedAt.toISOString()
    : typeof operation.updatedAt === 'string'
      ? operation.updatedAt
      : null
  return {
    operationId: operation.operationId,
    action: operation.operationType,
    settledStatus,
    resultStatus,
    updatedAt,
  }
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))
}

type PreparePaymentOperationInput = {
  em: EntityManager
  transactionId: string
  providerKey: string
  action: ManualGatewayAction
  operationId?: string
  payload: Record<string, unknown>
  scope: Scope
  assertInitialAllowed: () => void
}

/**
 * The amount as it goes into an operation's request hash. Operations recorded
 * before amounts became exact hashed the parsed JSON number, so an amount a
 * number represents exactly keeps that form and a retry across the upgrade keeps
 * its operation id and provider idempotency key. Only an amount with more digits
 * than a number holds is hashed as its decimal string.
 */
export function toOperationIdentityAmount(amount: number | string | null | undefined): number | string | null {
  if (amount === null || amount === undefined) return null
  const exact = resolveExactDecimal(amount, null)
  if (exact === null) return typeof amount === 'number' ? amount : null
  const numeric = decimalToNumber(exact)
  return Number.isFinite(numeric) && decimalsEqual(numeric, exact) ? numeric : exact
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function operationConflict(code: string, operationId: string, message: string): CrudHttpError {
  return new CrudHttpError(409, { error: message, code, operationId })
}

async function findOperation(
  em: EntityManager,
  operationId: string,
  scope: Scope,
): Promise<GatewayPaymentOperation | null> {
  return findOneWithDecryption(
    em,
    GatewayPaymentOperation,
    {
      operationId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    },
    undefined,
    scope,
  )
}

function buildOperationIdentity(input: Omit<PreparePaymentOperationInput, 'em' | 'assertInitialAllowed'>) {
  const requestHash = digest({
    transactionId: input.transactionId,
    providerKey: input.providerKey,
    action: input.action,
    payload: input.payload,
  })
  const operationId = input.operationId ?? `auto_${requestHash}`
  const providerIdempotencyKey = `om-pg-${digest({
    tenantId: input.scope.tenantId,
    organizationId: input.scope.organizationId,
    transactionId: input.transactionId,
    action: input.action,
    operationId,
  })}`
  return { operationId, providerIdempotencyKey, requestHash }
}

function claimFields(now: Date) {
  return {
    status: 'in_progress' as OperationStatus,
    attemptToken: randomUUID(),
    leaseExpiresAt: new Date(now.getTime() + OPERATION_LEASE_MS),
    updatedAt: now,
  }
}

function readStoredResult(stored: Record<string, unknown>) {
<<<<<<< HEAD
  const { [SETTLED_STATUS_KEY]: settledStatus, ...result } = stored
=======
  const {
    [SETTLED_STATUS_KEY]: settledStatus,
    [RECONCILIATION_KEY]: _reconciliation,
    [RECONCILIATION_REQUIRED_KEY]: _reconciliationRequired,
    ...result
  } = stored
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))
  return { result, settledStatus: typeof settledStatus === 'string' ? settledStatus : null }
}

async function resolveExistingOperation(
  em: EntityManager,
  existing: GatewayPaymentOperation,
  identity: ReturnType<typeof buildOperationIdentity>,
): Promise<PreparedPaymentOperation> {
  if (existing.requestHash !== identity.requestHash) {
    throw operationConflict(
      'payment_operation_conflict',
      identity.operationId,
      'Payment operation id was already used with a different request',
    )
  }
  if (existing.providerIdempotencyKey !== identity.providerIdempotencyKey) {
    throw operationConflict(
      'payment_operation_conflict',
      identity.operationId,
      'Payment operation id resolved to a different provider request',
    )
  }
  if (existing.status === 'succeeded' && existing.result) {
    return { kind: 'completed', ...readStoredResult(existing.result), recordId: existing.id }
  }

  const now = new Date()
  const stale = existing.status === 'in_progress'
    && existing.leaseExpiresAt instanceof Date
    && existing.leaseExpiresAt <= now
  if (existing.status !== 'failed' && !stale) {
    throw operationConflict(
      'payment_operation_in_progress',
      identity.operationId,
      'Payment operation is already in progress',
    )
  }

  const next = claimFields(now)
  const where = existing.status === 'failed'
    ? { id: existing.id, status: 'failed', attemptToken: existing.attemptToken }
    : { id: existing.id, status: 'in_progress', attemptToken: existing.attemptToken, leaseExpiresAt: { $lt: now } }
  const claimed = await em.nativeUpdate(
    GatewayPaymentOperation,
    where,
    { ...next, attemptCount: existing.attemptCount + 1 },
  )
  if (claimed !== 1) {
    throw operationConflict(
      'payment_operation_in_progress',
      identity.operationId,
      'Payment operation is already in progress',
    )
  }
  Object.assign(existing, next, { attemptCount: existing.attemptCount + 1 })
  return {
    kind: 'claimed',
    claim: {
      record: existing,
      attemptToken: next.attemptToken,
      providerIdempotencyKey: existing.providerIdempotencyKey,
    },
  }
}

export async function preparePaymentOperation(
  input: PreparePaymentOperationInput,
): Promise<PreparedPaymentOperation> {
  const identity = buildOperationIdentity(input)
  const existing = await findOperation(input.em, identity.operationId, input.scope)
  if (existing) {
    return resolveExistingOperation(input.em, existing, identity)
  }

  input.assertInitialAllowed()
  const now = new Date()
  const claim = claimFields(now)
  const record = input.em.create(GatewayPaymentOperation, {
    operationId: identity.operationId,
    transactionId: input.transactionId,
    operationType: input.action,
    providerKey: input.providerKey,
    requestHash: identity.requestHash,
    providerIdempotencyKey: identity.providerIdempotencyKey,
    status: claim.status,
    attemptToken: claim.attemptToken,
    attemptCount: 1,
    result: null,
    reservedAmount: null,
    leaseExpiresAt: claim.leaseExpiresAt,
    organizationId: input.scope.organizationId,
    tenantId: input.scope.tenantId,
    createdAt: now,
    updatedAt: now,
  })
  try {
    await input.em.persist(record).flush()
    return {
      kind: 'claimed',
      claim: {
        record,
        attemptToken: claim.attemptToken,
        providerIdempotencyKey: identity.providerIdempotencyKey,
      },
    }
  } catch (error: unknown) {
    if (!isUniqueViolation(error, OPERATION_UNIQUE_CONSTRAINT) && !isUniqueViolation(error)) {
      throw error
    }
    const winner = await findOperation(input.em, identity.operationId, input.scope)
    if (!winner) throw error
    return resolveExistingOperation(input.em, winner, identity)
  }
}

export async function completePaymentOperation<T extends Record<string, unknown>>(
  em: EntityManager,
  claim: ClaimedPaymentOperation,
  result: T,
  applyResult: (tx: EntityManager) => Promise<PaymentOperationSettlement>,
): Promise<boolean> {
  let stored: Record<string, unknown> = result
  const statusChanged = await em.transactional(async (tx) => {
    const completed = await tx.nativeUpdate(
      GatewayPaymentOperation,
      { id: claim.record.id, status: 'in_progress', attemptToken: claim.attemptToken },
      { status: 'succeeded', result, leaseExpiresAt: null, updatedAt: new Date() },
    )
    if (completed !== 1) {
      throw operationConflict(
        'payment_operation_claim_lost',
        claim.record.operationId,
        'Payment operation claim is no longer active',
      )
    }
    const settlement = await applyResult(tx)
<<<<<<< HEAD
    if (settlement.settledStatus !== result.status) {
      stored = { ...result, [SETTLED_STATUS_KEY]: settlement.settledStatus }
=======
    stored = settlement.storedResult ?? result
    const settledStatusDiffers = settlement.settledStatus !== result.status
    if (settledStatusDiffers || settlement.storedResult || settlement.reconciliationRequired) {
      stored = {
        ...stored,
        ...(settledStatusDiffers || settlement.reconciliationRequired ? { [SETTLED_STATUS_KEY]: settlement.settledStatus } : {}),
        ...(settlement.reconciliationRequired ? { [RECONCILIATION_REQUIRED_KEY]: true } : {}),
      }
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))
      await tx.nativeUpdate(
        GatewayPaymentOperation,
        { id: claim.record.id, status: 'succeeded', attemptToken: claim.attemptToken },
        { result: stored },
      )
    }
    await tx.flush()
    return settlement.statusChanged
  }, { clear: true })
  Object.assign(claim.record, { status: 'succeeded', result: stored, leaseExpiresAt: null })
  return statusChanged
}

export async function failPaymentOperation(
  em: EntityManager,
  claim: ClaimedPaymentOperation,
): Promise<void> {
  const failed = await em.nativeUpdate(
    GatewayPaymentOperation,
    { id: claim.record.id, status: 'in_progress', attemptToken: claim.attemptToken },
    { status: 'failed', leaseExpiresAt: null, updatedAt: new Date() },
  )
  if (failed === 1) {
    Object.assign(claim.record, { status: 'failed', leaseExpiresAt: null })
  }
}
