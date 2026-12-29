import { z } from 'zod'
import {
  compareDecimals,
  countDecimalPlaces,
  decimalToString,
  isDecimalInput,
  isNegativeDecimal,
  isZeroDecimal,
} from '@open-mercato/shared/lib/decimal'

export const CREDIT_ACCOUNTS_API_PATH = '/api/customer_groups/customer-groups/credit-accounts'
export const CREDIT_LEDGER_PAGE_SIZE = 20
export const CREDIT_ACCOUNTS_PAGE_SIZE = 50
export const CREDIT_MANAGE_FEATURE = 'customer_groups.credit.manage'
export const CREDIT_ADJUST_FEATURE = 'customer_groups.credit.adjust'

const CREDIT_PANEL_RESOURCE_KINDS = ['customers.person', 'customers.company'] as const

export type CreditPanelResourceKind = (typeof CREDIT_PANEL_RESOURCE_KINDS)[number]

const moneyValueSchema = z.object({
  amount: z.string().refine((value) => isDecimalInput(value)),
  currencyCode: z.string().min(1),
})

export type CreditMoney = z.infer<typeof moneyValueSchema>

const creditAccountListRowSchema = z.object({
  id: z.string().min(1),
  customer_id: z.string().min(1),
  currency_code: z.string().min(1),
  is_on_hold: z.boolean(),
  hold_reason: z.string().nullable().optional(),
  updated_at: z.string().nullable().optional(),
  creditLimit: moneyValueSchema.nullable(),
  exposure: moneyValueSchema.nullable(),
  available: moneyValueSchema.nullable(),
})

export type CreditAccountRow = {
  id: string
  customerId: string
  currencyCode: string
  isOnHold: boolean
  holdReason: string | null
  updatedAt: string | null
  creditLimit: CreditMoney | null
  exposure: CreditMoney | null
  available: CreditMoney | null
}

export function mapCreditAccountRows(items: unknown): CreditAccountRow[] {
  if (!Array.isArray(items)) return []
  return items.reduce<CreditAccountRow[]>((rows, item) => {
    const parsed = creditAccountListRowSchema.safeParse(item)
    if (!parsed.success) return rows
    const row = parsed.data
    rows.push({
      id: row.id,
      customerId: row.customer_id,
      currencyCode: row.currency_code,
      isOnHold: row.is_on_hold,
      holdReason: row.hold_reason ?? null,
      updatedAt: row.updated_at ?? null,
      creditLimit: row.creditLimit,
      exposure: row.exposure,
      available: row.available,
    })
    return rows
  }, [])
}

const ledgerEntryRowSchema = z.object({
  id: z.string().min(1),
  entryType: z.string(),
  amount: moneyValueSchema,
  balanceAfter: moneyValueSchema,
  sourceType: z.string(),
  createdByActorType: z.string(),
  note: z.string().nullable(),
  createdAt: z.string().nullable(),
  orderId: z.string().nullable().optional(),
})

export type CreditLedgerRow = {
  id: string
  entryType: string
  amount: CreditMoney
  balanceAfter: CreditMoney
  sourceType: string
  createdByActorType: string
  note: string | null
  createdAt: string | null
  orderId: string | null
}

export function mapLedgerRows(items: unknown): CreditLedgerRow[] {
  if (!Array.isArray(items)) return []
  return items.reduce<CreditLedgerRow[]>((rows, item) => {
    const parsed = ledgerEntryRowSchema.safeParse(item)
    if (parsed.success) rows.push({ ...parsed.data, orderId: parsed.data.orderId ?? null })
    return rows
  }, [])
}

const creditPanelContextSchema = z.object({
  resourceKind: z.enum(CREDIT_PANEL_RESOURCE_KINDS),
  resourceId: z.string().trim().min(1),
  data: z.unknown().optional(),
})

const personHostDataSchema = z.object({
  canViewCompanies: z.boolean().optional(),
  company: z.object({ id: z.string().min(1), displayName: z.string() }).nullable().optional(),
})

export type CreditPanelOwner =
  | { kind: 'company'; customerId: string }
  | { kind: 'person'; customerId: string }
  | { kind: 'personWithCompany'; customerId: string; company: { id: string; displayName: string } }
  | { kind: 'personCompanyUnknown'; customerId: string }

export function resolveCreditPanelOwner(context: unknown): CreditPanelOwner | null {
  const parsed = creditPanelContextSchema.safeParse(context)
  if (!parsed.success) return null
  const { resourceKind, resourceId, data } = parsed.data
  if (resourceKind === 'customers.company') return { kind: 'company', customerId: resourceId }
  const host = personHostDataSchema.safeParse(data)
  if (!host.success) return { kind: 'personCompanyUnknown', customerId: resourceId }
  if (host.data.company) return { kind: 'personWithCompany', customerId: resourceId, company: host.data.company }
  if (host.data.canViewCompanies === false) return { kind: 'personCompanyUnknown', customerId: resourceId }
  return { kind: 'person', customerId: resourceId }
}

export function canCreateAccountFor(owner: CreditPanelOwner): boolean {
  return owner.kind === 'company' || owner.kind === 'person'
}

export function isAvailableBelowZero(row: CreditAccountRow): boolean {
  return row.available !== null && isNegativeDecimal(row.available.amount)
}

export function holdsPrepaidCredit(row: CreditAccountRow): boolean {
  if (!row.available || !row.creditLimit) return false
  if (row.available.currencyCode !== row.creditLimit.currencyCode) return false
  return compareDecimals(row.available.amount, row.creditLimit.amount) > 0
}

export const CREDIT_ACCOUNTS_CRUD_PATH = 'customer_groups/customer-groups/credit-accounts'
export const CREDIT_AMOUNT_MAX_DECIMAL_PLACES = 2

const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/

function toCanonicalAmount(value: unknown): string | null {
  if (typeof value !== 'string' || !isDecimalInput(value)) return null
  const canonical = decimalToString(value)
  return countDecimalPlaces(canonical) > CREDIT_AMOUNT_MAX_DECIMAL_PLACES ? null : canonical
}

export function parseCreditLimitInput(value: unknown): string | null {
  const amount = toCanonicalAmount(value)
  return amount === null || isNegativeDecimal(amount) ? null : amount
}

export function parseAdjustAmountInput(value: unknown): string | null {
  const amount = toCanonicalAmount(value)
  return amount === null || isZeroDecimal(amount) ? null : amount
}

export function parseCurrencyCodeInput(value: unknown): string | null {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : ''
  return CURRENCY_CODE_PATTERN.test(code) ? code : null
}

const serverErrorSchema = z.object({
  message: z.string().optional(),
  code: z.string().optional(),
  status: z.number().optional(),
})

export type CreditServerError = { message: string | null; code: string | null; status: number | null }

export function readCreditServerError(error: unknown): CreditServerError {
  const parsed = serverErrorSchema.safeParse(error)
  if (!parsed.success) return { message: null, code: null, status: null }
  const message = parsed.data.message?.trim()
  return { message: message ? message : null, code: parsed.data.code ?? null, status: parsed.data.status ?? null }
}
