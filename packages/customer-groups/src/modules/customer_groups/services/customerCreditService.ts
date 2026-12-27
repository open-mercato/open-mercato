import { randomUUID } from 'node:crypto'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { moneyFromColumns, moneyToColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import {
  addMoney,
  compareMoney,
  isPositiveMoney,
  isZeroMoney,
  moneyEquals,
  negateMoney,
  rescaleMoney,
  restoreMoney,
  snapshotMoney,
  subtractMoney,
  type Money,
  type MoneySnapshot,
} from '@open-mercato/shared/lib/money'
import {
  CustomerCreditAccount,
  CustomerCreditLedgerEntry,
  type CustomerCreditLedgerActorType,
  type CustomerCreditLedgerEntryType,
  type CustomerCreditLedgerSourceType,
} from '../data/entities'
import { emitCustomerGroupsEvent } from '../events'
import type { CustomerGroupsService, ResolveTermsInput } from './customerGroupsService'
import { isCustomerIdShape, resolveCompanyFirstCustomerId } from '../lib/creditIdentity'

// Customer credit (spec §6, §6.3, §6.5). Its own DI keys, never a method on
// `CustomerGroupsService` (G26). Every amount is a `Money` (RL-13, §5.5): the input's
// currency selects the account, and the amount is rescaled half-up to the account
// precision before it is checked, compared or stored. Exposure is a SQL `SUM` over the
// account's ledger, restored in the account's currency and precision.
//
// Every write that moves exposure locks exactly one `CustomerCreditAccount` row with
// `PESSIMISTIC_WRITE` inside `withAtomicFlush(…, { transaction: true })` on the `em` the
// service was built with: it opens a transaction on that `em`, or joins the one the
// factory caller already holds. A parallel caller blocks on the lock and then re-reads the
// sum. The ledger entry is written in a savepoint, so a lost `(tenant_id,
// idempotency_key)` race rolls back only the savepoint and is resolved, in the still-live
// transaction, as a replay or `idempotency_key_mismatch`.
//
// Events are published only after the writing transaction commits: a call that opened
// its own transaction emits after its commit; a call that joined the caller's transaction
// queues its events for `drainPendingEvents()`, and the caller emits them after its own
// commit, so a rolled-back caller publishes nothing.

export type CommerceScope = { tenantId: string; organizationId: string }

export type CreditBuyerInput = { customerIds: string[] } | { customerId: string }

export type CreditCheckReason = 'ok' | 'no_account' | 'on_hold' | 'limit_exceeded' | 'not_permitted'

export type CreditCheck = {
  allowed: boolean
  reason: CreditCheckReason
  customerId: string
  creditAccountId: string | null
  creditLimit: Money | null
  exposure: Money | null
  available: Money | null
  currencyCode: string
}

export type CreditEntryView = {
  entryId: string
  creditAccountId: string
  entryType: CustomerCreditLedgerEntryType
  amount: Money
  balanceAfter: Money
  idempotencyKey: string
  relatedEntryId: string | null
  linkedOrderId: string | null
}

export type AccountExposureView = { exposure: Money; available: Money | null }

export type CheckCreditInput = {
  scope: CommerceScope
  buyer: CreditBuyerInput
  amount: Money
}

export type GetAccountExposureInput = { scope: CommerceScope; creditAccountId: string }

export type GetAccountExposuresInput = { scope: CommerceScope; creditAccountIds: string[] }

export type ReserveCreditSourceType = 'checkout' | 'order'

export type ReserveCreditInput = {
  scope: CommerceScope
  buyer: CreditBuyerInput
  amount: Money
  sourceType: ReserveCreditSourceType
  sourceId: string
  idempotencyKey: string
}

export type ReserveCreditResult = {
  reserved: boolean
  released: boolean
  entry: CreditEntryView | null
  check: CreditCheck
}

export type ReleaseCreditInput = {
  scope: CommerceScope
  reserveIdempotencyKey: string
  reason: string
}

export type ReleaseCreditResult = { released: boolean; entryId: string | null }

export type SettleCreditInput = {
  scope: CommerceScope
  buyer: CreditBuyerInput
  amount: Money
  sourceType: 'invoice' | 'payment'
  sourceId: string
  idempotencyKey: string
  reserveIdempotencyKey?: string
}

export type SettleCreditResult = { settled: boolean; entry: CreditEntryView }

// `idempotencyKey` is `adjust:client:{key}`, `adjust:auto:{uuid}` or, for the undo of an
// adjust, `undo:{entryId}` with `relatedEntryId` set (spec §5.5); the command builds it.
export type AdjustCreditInput = {
  scope: CommerceScope
  buyer: CreditBuyerInput
  amount: Money
  note: string
  idempotencyKey: string
  relatedEntryId?: string | null
  createdByUserId?: string | null
}

export type AdjustCreditResult = { entry: CreditEntryView }

export type LinkCreditReservationToOrderInput = {
  scope: CommerceScope
  idempotencyKey: string
  orderId: string
}

export type LinkCreditReservationToOrderResult = { linked: boolean; entryId: string | null }

export type CreditEntryEventPayload = {
  tenantId: string
  organizationId: string
  creditAccountId: string
  customerId: string
  currencyCode: string
  entryId: string
  amount: MoneySnapshot
  exposureAfter: MoneySnapshot
  sourceType: CustomerCreditLedgerSourceType
  sourceId: string | null
  relatedEntryId: string | null
  linkedOrderId: string | null
}

export type CreditLimitExceededPayload = {
  tenantId: string
  organizationId: string
  creditAccountId: string
  customerId: string
  currencyCode: string
  requestedAmount: MoneySnapshot
  exposure: MoneySnapshot
  creditLimit: MoneySnapshot
  sourceType: ReserveCreditSourceType
  sourceId: string
}

export type CreditEntryEventId =
  | 'customer_groups.credit.reserved'
  | 'customer_groups.credit.released'
  | 'customer_groups.credit.settled'
  | 'customer_groups.credit.adjusted'

export type CreditEventEmitOptions = { persistent: true; tenantId: string; organizationId: string }

export type PendingCreditEvent =
  | { eventId: CreditEntryEventId; payload: CreditEntryEventPayload; options: CreditEventEmitOptions }
  | {
      eventId: 'customer_groups.credit.limit_exceeded'
      payload: CreditLimitExceededPayload
      options: CreditEventEmitOptions
    }

export type CustomerCreditServiceErrorCode =
  | 'idempotency_key_mismatch'
  | 'settle_exceeds_reservation'
  | 'reservation_not_found'
  | 'no_account'
  | 'invalid_buyer'
  | 'invalid_amount'

const CUSTOMER_CREDIT_SERVICE_ERROR_NAME = 'CustomerCreditServiceError'

const CUSTOMER_CREDIT_SERVICE_ERROR_CODES: ReadonlySet<string> = new Set<CustomerCreditServiceErrorCode>([
  'idempotency_key_mismatch',
  'settle_exceeds_reservation',
  'reservation_not_found',
  'no_account',
  'invalid_buyer',
  'invalid_amount',
])

const LEDGER_IDEMPOTENCY_CONSTRAINT = 'customer_credit_ledger_entries_tenant_idempotency_unique'

const RESERVE_SOURCE_TYPES: ReadonlySet<string> = new Set<ReserveCreditSourceType>(['checkout', 'order'])

export class CustomerCreditServiceError extends Error {
  readonly code: CustomerCreditServiceErrorCode

  constructor(code: CustomerCreditServiceErrorCode, message: string) {
    super(message)
    this.name = CUSTOMER_CREDIT_SERVICE_ERROR_NAME
    this.code = code
  }
}

// Recognised by shape, never with `instanceof`, which fails across bundles in a
// production build (#8820).
export function isCustomerCreditServiceError(err: unknown): err is CustomerCreditServiceError {
  if (!err || typeof err !== 'object') return false
  const candidate = err as { name?: unknown; code?: unknown }
  return (
    candidate.name === CUSTOMER_CREDIT_SERVICE_ERROR_NAME &&
    typeof candidate.code === 'string' &&
    CUSTOMER_CREDIT_SERVICE_ERROR_CODES.has(candidate.code)
  )
}

export interface CustomerCreditService {
  checkCredit(input: CheckCreditInput): Promise<CreditCheck>
  getAccountExposure(input: GetAccountExposureInput): Promise<AccountExposureView>
  getAccountExposures(input: GetAccountExposuresInput): Promise<Map<string, AccountExposureView>>
  reserveCredit(input: ReserveCreditInput): Promise<ReserveCreditResult>
  releaseCredit(input: ReleaseCreditInput): Promise<ReleaseCreditResult>
  settleCredit(input: SettleCreditInput): Promise<SettleCreditResult>
  adjustCredit(input: AdjustCreditInput): Promise<AdjustCreditResult>
  linkCreditReservationToOrder(input: LinkCreditReservationToOrderInput): Promise<LinkCreditReservationToOrderResult>
}

// What `customerCreditServiceFactory(em)` returns: the service bound to the caller's
// transactional `em`, plus the events its calls queued while joined to that transaction.
export interface TransactionalCustomerCreditService extends CustomerCreditService {
  drainPendingEvents(): PendingCreditEvent[]
}

export type CustomerCreditServiceFactory = (em: EntityManager) => TransactionalCustomerCreditService

export async function emitPendingCreditEvents(events: readonly PendingCreditEvent[]): Promise<void> {
  for (const event of events) {
    await emitCustomerGroupsEvent(event.eventId, event.payload, event.options)
  }
}

type CreditVerdict = { allowed: boolean; reason: CreditCheckReason }

type LedgerEntryWrite = {
  account: CustomerCreditAccount
  entryType: CustomerCreditLedgerEntryType
  amount: Money
  balanceAfter: Money
  sourceType: CustomerCreditLedgerSourceType
  sourceId: string | null
  idempotencyKey: string
  relatedEntryId?: string | null
  createdByActorType: CustomerCreditLedgerActorType
  createdByUserId?: string | null
  note?: string | null
}

function creditLimitOf(account: CustomerCreditAccount): Money {
  return moneyFromColumns(account.creditLimit)
}

export function restoreExposure(account: CustomerCreditAccount, total: string): Money {
  return restoreMoney({
    amount: total,
    currencyCode: account.creditLimit.currencyCode,
    currencyDecimalPlaces: account.creditLimit.currencyDecimalPlaces,
  })
}

function toAccountMoney(amount: Money, account: CustomerCreditAccount): Money {
  const accountCurrency = creditLimitOf(account).currency
  return rescaleMoney(amount, accountCurrency, { decimalPlaces: accountCurrency.decimalPlaces, mode: 'halfUp' })
}

function evaluateAccount(account: CustomerCreditAccount, projectedExposure: Money): CreditVerdict {
  if (account.isOnHold) return { allowed: false, reason: 'on_hold' }
  if (compareMoney(projectedExposure, creditLimitOf(account)) > 0) return { allowed: false, reason: 'limit_exceeded' }
  return { allowed: true, reason: 'ok' }
}

function exposureView(account: CustomerCreditAccount, exposure: Money): AccountExposureView {
  return { exposure, available: subtractMoney(creditLimitOf(account), exposure) }
}

function buildCheck(params: CreditVerdict & {
  customerId: string
  currencyCode: string
  account: CustomerCreditAccount | null
  exposure: Money | null
}): CreditCheck {
  const { allowed, reason, customerId, currencyCode, account, exposure } = params
  const creditLimit = account ? creditLimitOf(account) : null
  return {
    allowed,
    reason,
    customerId,
    creditAccountId: account?.id ?? null,
    creditLimit,
    exposure,
    available: creditLimit && exposure ? subtractMoney(creditLimit, exposure) : null,
    currencyCode,
  }
}

function toEntryView(entry: CustomerCreditLedgerEntry): CreditEntryView {
  return {
    entryId: entry.id,
    creditAccountId: entry.creditAccountId,
    entryType: entry.entryType,
    amount: moneyFromColumns(entry.amount),
    balanceAfter: moneyFromColumns(entry.balanceAfter),
    idempotencyKey: entry.idempotencyKey,
    relatedEntryId: entry.relatedEntryId ?? null,
    linkedOrderId: entry.linkedOrderId ?? null,
  }
}

function emitOptionsFor(account: CustomerCreditAccount): CreditEventEmitOptions {
  return { persistent: true, tenantId: account.tenantId, organizationId: account.organizationId }
}

function entryEvent(
  eventId: CreditEntryEventId,
  account: CustomerCreditAccount,
  entry: CustomerCreditLedgerEntry,
): PendingCreditEvent {
  return {
    eventId,
    payload: {
      tenantId: account.tenantId,
      organizationId: account.organizationId,
      creditAccountId: account.id,
      customerId: account.customerId,
      currencyCode: account.currencyCode,
      entryId: entry.id,
      amount: snapshotMoney(moneyFromColumns(entry.amount)),
      exposureAfter: snapshotMoney(moneyFromColumns(entry.balanceAfter)),
      sourceType: entry.sourceType,
      sourceId: entry.sourceId ?? null,
      relatedEntryId: entry.relatedEntryId ?? null,
      linkedOrderId: entry.linkedOrderId ?? null,
    },
    options: emitOptionsFor(account),
  }
}

function limitExceededEvent(
  account: CustomerCreditAccount,
  requestedAmount: Money,
  exposure: Money,
  input: ReserveCreditInput,
): PendingCreditEvent {
  return {
    eventId: 'customer_groups.credit.limit_exceeded',
    payload: {
      tenantId: account.tenantId,
      organizationId: account.organizationId,
      creditAccountId: account.id,
      customerId: account.customerId,
      currencyCode: account.currencyCode,
      requestedAmount: snapshotMoney(requestedAmount),
      exposure: snapshotMoney(exposure),
      creditLimit: snapshotMoney(creditLimitOf(account)),
      sourceType: input.sourceType,
      sourceId: input.sourceId,
    },
    options: emitOptionsFor(account),
  }
}

function isLedgerKeyConflict(err: unknown): boolean {
  return isUniqueViolation(err, LEDGER_IDEMPOTENCY_CONSTRAINT)
}

function invalidBuyer(message: string): CustomerCreditServiceError {
  return new CustomerCreditServiceError('invalid_buyer', `[internal] ${message}`)
}

function idempotencyKeyMismatch(): CustomerCreditServiceError {
  return new CustomerCreditServiceError(
    'idempotency_key_mismatch',
    '[internal] idempotency key reused with a different amount, currency, source or account',
  )
}

function assertPositiveInput(amount: Money, operation: string): void {
  if (!isPositiveMoney(amount)) {
    throw new CustomerCreditServiceError('invalid_amount', `[internal] ${operation}: amount must be greater than zero`)
  }
}

function toPositiveAccountMoney(amount: Money, account: CustomerCreditAccount, operation: string): Money {
  const rescaled = toAccountMoney(amount, account)
  assertPositiveInput(rescaled, operation)
  return rescaled
}

function assertNonZeroInput(amount: Money): void {
  if (isZeroMoney(amount)) {
    throw new CustomerCreditServiceError('invalid_amount', '[internal] adjustCredit: amount must not be zero')
  }
}

function noAccount(operation: string): CustomerCreditServiceError {
  return new CustomerCreditServiceError('no_account', `[internal] ${operation}: no credit account for this customer and currency`)
}

export class DefaultCustomerCreditService implements TransactionalCustomerCreditService {
  private pendingEvents: PendingCreditEvent[] = []

  constructor(
    protected readonly em: EntityManager,
    protected readonly groupsService: CustomerGroupsService,
  ) {}

  drainPendingEvents(): PendingCreditEvent[] {
    const drained = this.pendingEvents
    this.pendingEvents = []
    return drained
  }

  async checkCredit(input: CheckCreditInput): Promise<CreditCheck> {
    const { scope, amount } = input
    const currencyCode = amount.currency.code
    const customerId = await this.resolveAccountHolder(input.buyer, scope)
    const permitted = await this.isPurchaseOnAccountAllowed(input.buyer, scope)
    const account = await this.findAccountByHolder(scope, customerId, currencyCode)
    if (!permitted) {
      return buildCheck({ allowed: false, reason: 'not_permitted', customerId, currencyCode, account, exposure: null })
    }
    if (!account) {
      return buildCheck({ allowed: false, reason: 'no_account', customerId, currencyCode, account: null, exposure: null })
    }
    const exposure = await this.sumExposure(account)
    const verdict = evaluateAccount(account, addMoney(exposure, toAccountMoney(amount, account)))
    return buildCheck({ ...verdict, customerId, currencyCode, account, exposure })
  }

  async getAccountExposure(input: GetAccountExposureInput): Promise<AccountExposureView> {
    const account = await this.findAccountById(input.scope, input.creditAccountId)
    if (!account) {
      throw new CustomerCreditServiceError('no_account', '[internal] getAccountExposure: no credit account in this scope')
    }
    return exposureView(account, await this.sumExposure(account))
  }

  async getAccountExposures(input: GetAccountExposuresInput): Promise<Map<string, AccountExposureView>> {
    const { scope } = input
    const result = new Map<string, AccountExposureView>()
    const creditAccountIds = Array.from(new Set(input.creditAccountIds))
    if (!creditAccountIds.length) return result
    const accounts = await findWithDecryption(
      this.em,
      CustomerCreditAccount,
      { id: { $in: creditAccountIds }, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
      undefined,
      scope,
    )
    if (!accounts.length) return result
    const totals = await this.sumExposuresByAccount(scope, accounts.map((account) => account.id))
    for (const account of accounts) {
      result.set(account.id, exposureView(account, restoreExposure(account, totals.get(account.id) ?? '0')))
    }
    return result
  }

  async reserveCredit(input: ReserveCreditInput): Promise<ReserveCreditResult> {
    const { scope, amount } = input
    if (!RESERVE_SOURCE_TYPES.has(input.sourceType)) {
      throw new Error(`[internal] reserveCredit: unsupported sourceType ${String(input.sourceType)}`)
    }
    assertPositiveInput(amount, 'reserveCredit')
    const currencyCode = amount.currency.code
    const customerId = await this.resolveAccountHolder(input.buyer, scope)
    if (!(await this.isPurchaseOnAccountAllowed(input.buyer, scope))) {
      const account = await this.findAccountByHolder(scope, customerId, currencyCode)
      return {
        reserved: false,
        released: false,
        entry: null,
        check: buildCheck({ allowed: false, reason: 'not_permitted', customerId, currencyCode, account, exposure: null }),
      }
    }

    const joined = this.em.isInTransaction()
    const events: PendingCreditEvent[] = []
    let result: ReserveCreditResult = {
      reserved: false,
      released: false,
      entry: null,
      check: buildCheck({ allowed: false, reason: 'no_account', customerId, currencyCode, account: null, exposure: null }),
    }

    await withAtomicFlush(
      this.em,
      [
        async () => {
          const account = await this.lockAccountByHolder(scope, customerId, currencyCode)
          if (!account) return
          const requested = toPositiveAccountMoney(amount, account, 'reserveCredit')

          const existing = await this.findEntryByKey(scope, input.idempotencyKey)
          if (existing) {
            result = await this.replayReservation(existing, account, requested, input)
            return
          }

          const exposure = await this.sumExposure(account)
          const projected = addMoney(exposure, requested)
          const verdict = evaluateAccount(account, projected)
          if (!verdict.allowed) {
            result = {
              reserved: false,
              released: false,
              entry: null,
              check: buildCheck({ ...verdict, customerId, currencyCode, account, exposure }),
            }
            if (verdict.reason === 'limit_exceeded') events.push(limitExceededEvent(account, requested, exposure, input))
            return
          }

          let entry: CustomerCreditLedgerEntry
          try {
            entry = await this.insertEntry({
              account,
              entryType: 'reserve',
              amount: requested,
              balanceAfter: projected,
              sourceType: input.sourceType,
              sourceId: input.sourceId,
              idempotencyKey: input.idempotencyKey,
              createdByActorType: 'system',
            })
          } catch (err) {
            if (!isLedgerKeyConflict(err)) throw err
            const raced = await this.findEntryByKey(scope, input.idempotencyKey)
            if (!raced) throw err
            result = await this.replayReservation(raced, account, requested, input)
            return
          }
          result = {
            reserved: true,
            released: false,
            entry: toEntryView(entry),
            check: buildCheck({ allowed: true, reason: 'ok', customerId, currencyCode, account, exposure: projected }),
          }
          events.push(entryEvent('customer_groups.credit.reserved', account, entry))
        },
      ],
      { transaction: true, label: 'customer_groups.credit.reserve' },
    )

    await this.publish(events, joined)
    return result
  }

  async releaseCredit(input: ReleaseCreditInput): Promise<ReleaseCreditResult> {
    const { scope } = input
    const releaseKey = `release:${input.reserveIdempotencyKey}`
    const located = await this.findReservationByKey(scope, input.reserveIdempotencyKey)
    if (!located) return { released: false, entryId: null }

    const joined = this.em.isInTransaction()
    const events: PendingCreditEvent[] = []
    let result: ReleaseCreditResult = { released: false, entryId: null }

    await withAtomicFlush(
      this.em,
      [
        async () => {
          const account = await this.lockAccountById(scope, located.creditAccountId)
          if (!account) return
          const reservation = await this.findReservationByKey(scope, input.reserveIdempotencyKey, account.id)
          if (!reservation) return

          const existingRelease = await this.findEntryByKey(scope, releaseKey)
          if (existingRelease) {
            result = this.replayRelease(existingRelease, reservation)
            return
          }

          const openAmount = await this.computeOpenAmount(scope, reservation)
          if (!isPositiveMoney(openAmount)) return

          const amount = negateMoney(openAmount)
          const balanceAfter = addMoney(await this.sumExposure(account), amount)
          let entry: CustomerCreditLedgerEntry
          try {
            entry = await this.insertEntry({
              account,
              entryType: 'release',
              amount,
              balanceAfter,
              sourceType: reservation.sourceType,
              sourceId: reservation.sourceId ?? null,
              relatedEntryId: reservation.id,
              idempotencyKey: releaseKey,
              createdByActorType: 'system',
              note: input.reason,
            })
          } catch (err) {
            if (!isLedgerKeyConflict(err)) throw err
            const raced = await this.findEntryByKey(scope, releaseKey)
            if (!raced) throw err
            result = this.replayRelease(raced, reservation)
            return
          }
          result = { released: true, entryId: entry.id }
          events.push(entryEvent('customer_groups.credit.released', account, entry))
        },
      ],
      { transaction: true, label: 'customer_groups.credit.release' },
    )

    await this.publish(events, joined)
    return result
  }

  async settleCredit(input: SettleCreditInput): Promise<SettleCreditResult> {
    const { scope, amount } = input
    assertPositiveInput(amount, 'settleCredit')
    const currencyCode = amount.currency.code
    const customerId = await this.resolveAccountHolder(input.buyer, scope)

    const joined = this.em.isInTransaction()
    const events: PendingCreditEvent[] = []
    let result!: SettleCreditResult

    await withAtomicFlush(
      this.em,
      [
        async () => {
          const account = await this.lockAccountByHolder(scope, customerId, currencyCode)
          if (!account) throw noAccount('settleCredit')
          const settled = toPositiveAccountMoney(amount, account, 'settleCredit')
          const signedAmount = negateMoney(settled)

          const existing = await this.findEntryByKey(scope, input.idempotencyKey)
          if (existing) {
            result = this.replaySettlement(existing, account, signedAmount, input)
            return
          }

          let reservation: CustomerCreditLedgerEntry | null = null
          if (input.reserveIdempotencyKey != null) {
            reservation = await this.findReservationByKey(scope, input.reserveIdempotencyKey, account.id)
            if (!reservation) {
              throw new CustomerCreditServiceError(
                'reservation_not_found',
                '[internal] settleCredit: reserveIdempotencyKey names no reservation of this account',
              )
            }
            if (compareMoney(settled, await this.computeOpenAmount(scope, reservation)) > 0) {
              throw new CustomerCreditServiceError(
                'settle_exceeds_reservation',
                '[internal] settleCredit: amount exceeds the open amount of the reservation',
              )
            }
          }

          const balanceAfter = addMoney(await this.sumExposure(account), signedAmount)
          let entry: CustomerCreditLedgerEntry
          try {
            entry = await this.insertEntry({
              account,
              entryType: 'settle',
              amount: signedAmount,
              balanceAfter,
              sourceType: input.sourceType,
              sourceId: input.sourceId,
              relatedEntryId: reservation?.id ?? null,
              idempotencyKey: input.idempotencyKey,
              createdByActorType: 'system',
            })
          } catch (err) {
            if (!isLedgerKeyConflict(err)) throw err
            const raced = await this.findEntryByKey(scope, input.idempotencyKey)
            if (!raced) throw err
            result = this.replaySettlement(raced, account, signedAmount, input)
            return
          }
          result = { settled: true, entry: toEntryView(entry) }
          events.push(entryEvent('customer_groups.credit.settled', account, entry))
        },
      ],
      { transaction: true, label: 'customer_groups.credit.settle' },
    )

    await this.publish(events, joined)
    return result
  }

  async adjustCredit(input: AdjustCreditInput): Promise<AdjustCreditResult> {
    const { scope, amount } = input
    assertNonZeroInput(amount)
    const currencyCode = amount.currency.code
    const customerId = await this.resolveAccountHolder(input.buyer, scope)

    const joined = this.em.isInTransaction()
    const events: PendingCreditEvent[] = []
    let result!: AdjustCreditResult

    await withAtomicFlush(
      this.em,
      [
        async () => {
          const account = await this.lockAccountByHolder(scope, customerId, currencyCode)
          if (!account) throw noAccount('adjustCredit')
          const adjustment = toAccountMoney(amount, account)
          assertNonZeroInput(adjustment)

          const existing = await findOneWithDecryption(
            this.em,
            CustomerCreditLedgerEntry,
            { tenantId: scope.tenantId, creditAccountId: account.id, idempotencyKey: input.idempotencyKey },
            { refresh: true },
            scope,
          )
          if (existing) {
            result = { entry: this.replayAdjustment(existing, account, adjustment, input) }
            return
          }

          const balanceAfter = addMoney(await this.sumExposure(account), adjustment)
          let entry: CustomerCreditLedgerEntry
          try {
            entry = await this.insertEntry({
              account,
              entryType: 'adjust',
              amount: adjustment,
              balanceAfter,
              sourceType: 'manual',
              sourceId: null,
              relatedEntryId: input.relatedEntryId ?? null,
              idempotencyKey: input.idempotencyKey,
              createdByActorType: 'staff_user',
              createdByUserId: input.createdByUserId ?? null,
              note: input.note,
            })
          } catch (err) {
            if (!isLedgerKeyConflict(err)) throw err
            const raced = await this.findEntryByKey(scope, input.idempotencyKey)
            if (!raced) throw err
            result = { entry: this.replayAdjustment(raced, account, adjustment, input) }
            return
          }
          result = { entry: toEntryView(entry) }
          events.push(entryEvent('customer_groups.credit.adjusted', account, entry))
        },
      ],
      { transaction: true, label: 'customer_groups.credit.adjust' },
    )

    await this.publish(events, joined)
    return result
  }

  async linkCreditReservationToOrder(
    input: LinkCreditReservationToOrderInput,
  ): Promise<LinkCreditReservationToOrderResult> {
    const { scope } = input
    const located = await this.findReservationByKey(scope, input.idempotencyKey)
    if (!located) return { linked: false, entryId: null }

    let result: LinkCreditReservationToOrderResult = { linked: false, entryId: null }
    await withAtomicFlush(
      this.em,
      [
        async () => {
          const account = await this.lockAccountById(scope, located.creditAccountId)
          if (!account) return
          const reservation = await this.findReservationByKey(scope, input.idempotencyKey, account.id)
          if (!reservation) return
          if (reservation.linkedOrderId === input.orderId) {
            result = { linked: false, entryId: reservation.id }
            return
          }
          if (reservation.linkedOrderId != null) throw idempotencyKeyMismatch()
          reservation.linkedOrderId = input.orderId
          result = { linked: true, entryId: reservation.id }
        },
      ],
      { transaction: true, label: 'customer_groups.credit.link' },
    )
    return result
  }

  private async replayReservation(
    existing: CustomerCreditLedgerEntry,
    account: CustomerCreditAccount,
    requested: Money,
    input: ReserveCreditInput,
  ): Promise<ReserveCreditResult> {
    const matches =
      existing.creditAccountId === account.id &&
      existing.entryType === 'reserve' &&
      existing.sourceType === input.sourceType &&
      (existing.sourceId ?? null) === input.sourceId &&
      moneyEquals(moneyFromColumns(existing.amount), requested)
    if (!matches) throw idempotencyKeyMismatch()

    const released = await this.hasRelease(input.scope, existing)
    const exposure = await this.sumExposure(account)
    const verdict = evaluateAccount(account, released ? addMoney(exposure, requested) : exposure)
    return {
      reserved: !released,
      released,
      entry: toEntryView(existing),
      check: buildCheck({
        ...verdict,
        customerId: account.customerId,
        currencyCode: account.currencyCode,
        account,
        exposure,
      }),
    }
  }

  private replayRelease(existing: CustomerCreditLedgerEntry, reservation: CustomerCreditLedgerEntry): ReleaseCreditResult {
    if (existing.entryType !== 'release' || existing.relatedEntryId !== reservation.id) throw idempotencyKeyMismatch()
    return { released: false, entryId: existing.id }
  }

  private replaySettlement(
    existing: CustomerCreditLedgerEntry,
    account: CustomerCreditAccount,
    signedAmount: Money,
    input: SettleCreditInput,
  ): SettleCreditResult {
    const matches =
      existing.creditAccountId === account.id &&
      existing.entryType === 'settle' &&
      existing.sourceType === input.sourceType &&
      (existing.sourceId ?? null) === input.sourceId &&
      moneyEquals(moneyFromColumns(existing.amount), signedAmount)
    if (!matches) throw idempotencyKeyMismatch()
    return { settled: false, entry: toEntryView(existing) }
  }

  private replayAdjustment(
    existing: CustomerCreditLedgerEntry,
    account: CustomerCreditAccount,
    adjustment: Money,
    input: AdjustCreditInput,
  ): CreditEntryView {
    const matches =
      existing.creditAccountId === account.id &&
      existing.entryType === 'adjust' &&
      (existing.relatedEntryId ?? null) === (input.relatedEntryId ?? null) &&
      moneyEquals(moneyFromColumns(existing.amount), adjustment)
    if (!matches) throw idempotencyKeyMismatch()
    return toEntryView(existing)
  }

  protected async publish(events: PendingCreditEvent[], joined: boolean): Promise<void> {
    if (!events.length) return
    if (joined) {
      this.pendingEvents.push(...events)
      return
    }
    await emitPendingCreditEvents(events)
  }

  protected async resolveAccountHolder(buyer: CreditBuyerInput, scope: CommerceScope): Promise<string> {
    if ('customerId' in buyer) {
      if (!isCustomerIdShape(buyer.customerId)) throw invalidBuyer('buyer.customerId is not a customer id')
      return buyer.customerId
    }
    const customerIds = Array.isArray(buyer.customerIds) ? buyer.customerIds : []
    if (!customerIds.length) throw invalidBuyer('buyer.customerIds must not be empty')
    const customerId = await resolveCompanyFirstCustomerId(this.em, customerIds, scope)
    if (!customerId) throw invalidBuyer('buyer.customerIds name no live customer of the scope')
    return customerId
  }

  protected async isPurchaseOnAccountAllowed(buyer: CreditBuyerInput, scope: CommerceScope): Promise<boolean> {
    const lookup: ResolveTermsInput = 'customerId' in buyer
      ? { customerId: buyer.customerId, tenantId: scope.tenantId, organizationId: scope.organizationId }
      : { customerId: null, customerIds: buyer.customerIds, tenantId: scope.tenantId, organizationId: scope.organizationId }
    const terms = await this.groupsService.resolveTerms(lookup)
    return terms.allowPurchaseOnAccount === true
  }

  protected findAccountByHolder(
    scope: CommerceScope,
    customerId: string,
    currencyCode: string,
  ): Promise<CustomerCreditAccount | null> {
    return findOneWithDecryption(
      this.em,
      CustomerCreditAccount,
      { tenantId: scope.tenantId, organizationId: scope.organizationId, customerId, currencyCode, deletedAt: null },
      undefined,
      scope,
    )
  }

  protected findAccountById(scope: CommerceScope, creditAccountId: string): Promise<CustomerCreditAccount | null> {
    return findOneWithDecryption(
      this.em,
      CustomerCreditAccount,
      { id: creditAccountId, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
      undefined,
      scope,
    )
  }

  protected lockAccountByHolder(
    scope: CommerceScope,
    customerId: string,
    currencyCode: string,
  ): Promise<CustomerCreditAccount | null> {
    return findOneWithDecryption(
      this.em,
      CustomerCreditAccount,
      { tenantId: scope.tenantId, organizationId: scope.organizationId, customerId, currencyCode, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      scope,
    )
  }

  protected lockAccountById(scope: CommerceScope, creditAccountId: string): Promise<CustomerCreditAccount | null> {
    return findOneWithDecryption(
      this.em,
      CustomerCreditAccount,
      { id: creditAccountId, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      scope,
    )
  }

  protected findEntryByKey(scope: CommerceScope, idempotencyKey: string): Promise<CustomerCreditLedgerEntry | null> {
    return findOneWithDecryption(
      this.em,
      CustomerCreditLedgerEntry,
      { tenantId: scope.tenantId, idempotencyKey },
      { refresh: true },
      scope,
    )
  }

  protected findReservationByKey(
    scope: CommerceScope,
    idempotencyKey: string,
    creditAccountId?: string,
  ): Promise<CustomerCreditLedgerEntry | null> {
    return findOneWithDecryption(
      this.em,
      CustomerCreditLedgerEntry,
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        idempotencyKey,
        entryType: 'reserve',
        ...(creditAccountId ? { creditAccountId } : {}),
      },
      creditAccountId ? { refresh: true } : undefined,
      scope,
    )
  }

  private async hasRelease(scope: CommerceScope, reservation: CustomerCreditLedgerEntry): Promise<boolean> {
    const release = await findOneWithDecryption(
      this.em,
      CustomerCreditLedgerEntry,
      { tenantId: scope.tenantId, organizationId: scope.organizationId, relatedEntryId: reservation.id, entryType: 'release' },
      undefined,
      scope,
    )
    return release !== null
  }

  protected async computeOpenAmount(scope: CommerceScope, reservation: CustomerCreditLedgerEntry): Promise<Money> {
    const children = await findWithDecryption(
      this.em,
      CustomerCreditLedgerEntry,
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        relatedEntryId: reservation.id,
        entryType: { $in: ['release', 'settle'] },
      },
      undefined,
      scope,
    )
    return children.reduce(
      (open, child) => addMoney(open, moneyFromColumns(child.amount)),
      moneyFromColumns(reservation.amount),
    )
  }

  // The savepoint gets its own identity map (`clear: true`): a fork that inherited the
  // caller's unflushed entities would insert them inside the savepoint, and a lost key race
  // would roll them back while they still looked persisted to the caller.
  protected insertEntry(write: LedgerEntryWrite): Promise<CustomerCreditLedgerEntry> {
    return this.em.transactional(async (savepoint) => {
      const entry = savepoint.create(CustomerCreditLedgerEntry, {
        id: randomUUID(),
        tenantId: write.account.tenantId,
        organizationId: write.account.organizationId,
        creditAccountId: write.account.id,
        entryType: write.entryType,
        amount: moneyToColumns(write.amount),
        balanceAfter: moneyToColumns(write.balanceAfter),
        sourceType: write.sourceType,
        sourceId: write.sourceId,
        relatedEntryId: write.relatedEntryId ?? null,
        idempotencyKey: write.idempotencyKey,
        createdByActorType: write.createdByActorType,
        createdByUserId: write.createdByUserId ?? null,
        note: write.note ?? null,
      })
      savepoint.persist(entry)
      await savepoint.flush()
      return entry
    }, { clear: true })
  }

  protected async sumExposure(account: CustomerCreditAccount): Promise<Money> {
    const rows = await this.em.execute<Array<{ total: string | null }>>(
      `select coalesce(sum(amount_amount), 0)::text as total
         from customer_credit_ledger_entries
        where tenant_id = ? and organization_id = ? and credit_account_id = ?`,
      [account.tenantId, account.organizationId, account.id],
    )
    return restoreExposure(account, rows[0]?.total ?? '0')
  }

  private async sumExposuresByAccount(scope: CommerceScope, creditAccountIds: string[]): Promise<Map<string, string>> {
    const placeholders = creditAccountIds.map(() => '?').join(', ')
    const rows = await this.em.execute<Array<{ credit_account_id: string; total: string | null }>>(
      `select credit_account_id, coalesce(sum(amount_amount), 0)::text as total
         from customer_credit_ledger_entries
        where tenant_id = ? and organization_id = ? and credit_account_id in (${placeholders})
        group by credit_account_id`,
      [scope.tenantId, scope.organizationId, ...creditAccountIds],
    )
    const totals = new Map<string, string>()
    for (const row of rows) totals.set(row.credit_account_id, row.total ?? '0')
    return totals
  }
}

export function createCustomerCreditService(
  em: EntityManager,
  customerGroupsService: CustomerGroupsService,
): TransactionalCustomerCreditService {
  return new DefaultCustomerCreditService(em, customerGroupsService)
}
