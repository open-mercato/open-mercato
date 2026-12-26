import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { randomUUID } from 'node:crypto'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  getGatewayAdapter,
  type CreateSessionInput,
  type CreateSessionResult,
  type CaptureResult,
  type RefundResult,
  type CancelResult,
  type GatewayAdapter,
  type GatewayPaymentStatus,
  type PaymentGatewayPresentationRequest,
  type PaymentOrderTotalResolver,
  type UnifiedPaymentStatus,
} from '@open-mercato/shared/modules/payment_gateways/types'
import type { CredentialsService } from '../../integrations/lib/credentials-service'
import type { IntegrationStateService } from '../../integrations/lib/state-service'
import type { IntegrationLogService } from '../../integrations/lib/log-service'
import { conflict, CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { transactionNotFound } from './transaction-not-found'
import { GatewayPaymentOperation, GatewaySessionInitialization, GatewayTransaction } from '../data/entities'
import { canApplyManualAction, isValidTransition, type ManualGatewayAction } from './status-machine'
import { emitPaymentGatewayEvent } from '../events'
import { readGatewayMetadata, readWebhookLog } from './transaction-fields'
import { reconcileSessionAmountWithOrder, resolveConflictTranslator } from './order-amount-reconciliation'
import {
  alignCapturedAmountWithStatus,
<<<<<<< HEAD
  assertNothingCapturedBeforeCancel,
  assertCaptureWithinRemaining,
  formatAmountUnits,
  parseAmountUnits,
  releaseCaptureAmount,
  reserveCaptureAmount,
  settleCapturedAmount,
=======
  alignRefundedAmountWithStatus,
  assertCaptureWithinRemainingExact,
  assertNothingCapturedBeforeCancel,
  assertRefundWithinRemainingExact,
  hasCapturedOrReservedFunds,
  releaseCaptureAmountExact,
  releaseRefundAmountExact,
  reserveCaptureAmountExact,
  reserveRefundAmountExact,
  settleCapturedAmountExact,
  settleRefundedAmountExact,
>>>>>>> ca5dc03bfd (fix(payment_gateways): cap refunds at the captured amount (#13996) (#14302))
} from './capture-ledger'
import {
  completePaymentOperation,
  failPaymentOperation,
  preparePaymentOperation,
} from './payment-operation-idempotency'
import {
  buildPaymentSessionOperationKey,
  claimPaymentSessionInitialization,
  findPaymentSessionInitialization,
  reclaimPaymentSessionInitialization,
  refreshPaymentSessionInitialization,
  releasePaymentSessionInitialization,
} from './session-idempotency'

const PAYMENT_SESSION_CLAIM_STALE_MS = 30_000
const PAYMENT_SESSION_WAIT_INTERVAL_MS = 25
const logger = createLogger('payment_gateways').child({ component: 'gateway-service' })

const manualActionStatusErrors = {
  capture: ['payment_gateways.errors.captureStatus', 'Cannot capture a payment in status "{status}"'],
  refund: ['payment_gateways.errors.refundStatus', 'Cannot refund a payment in status "{status}"'],
  cancel: ['payment_gateways.errors.cancelStatus', 'Cannot cancel a payment in status "{status}"'],
} as const

function assertManualActionAllowed(action: ManualGatewayAction, transaction: GatewayTransaction, translate: TranslateWithFallbackFn): void {
  const current = transaction.unifiedStatus as UnifiedPaymentStatus
  if (!canApplyManualAction(action, current)) {
    const [key, fallback] = manualActionStatusErrors[action]
    throw new CrudHttpError(409, {
      code: 'payment_invalid_status',
      error: translate(key, fallback, { status: translate(`payment_gateways.status.${current}`, current) }),
    })
  }
}

function applyAdapterResultStatus(
  action: ManualGatewayAction,
  transaction: GatewayTransaction,
  resultStatus: UnifiedPaymentStatus,
): boolean {
  const current = transaction.unifiedStatus as UnifiedPaymentStatus
  if (resultStatus === current) return false
  if (isValidTransition(resultStatus, current)) return false
  if (!isValidTransition(current, resultStatus)) {
    throw conflict(
      `Gateway returned status "${resultStatus}" which is not a valid transition from "${current}" for ${action}`,
    )
  }
  transaction.unifiedStatus = resultStatus
  return true
}

export interface PaymentGatewayServiceDeps {
  em: EntityManager
  integrationCredentialsService: CredentialsService
  integrationStateService?: IntegrationStateService
  integrationLogService?: IntegrationLogService
  /**
   * Optional seam supplied by the module that owns orders (`sales` by default).
   * When absent, session amounts cannot be reconciled and are accepted as-is.
   */
  paymentOrderTotalResolver?: PaymentOrderTotalResolver | null
  sessionClaimOptions?: {
    staleAfterMs?: number
    heartbeatIntervalMs?: number
    pollIntervalMs?: number
  }
}

export interface CreatePaymentSessionInput {
  providerKey: string
  paymentId: string
  idempotencyKey?: string
  orderId?: string
  amount: number
  currencyCode: string
  captureMethod?: 'automatic' | 'manual'
  paymentTypes?: string[]
  description?: string
  successUrl?: string
  cancelUrl?: string
  metadata?: Record<string, unknown>
  presentation?: PaymentGatewayPresentationRequest
  organizationId: string
  tenantId: string
}

export function createPaymentGatewayService(deps: PaymentGatewayServiceDeps) {
  const { em, integrationCredentialsService, integrationLogService } = deps
  const claimStaleAfterMs = Math.max(1, deps.sessionClaimOptions?.staleAfterMs ?? PAYMENT_SESSION_CLAIM_STALE_MS)
  const claimHeartbeatIntervalMs = Math.max(
    1,
    deps.sessionClaimOptions?.heartbeatIntervalMs ?? Math.floor(claimStaleAfterMs / 3),
  )
  const claimPollIntervalMs = Math.max(1, deps.sessionClaimOptions?.pollIntervalMs ?? PAYMENT_SESSION_WAIT_INTERVAL_MS)

  async function findTransactionOrThrow(
    transactionId: string,
    scope: { organizationId: string; tenantId: string },
    targetEm: EntityManager = em,
    options?: { lockMode?: LockMode },
  ): Promise<GatewayTransaction> {
    const transaction = await findOneWithDecryption(
      targetEm,
      GatewayTransaction,
      {
        id: transactionId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      },
      options,
      scope,
    )
    if (!transaction) {
      const translate = await resolveConflictTranslator()
      throw transactionNotFound(translate('payment_gateways.errors.transactionNotFound', 'Transaction not found'))
    }
    return transaction
  }

  async function withFreshCancelIdentityMap<TResult>(
    run: (transactionEm: EntityManager) => Promise<TResult>,
  ): Promise<TResult> {
    return em.fork({ clear: true }).transactional(run)
  }

  function readProviderSessionId(transaction: GatewayTransaction): string {
    if (typeof transaction.providerSessionId === 'string' && transaction.providerSessionId.trim().length > 0) {
      return transaction.providerSessionId
    }
    throw new Error('Transaction is missing provider session id')
  }

  async function emitStatusEvent(status: UnifiedPaymentStatus, payload: Record<string, unknown> & { tenantId: string; organizationId: string }) {
    type PaymentGatewayEventId = Parameters<typeof emitPaymentGatewayEvent>[0]
    const eventMap: Partial<Record<UnifiedPaymentStatus, PaymentGatewayEventId>> = {
      authorized: 'payment_gateways.payment.authorized',
      captured: 'payment_gateways.payment.captured',
      failed: 'payment_gateways.payment.failed',
      refunded: 'payment_gateways.payment.refunded',
      cancelled: 'payment_gateways.payment.cancelled',
    }
    const eventId = eventMap[status]
    if (!eventId) return
    await emitPaymentGatewayEvent(eventId, payload, { tenantId: payload.tenantId, organizationId: payload.organizationId })
  }

  async function writeTransactionLog(
    providerKey: string,
    scope: { organizationId: string; tenantId: string },
    transactionId: string,
    level: 'info' | 'warn' | 'error',
    message: string,
    payload?: Record<string, unknown> | null,
    code?: string | null,
  ) {
    if (!integrationLogService) return
    await integrationLogService.write({
      integrationId: `gateway_${providerKey}`,
      scopeEntityType: 'payment_transaction',
      scopeEntityId: transactionId,
      level,
      message,
      code,
      payload: payload ?? null,
    }, scope)
  }

  async function resolveAdapterAndCredentials(providerKey: string, scope: { organizationId: string; tenantId: string }) {
    const integrationId = `gateway_${providerKey}`
    const selectedVersion = deps.integrationStateService
      ? await deps.integrationStateService.resolveApiVersion(integrationId, scope)
      : undefined
    const adapter = getGatewayAdapter(providerKey, selectedVersion)
    if (!adapter) {
      const message = selectedVersion
        ? `No gateway adapter registered for provider: ${providerKey} (version: ${selectedVersion})`
        : `No gateway adapter registered for provider: ${providerKey}`
      throw new CrudHttpError(422, { error: message })
    }
    const credentials = await integrationCredentialsService.resolve(integrationId, scope) ?? {}

    return { adapter, credentials }
  }

  type ManualOperationResult = CaptureResult | RefundResult | CancelResult

  async function executeManualOperation<TResult extends ManualOperationResult>(input: {
    action: ManualGatewayAction
    transactionId: string
    operationId?: string
    payload: Record<string, unknown>
    scope: { organizationId: string; tenantId: string }
    assertInitialAllowed?: (transaction: GatewayTransaction) => void
    beforeInvoke?: (context: { transaction: GatewayTransaction; operation: GatewayPaymentOperation }) => Promise<void>
    releaseOnFailure?: (context: {
      transaction: GatewayTransaction
      operation: GatewayPaymentOperation
      providerInvoked: boolean
    }) => Promise<void>
    invoke: (context: {
      adapter: GatewayAdapter
      credentials: Record<string, unknown>
      transaction: GatewayTransaction
      idempotencyKey: string
    }) => Promise<TResult>
    applyResult: (transaction: GatewayTransaction, result: TResult) => void
    afterCommit: (transaction: GatewayTransaction, result: TResult) => Promise<void>
  }): Promise<TResult> {
    const transaction = await findTransactionOrThrow(input.transactionId, input.scope)
    const translate = await resolveConflictTranslator()
    const prepared = await preparePaymentOperation({
      em,
      transactionId: transaction.id,
      providerKey: transaction.providerKey,
      action: input.action,
      operationId: input.operationId,
      payload: input.payload,
      scope: input.scope,
      assertInitialAllowed: () => {
        assertManualActionAllowed(input.action, transaction, translate)
        input.assertInitialAllowed?.(transaction)
      },
    })
    if (prepared.kind === 'completed') {
      if (prepared.result.status !== transaction.unifiedStatus) {
        throw conflict(
          `Cannot replay ${input.action} because the payment status has changed since the operation completed`,
        )
      }
      return prepared.result as unknown as TResult
    }

    const operation = prepared.claim.record
    // Everything after this flips to true is post-settlement: the provider moved the money and the
    // completion transaction committed it. A later event or logging failure must not undo either,
    // so the failure path below only runs while the operation can still be rolled back.
    let settled = false
    // Flips once the provider call returned, so the failure path can tell "the provider never
    // moved the money" from "the provider moved it and only our bookkeeping failed" — the two
    // cases need opposite rollback decisions.
    let providerInvoked = false
    try {
      await input.beforeInvoke?.({ transaction, operation })
      const { adapter, credentials } = await resolveAdapterAndCredentials(
        transaction.providerKey,
        { organizationId: transaction.organizationId, tenantId: transaction.tenantId },
      )
      const invokeAndComplete = async (targetEm: EntityManager, currentTransaction: GatewayTransaction) => {
        const result = await input.invoke({
          adapter,
          credentials,
          transaction: currentTransaction,
          idempotencyKey: prepared.claim.providerIdempotencyKey,
        })
        providerInvoked = true
        const statusChanged = await completePaymentOperation(
          targetEm,
          prepared.claim,
          result as unknown as Record<string, unknown>,
          async (tx) => {
            const current = await findTransactionOrThrow(input.transactionId, input.scope, tx)
            const changed = applyAdapterResultStatus(input.action, current, result.status)
            input.applyResult(current, result)
            return changed
          },
        )
        return { result, statusChanged }
      }
      const { result, statusChanged } = input.action === 'cancel'
        ? await withFreshCancelIdentityMap(async (tx) => {
          const current = await findTransactionOrThrow(input.transactionId, input.scope, tx, {
            lockMode: LockMode.PESSIMISTIC_WRITE,
          })
          assertManualActionAllowed(input.action, current, translate)
          if (parseAmountUnits(current.capturedAmount) > 0n) {
            throw new CrudHttpError(409, {
              code: 'payment_cancel_captured_funds',
              error: translate(
                'payment_gateways.errors.cancelCaptureConflict',
                'Cannot cancel a payment with captured funds or an outstanding capture reservation.',
              ),
            })
          }
          input.assertInitialAllowed?.(current)
          return invokeAndComplete(tx, current)
        })
        : await invokeAndComplete(em, transaction)
      settled = true
      if (statusChanged) {
        await emitStatusEvent(result.status, {
          transactionId: transaction.id,
          paymentId: transaction.paymentId,
          providerKey: transaction.providerKey,
          organizationId: transaction.organizationId,
          tenantId: transaction.tenantId,
        })
      }
      await input.afterCommit(transaction, result)
      return result
    } catch (error: unknown) {
      if (!settled) {
        if (input.releaseOnFailure) {
          await input.releaseOnFailure({ transaction, operation, providerInvoked }).catch(() => undefined)
        }
        await Promise.allSettled([failPaymentOperation(em, prepared.claim)])
      }
      throw error
    }
  }

  function createGatewayTransaction(
    manager: EntityManager,
    input: CreatePaymentSessionInput,
    session: CreateSessionResult,
    id?: string,
  ): GatewayTransaction {
    const data = {
      paymentId: input.paymentId,
      providerKey: input.providerKey,
      providerSessionId: session.sessionId,
      unifiedStatus: session.status,
      redirectUrl: session.redirectUrl
        ?? (session.clientSession?.type === 'redirect' ? session.clientSession.redirectUrl : null),
      clientSecret: session.clientSecret ?? null,
      amount: String(input.amount),
      // An automatic-capture session comes back already captured, so the ledger has to start
      // at the full amount — otherwise a later manual capture would look like the first one.
<<<<<<< HEAD
      capturedAmount: session.status === 'captured' ? String(input.amount) : '0',
=======
      capturedAmount: session.status === 'captured' ? (resolveExactDecimal(input.amountExact, input.amount) ?? '0') : '0',
      refundedAmount: '0',
>>>>>>> ca5dc03bfd (fix(payment_gateways): cap refunds at the captured amount (#13996) (#14302))
      currencyCode: input.currencyCode,
      gatewayMetadata: {
        ...(session.providerData ?? {}),
        ...(session.clientSession ? { clientSession: session.clientSession } : {}),
      },
      organizationId: input.organizationId,
      tenantId: input.tenantId,
      deletedAt: null,
    }
    return id
      ? manager.create(GatewayTransaction, { id, ...data })
      : manager.create(GatewayTransaction, data)
  }

  function restoreSession(transaction: GatewayTransaction): CreateSessionResult {
    const metadata = readGatewayMetadata(transaction.gatewayMetadata)
    const { clientSession, ...providerData } = metadata
    return {
      sessionId: readProviderSessionId(transaction),
      status: transaction.unifiedStatus as UnifiedPaymentStatus,
      ...(transaction.clientSecret ? { clientSecret: transaction.clientSecret } : {}),
      ...(transaction.redirectUrl ? { redirectUrl: transaction.redirectUrl } : {}),
      ...(Object.keys(providerData).length > 0 ? { providerData } : {}),
      ...(clientSession && typeof clientSession === 'object'
        ? { clientSession: clientSession as CreateSessionResult['clientSession'] }
        : {}),
    }
  }

  async function recordCreatedSession(
    transaction: GatewayTransaction,
    input: CreatePaymentSessionInput,
    scope: { organizationId: string; tenantId: string },
  ): Promise<void> {
    await emitPaymentGatewayEvent('payment_gateways.session.created', {
      transactionId: transaction.id,
      paymentId: transaction.paymentId,
      providerKey: transaction.providerKey,
      status: transaction.unifiedStatus,
      organizationId: transaction.organizationId,
      tenantId: transaction.tenantId,
    })
    await writeTransactionLog(
      transaction.providerKey,
      scope,
      transaction.id,
      'info',
      'Payment session created',
      {
        paymentId: transaction.paymentId,
        providerSessionId: transaction.providerSessionId,
        status: transaction.unifiedStatus,
        amount: input.amount,
        currencyCode: input.currencyCode,
      },
    )
  }

  function startClaimHeartbeat(
    ownership: { id: string; claimToken: string },
    scope: { organizationId: string; tenantId: string },
  ): () => Promise<void> {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let pendingRefresh = Promise.resolve()

    const schedule = () => {
      timer = setTimeout(() => {
        pendingRefresh = refreshPaymentSessionInitialization(em, ownership, scope, new Date())
          .then(
            (refreshed) => {
              if (refreshed && !stopped) schedule()
            },
            () => {
              if (!stopped) schedule()
            },
          )
      }, claimHeartbeatIntervalMs)
    }
    schedule()

    return async () => {
      stopped = true
      if (timer) clearTimeout(timer)
      await pendingRefresh
    }
  }

  return {
    async createPaymentSession(input: CreatePaymentSessionInput): Promise<{ transaction: GatewayTransaction; session: CreateSessionResult }> {
      const scope = { organizationId: input.organizationId, tenantId: input.tenantId }
      await reconcileSessionAmountWithOrder({
        orderId: input.orderId,
        amount: input.amount,
        currencyCode: input.currencyCode,
        scope,
        resolver: deps.paymentOrderTotalResolver,
      })
      const { adapter, credentials } = await resolveAdapterAndCredentials(input.providerKey, scope)

      const sessionInput: CreateSessionInput = {
        paymentId: input.paymentId,
        orderId: input.orderId,
        idempotencyKey: input.idempotencyKey,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        amount: input.amount,
        currencyCode: input.currencyCode,
        captureMethod: input.captureMethod,
        paymentTypes: input.paymentTypes,
        description: input.description,
        successUrl: input.successUrl,
        cancelUrl: input.cancelUrl,
        metadata: input.metadata,
        presentation: input.presentation,
        credentials,
      }

      if (!input.idempotencyKey) {
        const session = await adapter.createSession(sessionInput)
        const transaction = createGatewayTransaction(em, input, session)
        await em.persist(transaction).flush()
        await recordCreatedSession(transaction, input, scope)
        return { transaction, session }
      }

      const operationKey = buildPaymentSessionOperationKey({
        idempotencyKey: input.idempotencyKey,
        paymentId: input.paymentId,
        providerKey: input.providerKey,
        scope,
      })
      while (true) {
        const existing = await findPaymentSessionInitialization(em, operationKey, input.providerKey, scope)
        if (existing?.gatewayTransactionId) {
          const transaction = await findOneWithDecryption(
            em.fork(),
            GatewayTransaction,
            {
              id: existing.gatewayTransactionId,
              organizationId: scope.organizationId,
              tenantId: scope.tenantId,
              deletedAt: null,
            },
            undefined,
            scope,
          )
          if (!transaction) {
            throw new Error('[internal] Completed payment session is missing its gateway transaction')
          }
          return { transaction, session: restoreSession(transaction) }
        }

        const claimedAt = new Date()
        const staleBefore = new Date(claimedAt.getTime() - claimStaleAfterMs)
        const ownership = existing
          ? await reclaimPaymentSessionInitialization(em, existing, scope, claimedAt, staleBefore)
          : await claimPaymentSessionInitialization(em, operationKey, input.providerKey, scope, claimedAt)

        if (!ownership) {
          await new Promise((resolve) => setTimeout(resolve, claimPollIntervalMs))
          continue
        }

        let session: CreateSessionResult
        const stopHeartbeat = startClaimHeartbeat(ownership, scope)
        try {
          session = await adapter.createSession({ ...sessionInput, idempotencyKey: operationKey })
        } catch (error) {
          try {
            await releasePaymentSessionInitialization(em, ownership, scope)
          } catch (releaseError) {
            logger.warn('Failed to release payment session initialization claim', {
              claimId: ownership.id,
              providerKey: input.providerKey,
              err: releaseError,
            })
          }
          throw error
        } finally {
          await stopHeartbeat()
        }

        const transactionId = randomUUID()
        const transaction = await em.fork().transactional(async (transactionEm) => {
          const finalizedRows = await transactionEm.nativeUpdate(
            GatewaySessionInitialization,
            {
              id: ownership.id,
              claimToken: ownership.claimToken,
              gatewayTransactionId: null,
              organizationId: scope.organizationId,
              tenantId: scope.tenantId,
            },
            {
              gatewayTransactionId: transactionId,
              claimToken: null,
              claimedAt: null,
              updatedAt: new Date(),
            },
          )
          if (finalizedRows === 0) return null
          const created = createGatewayTransaction(transactionEm, input, session, transactionId)
          await transactionEm.persist(created).flush()
          return created
        })

        if (!transaction) {
          continue
        }
        await recordCreatedSession(transaction, input, scope)
        return { transaction, session }
      }
    },

    async capturePayment(
      transactionId: string,
      amount: number | undefined,
      scope: { organizationId: string; tenantId: string },
      operationId?: string,
    ): Promise<CaptureResult> {
      let reservedUnits: bigint | null = null
      let providerAmount = amount
      return executeManualOperation({
        action: 'capture',
        transactionId,
        operationId,
        payload: { amount: amount ?? null },
        scope,
        assertInitialAllowed: (transaction) => { assertCaptureWithinRemaining(transaction, amount) },
        beforeInvoke: async ({ transaction, operation }) => {
          const alreadyCapturedUnits = parseAmountUnits(transaction.capturedAmount)
          reservedUnits = await reserveCaptureAmount(em, { transaction, operation, amount, scope })
          // "Capture the rest" has to name the remaining amount once part of the authorization is
          // already captured, otherwise the provider would capture the full amount a second time.
          if (amount === undefined && alreadyCapturedUnits > 0n) {
            providerAmount = Number(formatAmountUnits(reservedUnits))
          }
        },
        // The slice goes back only while the provider has not been called yet. Once the capture
        // call returned, the money may already have moved and only the completion transaction
        // failed, so releasing would reopen the authorization for a fresh operation id and allow an
        // over-capture. Holding the reservation is the conservative outcome: a retry of this same
        // operation id reuses both the reservation and the provider idempotency key, so the provider
        // itself collapses the duplicate.
        releaseOnFailure: async ({ transaction, operation, providerInvoked }) => {
          if (reservedUnits === null) return
          if (providerInvoked) {
            await writeTransactionLog(
              transaction.providerKey,
              { organizationId: transaction.organizationId, tenantId: transaction.tenantId },
              transaction.id,
              'warn',
              'Capture reservation stays outstanding because the provider call already returned',
              { operationId: operation.operationId, reservedAmount: formatAmountUnits(reservedUnits) },
            )
            return
          }
          const released = await releaseCaptureAmount(em, { transactionId, operation, reservedUnits, scope })
          if (released) return
          await writeTransactionLog(
            transaction.providerKey,
            { organizationId: transaction.organizationId, tenantId: transaction.tenantId },
            transaction.id,
            'warn',
            'Capture reservation stays outstanding after a failed capture',
            { operationId: operation.operationId, reservedAmount: formatAmountUnits(reservedUnits) },
          )
        },
        invoke: ({ adapter, credentials, transaction, idempotencyKey }) => adapter.capture({
          sessionId: readProviderSessionId(transaction),
          amount: providerAmount,
          credentials,
          idempotencyKey,
        }),
        applyResult: (transaction, result) => {
          transaction.gatewayMetadata = {
            ...readGatewayMetadata(transaction.gatewayMetadata),
            captureResult: result.providerData,
          }
          if (reservedUnits !== null) settleCapturedAmount(transaction, reservedUnits, result.capturedAmount)
        },
        afterCommit: (transaction, result) => writeTransactionLog(
          transaction.providerKey,
          { organizationId: transaction.organizationId, tenantId: transaction.tenantId },
          transaction.id,
          'info',
          'Payment captured',
          { amount: amount ?? null, status: result.status, capturedAmount: result.capturedAmount },
        ),
      })
    },

    async refundPayment(
      transactionId: string,
      amount: number | undefined,
      reason: string | undefined,
      scope: { organizationId: string; tenantId: string },
      operationId?: string,
    ): Promise<RefundResult> {
      let reservedAmount: string | null = null
      let providerAmountExact = amount === undefined ? undefined : (resolveExactDecimal(amount, null) ?? undefined)
      return executeManualOperation({
        action: 'refund',
        transactionId,
        operationId,
        payload: { amount: amount ?? null, reason: reason ?? null },
        scope,
<<<<<<< HEAD
        invoke: ({ adapter, credentials, transaction, idempotencyKey }) => adapter.refund({
          sessionId: readProviderSessionId(transaction),
          amount,
          reason,
          credentials,
          idempotencyKey,
        }),
=======
        assertInitialAllowed: (transaction) => { assertRefundWithinRemainingExact(transaction, amount) },
        beforeInvoke: async ({ transaction, operation }) => {
          const alreadyRefunded = toDecimal(resolveExactDecimal(transaction.refundedAmount, null) ?? 0)
          reservedAmount = await reserveRefundAmountExact(em, { transaction, operation, amount, scope })
          // "Refund the rest" has to name the remaining amount once part of the capture is
          // already refunded, otherwise the provider would refund the full captured amount again.
          if (amount === undefined && alreadyRefunded.gt(0)) {
            providerAmountExact = reservedAmount
          }
        },
        releaseOnFailure: async ({ transaction, operation, providerInvoked }) => {
          if (reservedAmount === null) return
          if (providerInvoked) {
            await writeTransactionLog(
              transaction.providerKey,
              { organizationId: transaction.organizationId, tenantId: transaction.tenantId },
              transaction.id,
              'warn',
              'Refund reservation stays outstanding because the provider call already returned',
              { operationId: operation.operationId, reservedAmount },
            )
            return
          }
          const released = await releaseRefundAmountExact(em, { transactionId, operation, reservedAmount, scope })
          if (released) return
          await writeTransactionLog(
            transaction.providerKey,
            { organizationId: transaction.organizationId, tenantId: transaction.tenantId },
            transaction.id,
            'warn',
            'Refund reservation stays outstanding after a failed refund',
            { operationId: operation.operationId, reservedAmount },
          )
        },
        invoke: async ({ adapter, credentials, transaction, idempotencyKey }) => {
          const requestedAmountExact = providerAmountExact
          const result = await adapter.refund({
            sessionId: readProviderSessionId(transaction),
            amount: requestedAmountExact === undefined ? undefined : decimalToNumber(requestedAmountExact),
            amountExact: requestedAmountExact,
            reason,
            credentials,
            idempotencyKey,
          })
          const refundedAmountExact = resolveExactDecimal(result.refundedAmountExact ?? requestedAmountExact ?? reservedAmount, result.refundedAmount)
          return refundedAmountExact === null ? result : { ...result, refundedAmountExact }
        },
>>>>>>> ca5dc03bfd (fix(payment_gateways): cap refunds at the captured amount (#13996) (#14302))
        applyResult: (transaction, result) => {
          transaction.gatewayRefundId = result.refundId
          transaction.gatewayMetadata = {
            ...readGatewayMetadata(transaction.gatewayMetadata),
            refundResult: result.providerData,
          }
          if (reservedAmount !== null) {
            settleRefundedAmountExact(
              transaction,
              reservedAmount,
              resolveExactDecimal(result.refundedAmountExact, result.refundedAmount) ?? undefined,
            )
          }
        },
        afterCommit: (transaction, result) => writeTransactionLog(
          transaction.providerKey,
          { organizationId: transaction.organizationId, tenantId: transaction.tenantId },
          transaction.id,
          'info',
          'Payment refunded',
          { amount: amount ?? null, reason: reason ?? null, status: result.status, refundId: result.refundId },
        ),
      })
    },

    async cancelPayment(
      transactionId: string,
      reason: string | undefined,
      scope: { organizationId: string; tenantId: string },
      operationId?: string,
    ): Promise<CancelResult> {
      const translate = await resolveConflictTranslator()
      return executeManualOperation({
        action: 'cancel',
        transactionId,
        operationId,
        payload: { reason: reason ?? null },
        scope,
        assertInitialAllowed: (transaction) => { assertNothingCapturedBeforeCancel(transaction, translate) },
        beforeInvoke: async () => {
          const current = await findTransactionOrThrow(transactionId, scope, em.fork())
          assertNothingCapturedBeforeCancel(current, translate)
        },
        invoke: ({ adapter, credentials, transaction, idempotencyKey }) => adapter.cancel({
          sessionId: readProviderSessionId(transaction),
          reason,
          credentials,
          idempotencyKey,
        }),
        applyResult: () => {},
        afterCommit: (transaction, result) => writeTransactionLog(
          transaction.providerKey,
          { organizationId: transaction.organizationId, tenantId: transaction.tenantId },
          transaction.id,
          'info',
          'Payment cancelled',
          { reason: reason ?? null, status: result.status },
        ),
      })
    },

    async getPaymentStatus(transactionId: string, scope: { organizationId: string; tenantId: string }): Promise<GatewayPaymentStatus> {
      const transaction = await findTransactionOrThrow(transactionId, scope)
<<<<<<< HEAD
      const { adapter, credentials } = await resolveAdapterAndCredentials(
=======
      let status: GatewayPaymentStatus
      try {
        const { adapter, credentials } = await resolveAdapterAndCredentials(
          transaction.providerKey,
          { organizationId: transaction.organizationId, tenantId: transaction.tenantId },
        )
        const currencyCode = transaction.currencyCode?.trim().toUpperCase()
        const currencyDecimalPlaces = resolveIsoCurrencyDecimalPlaces(currencyCode)
        const amount = parseDecimal(transaction.amount)
        const expectedAmount = amount && currencyCode && currencyDecimalPlaces !== null
          ? restoreMoney({ amount: amount.toFixed(), currencyCode, currencyDecimalPlaces })
          : null
        status = await adapter.getStatus({
          sessionId: readProviderSessionId(transaction),
          credentials,
          expectedAmount,
        })
      } catch (error) {
        try {
          await stampLastPolledAt(transaction, new Date())
        } catch (stampError) {
          logger.warn('Failed to record last poll time after a failed status read', {
            transactionId: transaction.id,
            providerKey: transaction.providerKey,
            err: stampError,
          })
        }
        throw error
      }

      const polledAt = new Date()
      if (status.status === transaction.unifiedStatus) {
        await stampLastPolledAt(transaction, polledAt)
        return status
      }

      // Use a fresh identity map so the locked reread cannot reuse the pre-poll transaction.
      const outcome = await em.fork().transactional(async (tx) => {
        const locked = await findTransactionOrThrow(transactionId, scope, tx, { lockMode: LockMode.PESSIMISTIC_WRITE })
        const lockedStatus = locked.unifiedStatus as UnifiedPaymentStatus
        if (status.status === 'cancelled' && hasCapturedOrReservedFunds(locked)) {
          return { applied: false, previousStatus: lockedStatus, retainedStatus: lockedStatus }
        }
        if (!isValidTransition(lockedStatus, status.status)) {
          return { applied: false, previousStatus: lockedStatus }
        }
        locked.unifiedStatus = status.status
        alignCapturedAmountWithStatus(locked, status.status)
        alignRefundedAmountWithStatus(locked, status.status)
        locked.gatewayStatus = status.status
        locked.gatewayMetadata = { ...readGatewayMetadata(locked.gatewayMetadata), statusResult: status.providerData ?? null }
        locked.lastPolledAt = polledAt
        await tx.flush()
        return { applied: true, previousStatus: lockedStatus }
      })

      if (!outcome.applied) {
        await stampLastPolledAt(transaction, polledAt)
        return outcome.retainedStatus ? { ...status, status: outcome.retainedStatus } : status
      }

      try {
        await findTransactionOrThrow(transactionId, scope, em, { refresh: true })
      } catch (refreshError) {
        logger.warn('Failed to re-read transaction after a polled status update', {
          transactionId,
          providerKey: transaction.providerKey,
          err: refreshError,
        })
        reportErrorSafely(refreshError, 'payment_gateways.poll_status_reread_failed')
      }
      await emitStatusEvent(status.status, {
        transactionId: transaction.id,
        paymentId: transaction.paymentId,
        providerKey: transaction.providerKey,
        previousStatus: outcome.previousStatus,
        organizationId: transaction.organizationId,
        tenantId: transaction.tenantId,
      }, transaction)
      await writeTransactionLog(
>>>>>>> ca5dc03bfd (fix(payment_gateways): cap refunds at the captured amount (#13996) (#14302))
        transaction.providerKey,
        { organizationId: transaction.organizationId, tenantId: transaction.tenantId },
      )

      const status = await adapter.getStatus({
        sessionId: readProviderSessionId(transaction),
        credentials,
      })

      if (status.status !== transaction.unifiedStatus && isValidTransition(transaction.unifiedStatus as UnifiedPaymentStatus, status.status)) {
        const previousStatus = transaction.unifiedStatus
        transaction.unifiedStatus = status.status
        alignCapturedAmountWithStatus(transaction, status.status)
        transaction.gatewayStatus = status.status
        transaction.gatewayMetadata = { ...readGatewayMetadata(transaction.gatewayMetadata), statusResult: status.providerData ?? null }
        transaction.lastPolledAt = new Date()
        await em.flush()
        await emitStatusEvent(status.status, {
          transactionId: transaction.id,
          paymentId: transaction.paymentId,
          providerKey: transaction.providerKey,
          previousStatus,
          organizationId: transaction.organizationId,
          tenantId: transaction.tenantId,
        })
        await writeTransactionLog(
          transaction.providerKey,
          { organizationId: transaction.organizationId, tenantId: transaction.tenantId },
          transaction.id,
          'info',
          'Payment status updated by poller',
          {
            previousStatus,
            nextStatus: status.status,
          },
        )
      }

      return status
    },

    async syncTransactionStatus(transactionId: string, update: {
      unifiedStatus: UnifiedPaymentStatus
      providerStatus?: string
      providerData?: Record<string, unknown>
      webhookEvent?: {
        eventType: string
        idempotencyKey: string
        processed: boolean
        receivedAt?: string
      }
    }, scope: { organizationId: string; tenantId: string }): Promise<void> {
<<<<<<< HEAD
      const transaction = await findTransactionOrThrow(transactionId, scope)
      const currentStatus = transaction.unifiedStatus as UnifiedPaymentStatus
      const canTransition = isValidTransition(currentStatus, update.unifiedStatus)
      const shouldApplyStatus = canTransition && update.unifiedStatus !== currentStatus
      const previousStatus = transaction.unifiedStatus
=======
      const { transaction, previousStatus, impliedCaptureStatus, shouldApplyStatus } = await em.fork().transactional(async (tx) => {
        const locked = await findTransactionOrThrow(transactionId, scope, tx, { lockMode: LockMode.PESSIMISTIC_WRITE })
        const currentStatus = locked.unifiedStatus as UnifiedPaymentStatus
        const recoverableFailure = currentStatus === 'failed' && wasRetryableFailure(locked)
        const isTerminalUncaptured = currentStatus === 'expired' || currentStatus === 'cancelled' || currentStatus === 'failed'
        const canRecoverCapture = recoverableFailure || (isTerminalUncaptured && update.webhookEvent?.processed === true)
        const implied = resolveImpliedCaptureStatus(canRecoverCapture ? 'pending' : currentStatus, update.unifiedStatus)
        const recordsProviderCapture = update.unifiedStatus === 'captured' && canRecoverCapture
        const cancellationWouldHideCapturedFunds = update.unifiedStatus === 'cancelled' && hasCapturedOrReservedFunds(locked)
        const canTransition = !cancellationWouldHideCapturedFunds && (
          isValidTransition(currentStatus, update.unifiedStatus) || implied !== null || recordsProviderCapture
        )
        const applies = canTransition && update.unifiedStatus !== currentStatus
        if (applies) {
          if (implied) {
            alignCapturedAmountWithStatus(locked, implied)
            alignRefundedAmountWithStatus(locked, implied)
          }
          locked.unifiedStatus = update.unifiedStatus
          alignCapturedAmountWithStatus(locked, update.unifiedStatus)
          alignRefundedAmountWithStatus(locked, update.unifiedStatus)
        }
        if (applies || !recoverableFailure) {
          if (update.providerStatus) locked.gatewayStatus = update.providerStatus
          if (update.providerData) {
            locked.gatewayMetadata = mergeSanitizedWebhookMetadata(locked.gatewayMetadata, update.providerData)
          }
        }
        if (update.webhookEvent) {
          const webhookLog = readWebhookLog(locked.webhookLog)
          webhookLog.push({
            eventType: update.webhookEvent.eventType,
            receivedAt: update.webhookEvent.receivedAt ?? new Date().toISOString(),
            idempotencyKey: update.webhookEvent.idempotencyKey,
            unifiedStatus: update.unifiedStatus,
            processed: update.webhookEvent.processed,
          })
          locked.webhookLog = webhookLog
        }
        locked.lastWebhookAt = new Date()
        await tx.flush()
        return {
          transaction: locked,
          previousStatus: currentStatus,
          impliedCaptureStatus: applies ? implied : null,
          shouldApplyStatus: applies,
        }
      })
>>>>>>> ca5dc03bfd (fix(payment_gateways): cap refunds at the captured amount (#13996) (#14302))
      if (shouldApplyStatus) {
        transaction.unifiedStatus = update.unifiedStatus
        alignCapturedAmountWithStatus(transaction, update.unifiedStatus)
      }
      if (update.providerStatus) {
        transaction.gatewayStatus = update.providerStatus
      }
      if (update.providerData) {
        transaction.gatewayMetadata = { ...readGatewayMetadata(transaction.gatewayMetadata), ...update.providerData }
      }
      if (update.webhookEvent) {
        const webhookLog = readWebhookLog(transaction.webhookLog)
        webhookLog.push({
          eventType: update.webhookEvent.eventType,
          receivedAt: update.webhookEvent.receivedAt ?? new Date().toISOString(),
          idempotencyKey: update.webhookEvent.idempotencyKey,
          unifiedStatus: update.unifiedStatus,
          processed: update.webhookEvent.processed,
        })
        transaction.webhookLog = webhookLog
      }
      transaction.lastWebhookAt = new Date()
      await em.flush()
      if (shouldApplyStatus) {
        await emitStatusEvent(update.unifiedStatus, {
          transactionId: transaction.id,
          paymentId: transaction.paymentId,
          providerKey: transaction.providerKey,
          previousStatus,
          organizationId: transaction.organizationId,
          tenantId: transaction.tenantId,
        })
      }
      await writeTransactionLog(
        transaction.providerKey,
        { organizationId: transaction.organizationId, tenantId: transaction.tenantId },
        transaction.id,
        shouldApplyStatus ? 'info' : 'warn',
        shouldApplyStatus ? 'Payment status synchronized from webhook' : 'Webhook received with no status transition',
        {
          previousStatus,
          nextStatus: update.unifiedStatus,
          providerStatus: update.providerStatus ?? null,
          eventType: update.webhookEvent?.eventType ?? null,
          idempotencyKey: update.webhookEvent?.idempotencyKey ?? null,
        },
      )
    },

    async findTransaction(id: string, scope: { organizationId: string; tenantId: string }): Promise<GatewayTransaction | null> {
      return findOneWithDecryption(
        em,
        GatewayTransaction,
        {
          id,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
        },
        undefined,
        scope,
      )
    },

    async findTransactionBySessionId(
      providerSessionId: string,
      scope: { organizationId: string; tenantId: string },
      providerKey?: string,
    ): Promise<GatewayTransaction | null> {
      return findOneWithDecryption(
        em,
        GatewayTransaction,
        {
          providerSessionId,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
          ...(providerKey ? { providerKey } : {}),
        },
        undefined,
        scope,
      )
    },

    async listTransactionsForStatusPolling(scope?: {
      organizationId?: string
      tenantId?: string
      providerKey?: string
      limit?: number
    }): Promise<GatewayTransaction[]> {
      const where: Record<string, unknown> = {
        unifiedStatus: { $in: ['pending', 'authorized', 'partially_captured'] },
        deletedAt: null,
      }
      if (scope?.organizationId) where.organizationId = scope.organizationId
      if (scope?.tenantId) where.tenantId = scope.tenantId
      if (scope?.providerKey) where.providerKey = scope.providerKey

      return findWithDecryption(
        em,
        GatewayTransaction,
        where,
        {
          orderBy: { updatedAt: 'asc' },
          limit: scope?.limit ?? 100,
        },
        scope,
      )
    },
  }
}

export type PaymentGatewayService = ReturnType<typeof createPaymentGatewayService>
