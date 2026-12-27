import { translateCustomerToolMessage } from './translations'
import { z } from 'zod'
import type { MoneyInput } from '@open-mercato/shared/lib/money'
import { isInAiToolScope, resolveAiToolScope } from '@open-mercato/core/modules/directory/utils/aiToolScope'
import { resolveAiToolRecordReadGuard } from '@open-mercato/shared/lib/access/aiTool'
import { compareDecimals, decimalToNumber, decimalToString, parseDecimal } from '@open-mercato/shared/lib/decimal'
import { E } from '#generated/entities.ids.generated'
import { expandDealStatusAliases } from '../lib/dealStatus'
import { isDealClosedForReopen } from '../lib/dealReopen'
import { resolveDealStatusVocabulary } from '../lib/dealStatusVocabulary'
import { buildDealCitationLabel } from '../lib/recordLinks'
import { registerCitations, toDealCitation } from './_citations'
import { readProjectedString, toIso } from './_shared'
import { runCustomerApi } from './api-operation'
import { dealFilters, dealListQuery, readDealRow, type DealListPage } from './deal-read'
import type { CustomersAiToolDefinition, CustomersToolContext } from './types'

export function computeHealthScore(daysSinceLastActivity: number, windowDays = 30): number {
  return Math.min(100, Math.max(0, ((windowDays - daysSinceLastActivity) / windowDays) * 100))
}

export function msTodays(ms: number): number {
  return Math.floor(ms / 86_400_000)
}

const analyzeDealsInput = z.object({
  ...dealFilters,
  dealIds: z.array(z.string().uuid()).min(1).max(10_000).optional()
    .describe('Exact selected deal IDs. Supply every selected ID, even when requesting a short result page.'),
  dealStageFilter: z.string().trim().optional().describe('Status or legacy stage label. Prefer pipelineStageId for a specific stage.'),
  daysOfActivityWindow: z.number().int().min(1).max(365).default(30)
    .describe('Stalled after this many complete days with no visible completed call, email or meeting.'),
  limit: z.number().int().min(1).max(100).default(25),
  offset: z.number().int().min(0).default(0),
})

type DealAnalysisItem = {
  id: string
  title: string
  value: number | null
  money: MoneyInput | null
  valueCurrency: string | null
  pipelineId: string | null
  pipelineStageId: string | null
  stage: string | null
  status: string
  lastContactedAt: string | null
  daysSinceLastActivity: number
  primaryContact: string | null
  healthScore: number
  stalled: boolean
}

const pageSize = 100

async function* dealPages(
  ctx: CustomersToolContext,
  query: Awaited<ReturnType<typeof dealListQuery>>,
  selection: string[] | undefined,
) {
  for (let start = 0; start < (selection?.length ?? 1); start += pageSize) {
    const ids = selection?.slice(start, start + pageSize)
    let lastId: unknown
    for (let page = 1; ; page++) {
      ctx.abortSignal?.throwIfAborted()
      const response = await runCustomerApi<DealListPage>(ctx, {
        method: 'GET',
        path: '/customers/deals',
        query: { ...query, ...(ids ? { ids: ids.join(',') } : {}), page, pageSize, sortField: 'createdAt', sortDir: 'asc' },
      }, analyzeDealsToolDefinition)
      const rows = response.items
      if (!rows.length) break
      const endId = rows[rows.length - 1]?.id
      if (endId === lastId) throw new Error(await translateCustomerToolMessage('customers.aiTools.errors.listDidNotAdvance', 'The deal list did not advance. Retry the analysis.'))
      lastId = endId
      yield ids ? rows.filter((row) => typeof row.id === 'string' && ids.includes(row.id)) : rows
      if (ids || rows.length < pageSize || (!response.totalIsCapped && response.total === page * pageSize)) break
    }
  }
}

function rank(left: DealAnalysisItem, right: DealAnalysisItem) {
  return Number(right.stalled) - Number(left.stalled)
    || left.healthScore - right.healthScore
    || (left.valueCurrency ?? '').localeCompare(right.valueCurrency ?? '')
    || compareDecimals(right.money?.amount ?? 0, left.money?.amount ?? 0)
}

const analyzeDealsToolDefinition: CustomersAiToolDefinition = {
  name: 'customers.analyze_deals',
  displayName: 'Analyze deals',
  description:
    'Rank open CRM opportunities by time since visible completed contact. Pass dealIds for selections. Default open pipeline includes open and in_progress without closure. Stalled includes no visible contact. totalAnalyzed and stalledCount cover all ranked deals, pageStalledCount only this page. Missing recency access is counted separately. Compare money.amount only within its currency.',
  inputSchema: analyzeDealsInput,
  requiredFeatures: ['customers.deals.view'],
  tags: ['read', 'customers', 'analytics', 'citations'],
  isMutation: false,
  handler: async (rawInput, ctx) => {
    const input = analyzeDealsInput.parse(rawInput)
    const { daysOfActivityWindow: windowDays, offset, limit } = input
    const scope = await resolveAiToolScope({ ...ctx, tool: analyzeDealsToolDefinition })
    const selection = input.dealIds && [...new Set(input.dealIds.map((id) => id.toLowerCase()))]
    const { vocabulary } = await resolveDealStatusVocabulary(ctx.container, scope.tenantId)
    const legacy = input.dealStageFilter?.toLowerCase()
    const legacyStatuses = legacy ? expandDealStatusAliases([legacy], vocabulary).map((value) => value.toLowerCase()) : []
    const defaultOpen = !input.status && !legacy && !input.pipelineStageId
    const openOnly = defaultOpen || input.status === 'open' || input.status === 'in_progress'
    const query = await dealListQuery(defaultOpen ? { ...input, status: 'open,in_progress' } : input)
    const access = resolveAiToolRecordReadGuard(ctx, analyzeDealsToolDefinition.requiredFeatures)
    const now = Date.now()
    const ranked: DealAnalysisItem[] = []
    let totalAnalyzed = 0
    let stalledCount = 0
    let recencyUnavailableCount = 0
    if (!scope.denyAll) {
      for await (const rows of dealPages(ctx, query, selection)) {
        const candidates = rows.map(readDealRow).filter((row) => row.id && isInAiToolScope(row, scope))
        const visible = await access.readRows(E.customers.customer_deal, candidates)
        const visibleIds = new Set(visible.map((row) => row.id))
        const contacts = rows.flatMap((row) => {
          if (typeof row.id !== 'string' || !visibleIds.has(row.id) || !Array.isArray(row.people)) return []
          const people: Record<string, unknown>[] = row.people
          const person = people.find((entry) => entry?.isPrimary === true)
          const displayName = readProjectedString(person?.label)?.trim()
          if (typeof person?.id !== 'string' || !person.id || !displayName || displayName === person.id) return []
          return [{ id: person.id, dealId: row.id, displayName }]
        })
        const contactNames = new Map(contacts.map((row) => [row.id, row.displayName]))
        const allowed = await access.readRows(E.customers.customer_entity, contacts)
        const primaryContacts = new Map(allowed
          .filter((row) => row.displayName === contactNames.get(row.id))
          .map((row) => [row.dealId, row.displayName]))
        for (const deal of visible) {
          if (!deal.id || !deal.status) continue
          if (openOnly && (!['open', 'in_progress'].includes(deal.status) || isDealClosedForReopen(deal, vocabulary))) continue
          if (legacy && !legacyStatuses.includes(deal.status.toLowerCase()) && deal.pipelineStage?.toLowerCase() !== legacy) continue
          const lastContactedAt = toIso(deal.lastContactedAt)
          if (deal.lastContactedAt !== null && (!lastContactedAt || Date.parse(lastContactedAt) > now)) {
            recencyUnavailableCount++
            continue
          }
          const daysSinceLastActivity = lastContactedAt ? msTodays(now - Date.parse(lastContactedAt)) : windowDays
          const stalled = daysSinceLastActivity >= windowDays
          const value = parseDecimal(deal.valueAmount)
          if (stalled) stalledCount++
          totalAnalyzed++
          ranked.push({
            id: deal.id,
            title: deal.title ?? '',
            value: value ? decimalToNumber(value) : null,
            money: value && deal.valueCurrency ? { amount: decimalToString(value), currencyCode: deal.valueCurrency } : null,
            valueCurrency: deal.valueCurrency,
            pipelineId: deal.pipelineId,
            pipelineStageId: deal.pipelineStageId,
            stage: deal.pipelineStage ?? deal.status,
            status: deal.status,
            lastContactedAt,
            daysSinceLastActivity,
            primaryContact: primaryContacts.get(deal.id) ?? null,
            healthScore: Math.round(computeHealthScore(daysSinceLastActivity, windowDays)),
            stalled,
          })
        }
        ranked.sort(rank)
        if (ranked.length > offset + limit) ranked.length = offset + limit
      }
    }
    const deals = ranked.slice(offset)
    registerCitations(ctx, deals.map((deal) => toDealCitation({ dealId: deal.id, label: buildDealCitationLabel(deal) })))
    return {
      deals,
      totalMatched: totalAnalyzed + recencyUnavailableCount,
      totalAnalyzed,
      recencyUnavailableCount,
      stalledCount,
      windowDays,
      asOf: new Date(now).toISOString(),
      limit,
      offset,
      returnedCount: deals.length,
      pageStalledCount: deals.filter((deal) => deal.stalled).length,
      hasMore: offset + deals.length < totalAnalyzed,
    }
  },
}

export const dealAnalyzerAiTools: CustomersAiToolDefinition[] = [analyzeDealsToolDefinition]
export default dealAnalyzerAiTools
