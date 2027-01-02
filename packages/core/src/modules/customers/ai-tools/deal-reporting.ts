import { translateCustomerToolMessage } from './translations'
import { z } from 'zod'
import { resolveAiToolRecordReadGuard } from '@open-mercato/shared/lib/access/aiTool'
import { fieldHookAppliesTo } from '@open-mercato/shared/lib/access/types'
import { serializeTree } from '@open-mercato/shared/lib/query/advanced-filter'
import { makeMultiRuleTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { E } from '#generated/entities.ids.generated'
import type { DealsSummaryResponse } from '../api/deals/summary/route'
import { getQuarterWindow, getTrailingWindow } from '../lib/dealsMetrics'
import { runCustomerApi } from './api-operation'
import { dealFilters, dealListQuery } from './deal-read'
import type { CustomersAiToolDefinition } from './types'

const summaryInput = z.strictObject({
  range: z.enum(['quarter', '3m', '6m', '12m']).default('quarter'),
})

const summarizeDeals: CustomersAiToolDefinition = {
  name: 'customers.summarize_deals',
  displayName: 'Summarize pipeline',
  description: 'CRM-wide pipeline snapshot and period comparison for the authorized organization scope. Quarter or last 3, 6 or 12 calendar months including the current month. Use aggregate_deals for filtering or native currency totals.',
  inputSchema: summaryInput,
  requiredFeatures: ['customers.deals.view'],
  tags: ['read', 'customers', 'analytics'],
  isMutation: false,
  async handler(raw, ctx) {
    const { range } = summaryInput.parse(raw)
    const access = resolveAiToolRecordReadGuard(ctx, summarizeDeals.requiredFeatures)
    const entity = E.customers.customer_deal
    if ((await access.decision(entity)).kind !== 'unrestricted') {
      throw new Error(await translateCustomerToolMessage('customers.aiTools.errors.summaryRestricted', 'The organization summary cannot apply record restrictions. Use customers.aggregate_deals instead.'))
    }
    const fieldHook = access.access.fieldHook
    if (fieldHook && fieldHookAppliesTo(fieldHook, entity)) {
      if (!access.subject) throw new Error('[internal] Missing deal access subject')
      await fieldHook.validateQuery(entity, access.subject, {
        filter: ['status', 'closure_outcome', 'created_at', 'closed_at', 'expected_close_at'],
        group: ['pipeline_stage', 'owner_user_id', 'value_currency', 'created_at', 'closed_at'],
        aggregate: ['value_amount'], sort: [], search: [],
      })
    }
    const now = new Date()
    const { start, end } = range === 'quarter' ? getQuarterWindow(now) : getTrailingWindow(now, Number.parseInt(range, 10))
    const result = await runCustomerApi<DealsSummaryResponse>(ctx, {
      method: 'GET', path: '/customers/deals/summary', query: { range },
    }, summarizeDeals)
    return {
      ...result,
      asOf: now.toISOString(),
      window: { fromInclusive: start.toISOString(), toExclusive: end.toISOString(), timezone: 'UTC' },
      timeBasis: 'Pipeline and active deals are current open and in-progress records. Their deltas compare creation dates. Won and win rate use actual close dates in the selected window versus the preceding window.',
      currencyBasis: result.baseCurrencyCode
        ? 'Current CRM rates per organization. Prefer exact amounts. If convertedAll is false, report missingRateCurrencies and label totals partial.'
        : 'No shared base currency. Use customers.aggregate_deals for amounts by currency.',
      ...(!result.baseCurrencyCode ? {
        pipelineValue: null,
        wonThisQuarter: { dealsClosed: result.wonThisQuarter.dealsClosed },
      } : {}),
    }
  },
}

const aggregateInput = z.strictObject({
  ...dealFilters,
  dealIds: z.array(z.string().uuid()).min(1).max(200).optional(),
})
type Aggregate = {
  baseCurrencyCode: string | null
  perStage: Array<{
    stageId: string
    count: number
    openCount: number
    convertedAll: boolean
    missingRateCurrencies: string[]
    byCurrency: Array<{ currency: string; count: number }>
  }>
}

const aggregateDeals: CustomersAiToolDefinition = {
  name: 'customers.aggregate_deals',
  displayName: 'Aggregate deals by stage and currency',
  description: 'Complete filtered CRM board totals by stage ID and native currency across all matching records. Includes closed deals unless filtered. Use closedAt bounds for actual outcomes and expectedCloseAt bounds for forecasts. All bounds are inclusive timestamps with offsets.',
  inputSchema: aggregateInput,
  requiredFeatures: ['customers.deals.view'],
  tags: ['read', 'customers', 'analytics'],
  isMutation: false,
  async handler(raw, ctx) {
    const input = aggregateInput.parse(raw)
    const { pipelineStageId, valueCurrency, ...filters } = await dealListQuery(input)
    const rules: Parameters<typeof makeMultiRuleTree>[0] = []
    if (pipelineStageId) rules.push({ field: 'pipeline_stage_id', operator: 'is', value: pipelineStageId })
    if (valueCurrency) rules.push({ field: 'value_currency', operator: 'is', value: valueCurrency })
    if (input.dealIds) rules.push({ field: 'id', operator: 'is_any_of', value: input.dealIds })
    const query = { ...filters, ...(rules.length ? serializeTree(makeMultiRuleTree(rules)) : {}) }
    const result = await runCustomerApi<Aggregate>(ctx, {
      method: 'GET', path: '/customers/deals/aggregate', query,
    }, aggregateDeals)
    return {
      ...result,
      filters: input,
      asOf: new Date().toISOString(),
      totalMatched: result.perStage.reduce((sum, stage) => sum + stage.count, 0),
      timeBasis: 'Current snapshot. Datetime bounds are inclusive. closedAt is actual and expectedCloseAt is forecast.',
      currencyBasis: 'Prefer byCurrency.totalExact in each original currency. Never add different currencies. Board conversions use current rates and the first scoped organization. Missing rates make the base total partial. Unspecified currencies contribute only to counts.',
      convertedAll: Boolean(result.baseCurrencyCode) && result.perStage.every((stage) => stage.convertedAll),
      missingRateCurrencies: [...new Set(result.perStage.flatMap((stage) => stage.missingRateCurrencies))],
    }
  },
}

const dealReportingTools: CustomersAiToolDefinition[] = [summarizeDeals, aggregateDeals]
export default dealReportingTools
