import { resolveCurrencyDecimalPlaces } from '@open-mercato/shared/lib/currencyPrecision'
import { padDecimalPlaces, parseDecimal, resolveExactDecimal } from '@open-mercato/shared/lib/decimal'
import { parseDecryptedFieldValue } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { CheckoutTransaction } from '../data/entities'
import { DEFAULT_CHECKOUT_DECIMAL_PLACES } from './amountPrecision'

type CurrencyContainer = Parameters<typeof resolveCurrencyDecimalPlaces>[0]

function normalizeNotificationText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.replace(/[\r\n\u2028\u2029]+/g, ' ').trim()
  return normalized.length > 0 ? normalized : null
}

function readCustomerDataRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  if (typeof value !== 'string') return {}
  const parsed = parseDecryptedFieldValue(value)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : {}
}

export function resolveCheckoutPayerDisplayName(
  transaction: Pick<CheckoutTransaction, 'firstName' | 'lastName' | 'email' | 'customerData'> | null | undefined,
): string | null {
  if (!transaction) return null
  const customerData = readCustomerDataRecord(transaction.customerData)
  const firstName = normalizeNotificationText(transaction.firstName)
    ?? normalizeNotificationText(customerData.firstName)
  const lastName = normalizeNotificationText(transaction.lastName)
    ?? normalizeNotificationText(customerData.lastName)
  const fullName = [firstName, lastName].filter((part): part is string => part !== null).join(' ')
  if (fullName) return fullName

  const explicitName = normalizeNotificationText(customerData.name)
    ?? normalizeNotificationText(customerData.fullName)
  if (explicitName) return explicitName

  return normalizeNotificationText(transaction.email)
    ?? normalizeNotificationText(customerData.email)
}

export async function formatCheckoutNotificationAmount(
  container: CurrencyContainer,
  input: {
    amount?: string | number | null
    amountExact?: string | null
    currency?: string | null
    tenantId: string
    organizationId: string
  },
): Promise<string> {
  const resolved = resolveExactDecimal(input.amountExact, input.amount)
  const parsed = parseDecimal(resolved)
  if (parsed === null) return ''
  const currencyCode = normalizeNotificationText(input.currency)?.toUpperCase() ?? ''
  const decimalPlaces = (
    currencyCode
      ? await resolveCurrencyDecimalPlaces(container, {
          code: currencyCode,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
        })
      : null
  ) ?? DEFAULT_CHECKOUT_DECIMAL_PLACES
  return padDecimalPlaces(parsed, decimalPlaces)
}
