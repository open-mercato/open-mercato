import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { restoreMoney, type MoneySnapshot } from '@open-mercato/shared/lib/money'
import type { UnifiedPaymentStatus } from '@open-mercato/shared/modules/payment_gateways/types'
import { decimalToString, parseDecimal, toDecimal, type DecimalValue } from '@open-mercato/shared/lib/decimal'
import { canApplyManualAction } from './status-machine'
import { readGatewayMetadata } from './transaction-fields'
import { GatewayPaymentOperation, GatewayTransaction } from '../data/entities'

type Scope = { organizationId: string; tenantId: string }

function formatAmountLabel(amount: DecimalValue): string {
  return decimalToString(amount)
}

function toLedgerAmount(value: string | number | null | undefined): DecimalValue {
  if (value === null || value === undefined) return toDecimal(0)
  const parsed = parseDecimal(value)
  if (!parsed) throw new Error(`[internal] Unsupported gateway amount value: ${String(value)}`)
  return parsed
}

function nonNegative(value: DecimalValue): DecimalValue {
  return value.lt(0) ? toDecimal(0) : value
}

function captureConflict(code: string, message: string): CrudHttpError {
  return new CrudHttpError(409, { error: message, code })
}

/** Exact decimal amounts of a capture request against its authorization. */
export type ExactCaptureAmounts = {
  authorizedAmount: DecimalValue
  capturedAmount: DecimalValue
  remainingAmount: DecimalValue
  requestedAmount: DecimalValue
}

/**
 * Resolves what a capture request means for the transaction's running total. An omitted
 * amount captures everything that is still authorized, not the original full amount.
 */
export function resolveCaptureAmountsExact(
  transaction: GatewayTransaction,
  amount: number | string | undefined,
): ExactCaptureAmounts {
  const authorizedAmount = toLedgerAmount(transaction.amount)
  const capturedAmount = toLedgerAmount(transaction.capturedAmount)
  const remainingAmount = authorizedAmount.minus(capturedAmount)
  return {
    authorizedAmount,
    capturedAmount,
    remainingAmount,
    requestedAmount: amount === undefined ? remainingAmount : toLedgerAmount(amount),
  }
}

/**
 * Rejects a capture whose amount would push the captured-to-date total past the authorized
 * amount. This is the cumulative ceiling: each individual request may look small, but the
 * sum of all captures against one authorization can never exceed it (#4487).
 */
export function assertCaptureWithinRemainingExact(
  transaction: GatewayTransaction,
  amount: number | string | undefined,
): ExactCaptureAmounts {
  const amounts = resolveCaptureAmountsExact(transaction, amount)
  if (amounts.remainingAmount.lte(0)) {
    throw captureConflict(
      'payment_capture_ceiling_exceeded',
      `Transaction is already fully captured (${formatAmountLabel(amounts.capturedAmount)} of ${formatAmountLabel(amounts.authorizedAmount)})`,
    )
  }
  if (amounts.requestedAmount.lte(0)) {
    throw captureConflict('payment_capture_amount_invalid', 'Capture amount must be greater than zero')
  }
  if (amounts.requestedAmount.gt(amounts.remainingAmount)) {
    throw captureConflict(
      'payment_capture_ceiling_exceeded',
      `Capture amount ${formatAmountLabel(amounts.requestedAmount)} exceeds the ${formatAmountLabel(amounts.remainingAmount)} still capturable on authorized amount ${formatAmountLabel(amounts.authorizedAmount)} (already captured ${formatAmountLabel(amounts.capturedAmount)})`,
    )
  }
  return amounts
}

/**
 * Claims the requested slice of the authorized amount before the provider is called, so two
 * concurrent captures can never both charge. The increment is a compare-and-swap on the
 * previous captured-to-date value: whoever loses it never reaches the adapter. The reserved
 * amount is stamped on the operation row in the same transaction, so a retry of the same
 * operation id reuses its reservation instead of reserving twice. Returns the reserved amount
 * as an exact decimal string.
 */
export async function reserveCaptureAmountExact(em: EntityManager, input: {
  transaction: GatewayTransaction
  operation: GatewayPaymentOperation
  amount: number | string | undefined
  scope: Scope
}): Promise<string> {
  if (input.operation.reservedAmount !== null && input.operation.reservedAmount !== undefined) {
    return decimalToString(toLedgerAmount(input.operation.reservedAmount))
  }
  const amounts = assertCaptureWithinRemainingExact(input.transaction, input.amount)
  const previousCapturedAmount = input.transaction.capturedAmount
  const previousStatus = input.transaction.unifiedStatus
  const reservedAmount = decimalToString(amounts.requestedAmount)
  const nextCapturedAmount = decimalToString(amounts.capturedAmount.plus(amounts.requestedAmount))

  await em.transactional(async (tx) => {
    const where = {
      id: input.transaction.id,
      ...input.scope,
      deletedAt: null,
      capturedAmount: previousCapturedAmount,
      unifiedStatus: previousStatus,
    }
    const current = await findOneWithDecryption(tx, GatewayTransaction, where,
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, input.scope)
    const capturable = current && canApplyManualAction('capture', current.unifiedStatus as UnifiedPaymentStatus)
      && readGatewayMetadata(current.gatewayMetadata).finalCapture !== true
    const reserved = capturable
      ? await tx.nativeUpdate(GatewayTransaction, where, { capturedAmount: nextCapturedAmount, updatedAt: new Date() })
      : 0
    if (reserved !== 1) {
      throw captureConflict(
        'payment_capture_reservation_conflict',
        'This transaction changed while the capture amount was being reserved; re-read it and retry with the remaining amount',
      )
    }
    const stamped = await tx.nativeUpdate(
      GatewayPaymentOperation,
      {
        id: input.operation.id,
        organizationId: input.scope.organizationId,
        tenantId: input.scope.tenantId,
        reservedAmount: null,
      },
      { reservedAmount, updatedAt: new Date() },
    )
    if (stamped !== 1) {
      throw captureConflict(
        'payment_capture_reservation_conflict',
        'Capture reservation could not be recorded for this operation',
      )
    }
  })

  Object.assign(input.operation, { reservedAmount })
  return reservedAmount
}

/**
 * Reconciles the reservation with what the provider actually captured. Runs on the transaction
 * instance loaded inside the completion transaction, so the adjustment commits together with
 * the operation result.
 */
export function settleCapturedAmountExact(
  transaction: GatewayTransaction,
  reservedAmount: string,
  capturedAmount: number | string | undefined,
): void {
  const reserved = toLedgerAmount(reservedAmount)
  const reported = capturedAmount === undefined ? null : parseDecimal(capturedAmount)
  const actual = reported && reported.gte(0) ? reported : reserved
  if (actual.eq(reserved)) return
  const settled = toLedgerAmount(transaction.capturedAmount).minus(reserved).plus(actual)
  transaction.capturedAmount = decimalToString(nonNegative(settled))
}

export function reconcileCapturedTotal(
  transaction: GatewayTransaction,
  amountReceived: unknown,
  currency: unknown,
): boolean {
  const reported = parseDecimal(amountReceived)
  const metadata = readGatewayMetadata(transaction.gatewayMetadata)
  if (typeof currency !== 'string' || currency.trim().toUpperCase() !== transaction.currencyCode?.trim().toUpperCase()
    || !reported || reported.lte(0) || reported.gt(toLedgerAmount(transaction.amount))) return false
  if (metadata.finalCapture === true && !reported.eq(toLedgerAmount(transaction.capturedAmount))) return false
  transaction.capturedAmount = decimalToString(reported)
  transaction.gatewayMetadata = { ...metadata, finalCapture: true }
  return true
}

export function alignCapturedAmountWithStatus(
  transaction: GatewayTransaction,
  status: UnifiedPaymentStatus,
): void {
  if (status !== 'captured') return
  const authorized = toLedgerAmount(transaction.amount)
  if (toLedgerAmount(transaction.capturedAmount).gte(authorized)) return
  transaction.capturedAmount = decimalToString(authorized)
}

export function hasCapturedOrReservedFunds(transaction: GatewayTransaction): boolean {
  return transaction.unifiedStatus === 'partially_captured' || toLedgerAmount(transaction.capturedAmount).gt(0)
}

/**
 * A cancel voids what is still authorized, never what was already taken. Once part of the
 * authorization is captured (`partially_captured` may come from a webhook that carries no amount)
 * or a capture holds a reservation, the terminal `cancelled` status would leave that money with no
 * refund path, so the cancel is refused and the payment stays refundable.
 */
export function assertNothingCapturedBeforeCancel(
  transaction: GatewayTransaction,
  translate: TranslateWithFallbackFn,
): void {
  if (!hasCapturedOrReservedFunds(transaction)) return
  throw captureConflict(
    'payment_cancel_captured_funds',
    translate(
      'payment_gateways.errors.cancelCapturedFunds',
      'This payment already has captured funds or a capture in progress, so it cannot be cancelled. To return the captured amount to the customer, refund it.',
    ),
  )
}

/**
 * Gives the reserved slice back after a failed provider call. Both writes share one
 * transaction, so a partial release is impossible: either the amount becomes capturable again
 * and the operation stops holding it, or the reservation stays outstanding. Returning `false`
 * means the reservation is still held — the conservative outcome when it is unknown whether
 * the provider took the money.
 */
export async function releaseCaptureAmountExact(em: EntityManager, input: {
  transactionId: string
  operation: GatewayPaymentOperation
  reservedAmount: string
  scope: Scope
}): Promise<boolean> {
  const reservedAmount = decimalToString(toLedgerAmount(input.reservedAmount))
  try {
    return await em.transactional(async (tx) => {
      const current = await findOneWithDecryption(
        tx,
        GatewayTransaction,
        {
          id: input.transactionId,
          organizationId: input.scope.organizationId,
          tenantId: input.scope.tenantId,
        },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        input.scope,
      )
      if (!current || readGatewayMetadata(current.gatewayMetadata).finalCapture === true) return false
      const released = toLedgerAmount(current.capturedAmount).minus(reservedAmount)
      const updated = await tx.nativeUpdate(
        GatewayTransaction,
        {
          id: input.transactionId,
          organizationId: input.scope.organizationId,
          tenantId: input.scope.tenantId,
          capturedAmount: current.capturedAmount,
          unifiedStatus: current.unifiedStatus,
        },
        { capturedAmount: decimalToString(nonNegative(released)), updatedAt: new Date() },
      )
      if (updated !== 1) return false
      const cleared = await tx.nativeUpdate(
        GatewayPaymentOperation,
        {
          id: input.operation.id,
          organizationId: input.scope.organizationId,
          tenantId: input.scope.tenantId,
          reservedAmount,
        },
        { reservedAmount: null, updatedAt: new Date() },
      )
      if (cleared !== 1) {
        throw captureConflict(
          'payment_capture_reservation_conflict',
          'Capture reservation could not be released for this operation',
        )
      }
      Object.assign(input.operation, { reservedAmount: null })
      return true
    })
  } catch {
    return false
  }
}

function resolveRefundableCapturedAmount(transaction: GatewayTransaction): DecimalValue {
  const capturedAmount = toLedgerAmount(transaction.capturedAmount)
  if (capturedAmount.gt(0)) return capturedAmount
  return toLedgerAmount(transaction.amount)
}

function readRefundedAmount(transaction: GatewayTransaction): string {
  return transaction.refundedAmount ?? '0'
}

/** Exact decimal amounts of a refund request against the captured-to-date total. */
export type ExactRefundAmounts = {
  capturedAmount: DecimalValue
  refundedAmount: DecimalValue
  remainingAmount: DecimalValue
  requestedAmount: DecimalValue
}

/**
 * Resolves what a refund request means for the transaction's running total. An omitted
 * amount refunds everything that is still captured, not the original full capture.
 */
export function resolveRefundAmountsExact(
  transaction: GatewayTransaction,
  amount: number | string | undefined,
): ExactRefundAmounts {
  const capturedAmount = resolveRefundableCapturedAmount(transaction)
  const refundedAmount = toLedgerAmount(transaction.refundedAmount ?? '0')
  const remainingAmount = nonNegative(capturedAmount.minus(refundedAmount))
  return {
    capturedAmount,
    refundedAmount,
    remainingAmount,
    requestedAmount: amount === undefined ? remainingAmount : toLedgerAmount(amount),
  }
}

/**
 * Rejects a refund whose amount would push the refunded-to-date total past the captured
 * amount. This is the cumulative ceiling: each individual request may look small, but the
 * sum of all refunds against one capture can never exceed it (#13996).
 */
export function assertRefundWithinRemainingExact(
  transaction: GatewayTransaction,
  amount: number | string | undefined,
): ExactRefundAmounts {
  const amounts = resolveRefundAmountsExact(transaction, amount)
  if (amounts.remainingAmount.lte(0)) {
    throw captureConflict(
      'payment_refund_ceiling_exceeded',
      `Transaction is already fully refunded (${formatAmountLabel(amounts.refundedAmount)} of ${formatAmountLabel(amounts.capturedAmount)})`,
    )
  }
  if (amounts.requestedAmount.lte(0)) {
    throw captureConflict('payment_refund_amount_invalid', 'Refund amount must be greater than zero')
  }
  if (amounts.requestedAmount.gt(amounts.remainingAmount)) {
    throw captureConflict(
      'payment_refund_ceiling_exceeded',
      `Refund amount ${formatAmountLabel(amounts.requestedAmount)} exceeds the ${formatAmountLabel(amounts.remainingAmount)} still refundable on captured amount ${formatAmountLabel(amounts.capturedAmount)} (already refunded ${formatAmountLabel(amounts.refundedAmount)})`,
    )
  }
  return amounts
}

/**
 * Claims the requested slice of the captured amount before the provider is called, so two
 * concurrent refunds can never both return money. The increment is a compare-and-swap on the
 * previous refunded-to-date value: whoever loses it never reaches the adapter. The reserved
 * amount is stamped on the operation row in the same transaction, so a retry of the same
 * operation id reuses its reservation instead of reserving twice. Returns the reserved amount
 * as an exact decimal string.
 */
export async function reserveRefundAmountExact(em: EntityManager, input: {
  transaction: GatewayTransaction
  operation: GatewayPaymentOperation
  amount: number | string | undefined
  scope: Scope
}): Promise<string> {
  if (input.operation.reservedAmount !== null && input.operation.reservedAmount !== undefined) {
    return decimalToString(toLedgerAmount(input.operation.reservedAmount))
  }
  const amounts = assertRefundWithinRemainingExact(input.transaction, input.amount)
  const previousRefundedAmount = readRefundedAmount(input.transaction)
  const reservedAmount = decimalToString(amounts.requestedAmount)
  const nextRefundedAmount = decimalToString(amounts.refundedAmount.plus(amounts.requestedAmount))

  await em.transactional(async (tx) => {
    const reserved = await tx.nativeUpdate(
      GatewayTransaction,
      {
        id: input.transaction.id,
        organizationId: input.scope.organizationId,
        tenantId: input.scope.tenantId,
        deletedAt: null,
        refundedAmount: previousRefundedAmount,
        unifiedStatus: input.transaction.unifiedStatus,
      },
      { refundedAmount: nextRefundedAmount, updatedAt: new Date() },
    )
    if (reserved !== 1) {
      throw captureConflict(
        'payment_refund_reservation_conflict',
        'This transaction changed while the refund amount was being reserved; re-read it and retry with the remaining amount',
      )
    }
    const stamped = await tx.nativeUpdate(
      GatewayPaymentOperation,
      {
        id: input.operation.id,
        organizationId: input.scope.organizationId,
        tenantId: input.scope.tenantId,
        reservedAmount: null,
      },
      { reservedAmount, updatedAt: new Date() },
    )
    if (stamped !== 1) {
      throw captureConflict(
        'payment_refund_reservation_conflict',
        'Refund reservation could not be recorded for this operation',
      )
    }
  })

  Object.assign(input.operation, { reservedAmount })
  return reservedAmount
}

/**
 * Reconciles the reservation with what the provider actually refunded. Runs on the transaction
 * instance loaded inside the completion transaction, so the adjustment commits together with
 * the operation result.
 */
export function settleRefundedAmountExact(
  transaction: GatewayTransaction,
  reservedAmount: string,
  refundedAmount: number | string | undefined,
): void {
  const reserved = toLedgerAmount(reservedAmount)
  const reported = refundedAmount === undefined ? null : parseDecimal(refundedAmount)
  const actual = reported && reported.gte(0) ? reported : reserved
  if (actual.eq(reserved)) return
  const settled = toLedgerAmount(transaction.refundedAmount ?? '0').minus(reserved).plus(actual)
  transaction.refundedAmount = decimalToString(nonNegative(settled))
}

/**
 * Keeps the refund ledger honest when a webhook or status poll reports a refund made outside the
 * app. `refunded` stands for the captured total. `partially_refunded` is only translated into a
 * number when the adapter reports the provider's refunded total. The ledger is raised to that
 * figure, never added to or lowered, so a refund already reserved here is not counted twice.
 */
export function alignRefundedAmountWithStatus(
  transaction: GatewayTransaction,
  status: UnifiedPaymentStatus,
  refundedTotal?: MoneySnapshot,
): void {
  const target = status === 'refunded'
    ? resolveRefundableCapturedAmount(transaction)
    : status === 'partially_refunded' ? readReportedRefundTotal(transaction, refundedTotal) : null
  if (!target || toLedgerAmount(transaction.refundedAmount ?? '0').gte(target)) return
  transaction.refundedAmount = decimalToString(target)
}

function readReportedRefundTotal(
  transaction: GatewayTransaction,
  refundedTotal: MoneySnapshot | undefined,
): DecimalValue | null {
  if (!refundedTotal) return null
  const { amount, currency } = restoreMoney(refundedTotal)
  return currency.code === transaction.currencyCode.trim().toUpperCase() ? amount : null
}

/**
 * Gives the reserved refund slice back after a failed provider call. Both writes share one
 * transaction, so a partial release is impossible. Returning `false` means the reservation
 * is still held — the conservative outcome when it is unknown whether the provider moved
 * the money.
 */
export async function releaseRefundAmountExact(em: EntityManager, input: {
  transactionId: string
  operation: GatewayPaymentOperation
  reservedAmount: string
  scope: Scope
}): Promise<boolean> {
  const reservedAmount = decimalToString(toLedgerAmount(input.reservedAmount))
  try {
    return await em.transactional(async (tx) => {
      const current = await findOneWithDecryption(
        tx,
        GatewayTransaction,
        {
          id: input.transactionId,
          organizationId: input.scope.organizationId,
          tenantId: input.scope.tenantId,
        },
        undefined,
        input.scope,
      )
      if (!current) return false
      const previousRefundedAmount = readRefundedAmount(current)
      const released = toLedgerAmount(previousRefundedAmount).minus(reservedAmount)
      const updated = await tx.nativeUpdate(
        GatewayTransaction,
        {
          id: input.transactionId,
          organizationId: input.scope.organizationId,
          tenantId: input.scope.tenantId,
          refundedAmount: previousRefundedAmount,
        },
        { refundedAmount: decimalToString(nonNegative(released)), updatedAt: new Date() },
      )
      if (updated !== 1) return false
      const cleared = await tx.nativeUpdate(
        GatewayPaymentOperation,
        {
          id: input.operation.id,
          organizationId: input.scope.organizationId,
          tenantId: input.scope.tenantId,
          reservedAmount,
        },
        { reservedAmount: null, updatedAt: new Date() },
      )
      if (cleared !== 1) {
        throw captureConflict(
          'payment_refund_reservation_conflict',
          'Refund reservation could not be released for this operation',
        )
      }
      Object.assign(input.operation, { reservedAmount: null })
      return true
    })
  } catch {
    return false
  }
}
