import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { moneyFromColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import {
  addMoney,
  compareMoney,
  rescaleMoney,
  restoreMoney,
  subtractMoney,
  type Money,
} from '@open-mercato/shared/lib/money'
import { CustomerCreditAccount, type CustomerCreditLedgerEntryType } from '../data/entities'
import type { CustomerGroupsService, ResolveTermsInput } from './customerGroupsService'
import { isCustomerIdShape, resolveCompanyFirstCustomerId } from '../lib/creditIdentity'

// Customer credit (spec §6, §6.3, §6.5). Its own DI keys, never a method on
// `CustomerGroupsService` (G26). Every amount is a `Money` (RL-13, §5.5): the input's
// currency selects the account, and the amount is rescaled half-up to the account
// precision before it is checked, compared or stored. Exposure is a SQL `SUM` over the
// account's ledger, restored in the account's currency and precision.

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
}

type CreditVerdict = { allowed: boolean; reason: CreditCheckReason }

function creditLimitOf(account: CustomerCreditAccount): Money {
  return moneyFromColumns(account.creditLimit)
}

function restoreExposure(account: CustomerCreditAccount, total: string): Money {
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

function invalidBuyer(message: string): CustomerCreditServiceError {
  return new CustomerCreditServiceError('invalid_buyer', `[internal] ${message}`)
}

export class DefaultCustomerCreditService implements CustomerCreditService {
  constructor(
    protected readonly em: EntityManager,
    protected readonly groupsService: CustomerGroupsService,
  ) {}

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
): CustomerCreditService {
  return new DefaultCustomerCreditService(em, customerGroupsService)
}
