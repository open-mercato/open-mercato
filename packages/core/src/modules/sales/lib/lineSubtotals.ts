import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  DEFAULT_AMOUNT_DECIMAL_PLACES,
  countDecimalPlaces,
  parseDecimal,
} from '@open-mercato/shared/lib/decimal'
import { resolveCurrencyDecimalPlaces } from '@open-mercato/shared/lib/currencyPrecision'
import {
  CurrencyNotResolvedError,
  MAX_MONEY_DECIMAL_PLACES,
  createMoney,
  resolveCurrency,
  restoreMoney,
  serializeMoney,
  sumMoney,
  type Currency,
  type MoneyInput,
} from '@open-mercato/shared/lib/money'
import { SalesOrderLine, SalesQuoteLine } from '../data/entities'

type ServiceContainer = {
  resolve<T = unknown>(name: string): T
}

export type DocumentLineSubtotals = {
  lineSubtotalNet: MoneyInput
  lineSubtotalGross: MoneyInput
}

const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/

function inferFallbackDecimalPlaces(
  lines: ReadonlyArray<{ totalNetAmount?: string | null; totalGrossAmount?: string | null }>,
): number {
  let places = DEFAULT_AMOUNT_DECIMAL_PLACES
  for (const line of lines) {
    for (const raw of [line.totalNetAmount, line.totalGrossAmount]) {
      const parsed = parseDecimal(raw)
      if (!parsed) continue
      const count = countDecimalPlaces(parsed)
      if (count > places) places = count
    }
  }
  return Math.min(places, MAX_MONEY_DECIMAL_PLACES)
}

async function resolveLineSubtotalCurrency(
  container: ServiceContainer,
  lookup: { code: string; tenantId: string; organizationId: string },
  lines: ReadonlyArray<{ totalNetAmount?: string | null; totalGrossAmount?: string | null }>,
): Promise<Currency> {
  try {
    return await resolveCurrency(container, lookup)
  } catch (error) {
    if (!(error instanceof CurrencyNotResolvedError)) throw error
    // Existing documents may reference a currency that was later deactivated or
    // run when the currencies module is disabled; fall back to its configured or
    // ISO precision (or the lines' own scale) without rounding the line amounts.
    const configured = await resolveCurrencyDecimalPlaces(container, lookup)
    const decimalPlaces =
      typeof configured === 'number' &&
      Number.isInteger(configured) &&
      configured >= 0 &&
      configured <= MAX_MONEY_DECIMAL_PLACES
        ? configured
        : inferFallbackDecimalPlaces(lines)
    return restoreMoney({
      amount: '0',
      currencyCode: lookup.code,
      currencyDecimalPlaces: decimalPlaces,
    }).currency
  }
}

/**
 * Computes the authoritative pre-adjustment line subtotals (net and gross) for a
 * single sales order or quote directly from its persisted active line rows using
 * exact `Money` arithmetic (no intermediate rounding).
 */
export async function computeDocumentLineSubtotals(params: {
  container: ServiceContainer
  em: EntityManager
  kind: 'order' | 'quote'
  documentId: string
  currencyCode: string | null | undefined
  scope: { tenantId: string; organizationId: string }
}): Promise<DocumentLineSubtotals | null> {
  const normalizedCode = typeof params.currencyCode === 'string' ? params.currencyCode.trim().toUpperCase() : ''
  if (!CURRENCY_CODE_PATTERN.test(normalizedCode)) return null

  const lines =
    params.kind === 'order'
      ? await findWithDecryption(
          params.em,
          SalesOrderLine,
          {
            order: params.documentId,
            tenantId: params.scope.tenantId,
            organizationId: params.scope.organizationId,
            deletedAt: null,
          },
          { fields: ['id', 'totalNetAmount', 'totalGrossAmount'] },
          params.scope,
        )
      : await findWithDecryption(
          params.em,
          SalesQuoteLine,
          {
            quote: params.documentId,
            tenantId: params.scope.tenantId,
            organizationId: params.scope.organizationId,
            deletedAt: null,
          },
          { fields: ['id', 'totalNetAmount', 'totalGrossAmount'] },
          params.scope,
        )

  const currency = await resolveLineSubtotalCurrency(
    params.container,
    {
      code: normalizedCode,
      tenantId: params.scope.tenantId,
      organizationId: params.scope.organizationId,
    },
    lines,
  )

  const netValues = lines.map((line) => createMoney(line.totalNetAmount ?? '0', currency))
  const grossValues = lines.map((line) => createMoney(line.totalGrossAmount ?? '0', currency))

  return {
    lineSubtotalNet: serializeMoney(sumMoney(currency, netValues)),
    lineSubtotalGross: serializeMoney(sumMoney(currency, grossValues)),
  }
}
