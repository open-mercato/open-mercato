import { CrudHttpError, conflict } from '@open-mercato/shared/lib/crud/errors'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'

const codes = {
  currencyRequired: 'DEAL_CURRENCY_REQUIRED',
  currencyInvalid: 'DEAL_CURRENCY_INVALID',
  currencyUnavailable: 'DEAL_CURRENCY_UNAVAILABLE',
  currencyMismatch: 'DEAL_LINES_CURRENCY_MISMATCH',
  sourceUnavailable: 'DEAL_LINE_SOURCE_UNAVAILABLE',
  sourceNotFound: 'DEAL_LINE_SOURCE_NOT_FOUND',
  discountPercent: 'DEAL_LINE_DISCOUNT_INVALID',
  discountAmount: 'DEAL_LINE_DISCOUNT_INVALID',
  discountUnexpected: 'DEAL_LINE_DISCOUNT_INVALID',
  discountTooLarge: 'DEAL_LINE_DISCOUNT_TOO_LARGE',
  totalTooLarge: 'DEAL_LINE_TOTAL_TOO_LARGE',
  tooManyLines: 'DEAL_LINES_LIMIT_REACHED',
  amountIsCalculated: 'DEAL_VALUE_IS_CALCULATED',
} as const

export type DealLineErrorReason = keyof typeof codes

export function dealLineFieldError(translate: TranslateWithFallbackFn, reason: DealLineErrorReason, field: string) {
  const error = translate(`customers.deals.lineItems.errors.${reason}`)
  return new CrudHttpError(400, { code: codes[reason], error, fieldErrors: { [field]: error } })
}

export function dealLineChanged(translate: TranslateWithFallbackFn) {
  return conflict(translate('customers.deals.lineItems.errors.changed'))
}

export function idempotencyKeyReused(translate: TranslateWithFallbackFn) {
  return new CrudHttpError(409, {
    code: 'IDEMPOTENCY_KEY_REUSED',
    error: translate('customers.deals.lineItems.errors.keyReused'),
  })
}

export function dealVersionRequired(translate: TranslateWithFallbackFn) {
  return new CrudHttpError(428, {
    code: 'DEAL_VERSION_REQUIRED',
    error: translate('customers.deals.lineItems.errors.versionRequired'),
  })
}
