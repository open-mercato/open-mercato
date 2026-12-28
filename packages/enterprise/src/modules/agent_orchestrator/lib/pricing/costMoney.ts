import { createLogger } from '@open-mercato/shared/lib/logger'
import { moneyFromColumns, moneyToColumns, type MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { CurrencyNotResolvedError, createMoney, resolveCurrency, type Currency } from '@open-mercato/shared/lib/money'

/**
 * Boundary between the pricing engine, which computes in integer micros
 * (1e-6 of the price currency), and the persisted run/process cost, which is a
 * `MoneyColumns` snapshot (exact decimal amount + currency code + decimal places).
 */

const logger = createLogger('agent_orchestrator').child({ component: 'cost-money' })

const MICROS_SCALE = 6

type ServiceContainer = { resolve<T = unknown>(name: string): T }

export type CostScope = { tenantId: string; organizationId: string }

/** Resolves the tenant's `Currency` for a code, or null when the tenant cannot use it. */
export type CostCurrencyResolver = (scope: CostScope, code: string) => Promise<Currency | null>

/** Exact decimal string for an integer micros value (`12345` → `"0.012345"`). */
export function microsToDecimalString(micros: number): string {
  const value = BigInt(Math.round(micros))
  const negative = value < BigInt(0)
  const digits = (negative ? -value : value).toString().padStart(MICROS_SCALE + 1, '0')
  const whole = digits.slice(0, digits.length - MICROS_SCALE)
  const fraction = digits.slice(digits.length - MICROS_SCALE).replace(/0+$/, '')
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`
}

/** Micros of a stored cost (rounded half-up to whole micros), or null. */
export function costColumnsToMicros(columns: MoneyColumns | null | undefined): number | null {
  if (!columns || columns.amount == null || !columns.currencyCode) return null
  const money = moneyFromColumns(columns)
  return Number(money.amount.times(1_000_000).round(0, 1).toFixed(0))
}

export function costColumnsCurrency(columns: MoneyColumns | null | undefined): string | null {
  return columns?.currencyCode ?? null
}

export function createCostCurrencyResolver(container: ServiceContainer): CostCurrencyResolver {
  const cache = new Map<string, Promise<Currency | null>>()
  return (scope, code) => {
    const key = `${scope.tenantId}:${scope.organizationId}:${code}`
    const cached = cache.get(key)
    if (cached) return cached
    const pending = resolveCurrency(container, { code, tenantId: scope.tenantId, organizationId: scope.organizationId }).catch(
      (error: unknown) => {
        if (!(error instanceof CurrencyNotResolvedError)) throw error
        logger.warn('run cost currency is not enabled for the organization; cost kept in the breakdown only', {
          code,
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
        })
        return null
      },
    )
    cache.set(key, pending)
    return pending
  }
}

/** `MoneyColumns` for a micros cost, or null when there is no cost or the currency cannot be resolved. */
export async function costMicrosToColumns(
  resolver: CostCurrencyResolver | null | undefined,
  scope: CostScope,
  micros: number | null | undefined,
  currencyCode: string | null | undefined,
): Promise<MoneyColumns | null> {
  if (micros == null || !resolver) return null
  const currency = await resolver(scope, (currencyCode || 'USD').toUpperCase())
  if (!currency) return null
  return moneyToColumns(createMoney(microsToDecimalString(micros), currency))
}
