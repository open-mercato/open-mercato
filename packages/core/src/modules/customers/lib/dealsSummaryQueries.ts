import type { EntityManager as CoreEntityManager } from '@mikro-orm/core'
import { getDealStatusAliases, type DealStatusVocabulary } from './dealStatus'
import { NORMALIZED_DEAL_STATUS_SQL } from './dealStatusSql'
import { buildDealTimingSql } from './stuckDeals'
import type { PositionalSqlFragment } from '@open-mercato/shared/lib/access/route'

type DateWindow = {
  start: Date
  end: Date
}

export type OpenPipelineRow = {
  organization_id: string
  stage: string | null
  currency: string | null
  total: string | number | null
  count: string | number
  owner_user_id: string | null
}

export type WindowSumRow = {
  organization_id: string
  currency: string | null
  current_total: string | number | null
  current_count: string | number
  previous_total: string | number | null
  previous_count: string | number
}

export type WinLossRow = {
  current_won: string | number
  current_lost: string | number
  previous_won: string | number
  previous_lost: string | number
}

export type WinRateMonthRow = {
  period: string
  won: string | number
  lost: string | number
}

export type MonthlyCurrencyRow = {
  organization_id: string
  period: string
  currency: string | null
  count: string | number
  total: string | number | null
}

export type DealsSummaryQueryRows = {
  openRows: OpenPipelineRow[]
  inflowRows: WindowSumRow[]
  wonRows: WindowSumRow[]
  winLossRows: WinLossRow[]
  seriesRows: WinRateMonthRow[]
  /** All non-deleted deals created per trailing month and currency (pipeline inflow trend). */
  inflowSeriesRows: MonthlyCurrencyRow[]
  /** Deals won per trailing month and currency (won value trend). */
  wonSeriesRows: MonthlyCurrencyRow[]
  attentionCount: string | number
}

export type DealsSummaryQueryInput = {
  em: CoreEntityManager
  tenantId: string
  organizationIds: string[]
  currentQuarter: DateWindow
  previousQuarter: DateWindow
  seriesStart: Date
  vocabulary?: DealStatusVocabulary
  accessFragment?: PositionalSqlFragment | null
}

type SqlPredicate = {
  clause: string
  values: string[]
}

function buildOutcomeDealPredicate(outcome: 'won' | 'lost', vocabulary?: DealStatusVocabulary): SqlPredicate {
  if (!vocabulary) {
    return {
      clause: outcome === 'won'
        ? "status = 'win' OR closure_outcome = 'won'"
        : "status IN ('lost', 'loose') OR closure_outcome = 'lost'",
      values: [],
    }
  }
  const aliases = Array.from(new Set(getDealStatusAliases(vocabulary)[outcome].map((alias) => alias.toLowerCase())))
  const placeholders = aliases.map(() => '?').join(',')
  return {
    clause: `${NORMALIZED_DEAL_STATUS_SQL} IN (${placeholders}) OR closure_outcome = '${outcome}'`,
    values: aliases,
  }
}

export function buildOpenDealPredicate(statuses: readonly string[]): SqlPredicate {
  if (statuses.length === 0) {
    throw new Error('[internal] Open-deal predicate requires at least one status')
  }

  const placeholders = statuses.map(() => '?').join(',')
  return {
    clause: `status IN (${placeholders}) AND closure_outcome IS NULL`,
    values: [...statuses],
  }
}

export async function loadDealsSummaryQueryRows(input: DealsSummaryQueryInput): Promise<DealsSummaryQueryRows> {
  if (input.organizationIds.length === 0) {
    throw new Error('[internal] Deals summary query requires an organization scope')
  }

  const connection = input.em.getConnection()
  const organizationPlaceholders = input.organizationIds.map(() => '?').join(',')
  const accessWhere = input.accessFragment ? ` AND (${input.accessFragment.sql})` : ''
  const scopeWhere = `customer_deals.tenant_id = ? AND customer_deals.organization_id IN (${organizationPlaceholders})
    AND customer_deals.deleted_at IS NULL${accessWhere}`
  const scopeValues: Array<string | number | boolean | null> = [
    input.tenantId,
    ...input.organizationIds,
    ...(input.accessFragment?.parameters ?? []),
  ]
  const openDealsPredicate = buildOpenDealPredicate(['open', 'in_progress'])
  const wonDealsPredicate = buildOutcomeDealPredicate('won', input.vocabulary)
  const lostDealsPredicate = buildOutcomeDealPredicate('lost', input.vocabulary)

  const openRows = await connection.execute<OpenPipelineRow[]>(
    `SELECT
        organization_id,
        pipeline_stage AS stage,
        UPPER(COALESCE(value_currency, '')) AS currency,
        COALESCE(SUM(value_amount), 0) AS total,
        COUNT(*) AS count,
        owner_user_id
      FROM customer_deals
      WHERE ${scopeWhere} AND ${openDealsPredicate.clause}
      GROUP BY organization_id, pipeline_stage, UPPER(COALESCE(value_currency, '')), owner_user_id`,
    [...scopeValues, ...openDealsPredicate.values],
  )

  const inflowRows = await connection.execute<WindowSumRow[]>(
    `SELECT
        organization_id,
        UPPER(COALESCE(value_currency, '')) AS currency,
        COALESCE(SUM(value_amount) FILTER (WHERE created_at >= ? AND created_at < ?), 0) AS current_total,
        COUNT(*) FILTER (WHERE created_at >= ? AND created_at < ?) AS current_count,
        COALESCE(SUM(value_amount) FILTER (WHERE created_at >= ? AND created_at < ?), 0) AS previous_total,
        COUNT(*) FILTER (WHERE created_at >= ? AND created_at < ?) AS previous_count
      FROM customer_deals
      WHERE ${scopeWhere} AND ${openDealsPredicate.clause}
      GROUP BY organization_id, UPPER(COALESCE(value_currency, ''))`,
    [
      input.currentQuarter.start.toISOString(),
      input.currentQuarter.end.toISOString(),
      input.currentQuarter.start.toISOString(),
      input.currentQuarter.end.toISOString(),
      input.previousQuarter.start.toISOString(),
      input.previousQuarter.end.toISOString(),
      input.previousQuarter.start.toISOString(),
      input.previousQuarter.end.toISOString(),
      ...scopeValues,
      ...openDealsPredicate.values,
    ],
  )

  const wonRows = await connection.execute<WindowSumRow[]>(
    `SELECT
        organization_id,
        UPPER(COALESCE(value_currency, '')) AS currency,
        COALESCE(SUM(value_amount) FILTER (WHERE updated_at >= ? AND updated_at < ?), 0) AS current_total,
        COUNT(*) FILTER (WHERE updated_at >= ? AND updated_at < ?) AS current_count,
        COALESCE(SUM(value_amount) FILTER (WHERE updated_at >= ? AND updated_at < ?), 0) AS previous_total,
        COUNT(*) FILTER (WHERE updated_at >= ? AND updated_at < ?) AS previous_count
      FROM customer_deals
      WHERE ${scopeWhere} AND (${wonDealsPredicate.clause})
      GROUP BY organization_id, UPPER(COALESCE(value_currency, ''))`,
    [
      input.currentQuarter.start.toISOString(),
      input.currentQuarter.end.toISOString(),
      input.currentQuarter.start.toISOString(),
      input.currentQuarter.end.toISOString(),
      input.previousQuarter.start.toISOString(),
      input.previousQuarter.end.toISOString(),
      input.previousQuarter.start.toISOString(),
      input.previousQuarter.end.toISOString(),
      ...scopeValues,
      ...wonDealsPredicate.values,
    ],
  )

  const winLossRows = await connection.execute<WinLossRow[]>(
    `SELECT
        COUNT(*) FILTER (WHERE (${wonDealsPredicate.clause}) AND updated_at >= ? AND updated_at < ?) AS current_won,
        COUNT(*) FILTER (WHERE (${lostDealsPredicate.clause}) AND updated_at >= ? AND updated_at < ?) AS current_lost,
        COUNT(*) FILTER (WHERE (${wonDealsPredicate.clause}) AND updated_at >= ? AND updated_at < ?) AS previous_won,
        COUNT(*) FILTER (WHERE (${lostDealsPredicate.clause}) AND updated_at >= ? AND updated_at < ?) AS previous_lost
      FROM customer_deals
      WHERE ${scopeWhere}`,
    [
      ...wonDealsPredicate.values,
      input.currentQuarter.start.toISOString(),
      input.currentQuarter.end.toISOString(),
      ...lostDealsPredicate.values,
      input.currentQuarter.start.toISOString(),
      input.currentQuarter.end.toISOString(),
      ...wonDealsPredicate.values,
      input.previousQuarter.start.toISOString(),
      input.previousQuarter.end.toISOString(),
      ...lostDealsPredicate.values,
      input.previousQuarter.start.toISOString(),
      input.previousQuarter.end.toISOString(),
      ...scopeValues,
    ],
  )

  const seriesRows = await connection.execute<WinRateMonthRow[]>(
    `SELECT
        to_char(date_trunc('month', updated_at AT TIME ZONE 'UTC'), 'YYYY-MM') AS period,
        COUNT(*) FILTER (WHERE ${wonDealsPredicate.clause}) AS won,
        COUNT(*) FILTER (WHERE ${lostDealsPredicate.clause}) AS lost
      FROM customer_deals
      WHERE ${scopeWhere} AND updated_at >= ?
      GROUP BY 1`,
    [...wonDealsPredicate.values, ...lostDealsPredicate.values, ...scopeValues, input.seriesStart.toISOString()],
  )

  const inflowSeriesRows = await connection.execute<MonthlyCurrencyRow[]>(
    `SELECT
        to_char(date_trunc('month', created_at AT TIME ZONE 'UTC'), 'YYYY-MM') AS period,
        UPPER(COALESCE(value_currency, '')) AS currency,
        COUNT(*) AS count,
        COALESCE(SUM(value_amount), 0) AS total,
        organization_id
      FROM customer_deals
      WHERE ${scopeWhere} AND created_at >= ?
      GROUP BY 1, 2, organization_id`,
    [...scopeValues, input.seriesStart.toISOString()],
  )

  const wonSeriesRows = await connection.execute<MonthlyCurrencyRow[]>(
    `SELECT
        to_char(date_trunc('month', updated_at AT TIME ZONE 'UTC'), 'YYYY-MM') AS period,
        UPPER(COALESCE(value_currency, '')) AS currency,
        COUNT(*) AS count,
        COALESCE(SUM(value_amount), 0) AS total,
        organization_id
      FROM customer_deals
      WHERE ${scopeWhere} AND (${wonDealsPredicate.clause}) AND updated_at >= ?
      GROUP BY 1, 2, organization_id`,
    [...scopeValues, ...wonDealsPredicate.values, input.seriesStart.toISOString()],
  )

  const timing = buildDealTimingSql({ mode: 'attention' })
  const [attentionRow] = await connection.execute<Array<{ count: string | number }>>(
    `SELECT COUNT(*) AS count FROM customer_deals
      ${timing.joins}
      WHERE ${scopeWhere} AND customer_deals.closure_outcome IS NULL AND (${timing.predicate})`,
    [...timing.joinValues, ...scopeValues, ...timing.predicateValues],
  )

  return {
    openRows,
    inflowRows,
    wonRows,
    winLossRows,
    seriesRows,
    inflowSeriesRows,
    wonSeriesRows,
    attentionCount: attentionRow?.count ?? 0,
  }
}
