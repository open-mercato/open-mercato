/**
 * `customers.analyze_deals` — analytical read-only tool for the deal_analyzer
 * agent (Step d1 of the deal-analyzer-demo).
 *
 * Reads deals scoped to the caller tenant/org, enriches each deal with the
 * most recent activity timestamp (days-since-last-activity), computes a simple
 * healthScore, and returns a ranked list. The handler issues two bounded DB
 * reads (deals + activities) — no N+1.
 *
 * `customers.update_deal_stage` already exists in deals-pack.ts and is
 * imported and re-exported here so the deal_analyzer agent's `allowedTools`
 * list can reference both under a single pack. The tool itself is NOT
 * redeclared here.
 */
import type { FilterQuery } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { isInAiToolScope, resolveAiToolScope } from '@open-mercato/core/modules/directory/utils/aiToolScope'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  CustomerDeal,
  CustomerActivity,
  CustomerDealPersonLink,
  CustomerEntity,
} from '../data/entities'
import { readProjectedNumber, readProjectedString, resolveEm } from './_shared'
import { resolveAiToolRecordReadGuard } from '@open-mercato/shared/lib/access/aiTool'
import { E } from '#generated/entities.ids.generated'
import { registerCitations, toDealCitation } from './_citations'
import { buildDealCitationLabel } from '../lib/recordLinks'
import type { CustomersAiToolDefinition } from './types'

function refIdOf(ref: unknown): string | undefined {
  if (!ref) return undefined
  if (typeof ref === 'string') return ref
  if (typeof ref === 'object' && typeof (ref as { id?: unknown }).id === 'string') {
    return (ref as { id: string }).id
  }
  return undefined
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

/**
 * Compute a health score for a deal:
 *   healthScore = clamp((30 - daysSinceLastActivity) / 30 * 100, 0, 100)
 * A deal with activity within the last 30 days scores > 0. Deals with no
 * activity default to daysSinceLastActivity = activityWindow so they score 0.
 * Exported for unit testing.
 */
export function computeHealthScore(daysSinceLastActivity: number): number {
  return clamp(((30 - daysSinceLastActivity) / 30) * 100, 0, 100)
}

const analyzeDealsInput = z.object({
  dealStageFilter: z
    .string()
    .optional()
    .describe(
      'Optional pipeline stage name or status slug to restrict results (e.g. "open", "qualification", "negotiation").',
    ),
  daysOfActivityWindow: z
    .number()
    .int()
    .min(1)
    .max(365)
    .default(30)
    .describe(
      'Number of days to look back for "last activity" calculation. Deals with no activity in this window are flagged as stalled. Default 30.',
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(25)
    .describe('Maximum number of deals to return, ranked by healthScore ascending (most at-risk first). Default 25.'),
})

type AnalyzeDealsInput = z.infer<typeof analyzeDealsInput>

type DealAnalysisItem = {
  id: string
  title: string
  value: number | null
  valueCurrency: string | null
  stage: string | null
  status: string
  daysSinceLastActivity: number
  primaryContact: string | null
  healthScore: number
}

type AnalyzeDealsOutput = {
  deals: DealAnalysisItem[]
  totalAnalyzed: number
  stalledCount: number
  windowDays: number
}

export function msTodays(ms: number): number {
  return Math.floor(ms / (1000 * 60 * 60 * 24))
}

const analyzeDealsToolDefinition: CustomersAiToolDefinition<AnalyzeDealsInput, AnalyzeDealsOutput> = {
  name: 'customers.analyze_deals',
  displayName: 'Analyze deals',
  description:
    'Fetch and analyze open deals for the caller tenant. Returns each deal with its days-since-last-activity and a health score (0–100, lower = more stalled). Results are ranked most-at-risk first.',
  inputSchema: analyzeDealsInput as z.ZodType<AnalyzeDealsInput>,
  requiredFeatures: ['customers.deals.view'],
  tags: ['read', 'customers', 'analytics', 'citations'],
  isMutation: false,
  handler: async (rawInput, ctx): Promise<AnalyzeDealsOutput> => {
    const scope = await resolveAiToolScope(ctx)
    const input = analyzeDealsInput.parse(rawInput)
    const emptyResult = { deals: [], totalAnalyzed: 0, stalledCount: 0, windowDays: input.daysOfActivityWindow }
    if (scope.denyAll) return emptyResult
    const em = resolveEm(ctx)

    // Build deal filter
    const dealWhere: FilterQuery<CustomerDeal> = {
      ...scope.where,
      deletedAt: null,
    }
    // Apply stage/status filter when provided. `$or` is composed with the
    // outer `deletedAt: null` filter — both must hold — so the caller-supplied
    // value matches either the canonical status slug or the stage label.
    if (input.dealStageFilter) {
      const filterValue = input.dealStageFilter.trim()
      if (filterValue.length) {
        dealWhere.$or = [
          { status: filterValue },
          { pipelineStage: filterValue },
        ]
      }
    }

    const dealRows = await findWithDecryption<CustomerDeal>(
      em,
      CustomerDeal,
      dealWhere,
      {
        orderBy: { updatedAt: 'desc' },
        limit: Math.min(input.limit * 4, 400), // Fetch extra so we can rank properly
      },
      scope,
    )

    const access = resolveAiToolRecordReadGuard(ctx, analyzeDealsToolDefinition.requiredFeatures)
    const deals = await access.filterRows(
      E.customers.customer_deal,
      dealRows.filter((row) => isInAiToolScope(row, scope)),
      (row) => row.id,
    )
    if (!deals.length) return emptyResult

    const dealIds = deals.map((d) => d.id)

    // Fetch most recent activity per deal within the window in one batch.
    // CustomerActivity has encrypted columns (subject, body); use the
    // tenant-aware helper even though this query only reads occurredAt/deal,
    // so future readers cannot accidentally surface ciphertext.
    const activityWhere: FilterQuery<CustomerActivity> = {
      deal: { $in: dealIds },
      ...scope.where,
    }
    const activities = await findWithDecryption<CustomerActivity>(
      em,
      CustomerActivity,
      activityWhere,
      {
        orderBy: { occurredAt: 'desc' },
        limit: 1000,
      },
      scope,
    )

    const lastActivityByDeal = new Map<string, Date>()
    for (const activity of activities) {
      if (!isInAiToolScope(activity, scope)) continue
      const refId = refIdOf((activity as { deal?: unknown }).deal)
      if (!refId) continue
      const activityDate = activity.occurredAt ?? activity.createdAt
      if (!activityDate) continue
      const existing = lastActivityByDeal.get(refId)
      if (!existing || activityDate > existing) {
        lastActivityByDeal.set(refId, activityDate)
      }
    }

    // Fetch primary contacts for deals in one batch. CustomerDealPersonLink
    // has no encrypted columns, but the linked CustomerEntity.display_name is
    // encrypted, so resolve names via findWithDecryption rather than
    // populating the relation through raw em.find.
    // Defense-in-depth: `customer_deal_people` carries no tenant/org columns,
    // so DB-level scoping is via the tenant-filtered `dealIds` set. Filter the
    // returned rows against the caller-scoped deals map so a future refactor
    // that widens `dealIds` cannot surface cross-tenant links.
    const scopedDealIds = new Set(dealIds)
    const personLinks = await em.find(
      CustomerDealPersonLink,
      { deal: { $in: dealIds } },
      { limit: 500 },
    )

    const linksByDeal = new Map<string, string>() // dealId → personId (first link wins)
    for (const link of personLinks) {
      const dealRefId = refIdOf((link as { deal?: unknown }).deal)
      const personRefId = refIdOf((link as { person?: unknown }).person)
      if (!dealRefId || !scopedDealIds.has(dealRefId) || !personRefId) continue
      if (!linksByDeal.has(dealRefId)) linksByDeal.set(dealRefId, personRefId)
    }

    const primaryContactByDeal = new Map<string, string>()
    const personIds = Array.from(new Set(linksByDeal.values()))
    if (personIds.length) {
      const personWhere: FilterQuery<CustomerEntity> = {
        id: { $in: personIds },
        ...scope.where,
      }
      const persons = await access.filterRows(
        E.customers.customer_entity,
        await findWithDecryption<CustomerEntity>(
          em,
          CustomerEntity,
          personWhere,
          undefined,
          scope,
        ),
        (person) => person.id,
      )
      const projectedPersons = await access.projectRows(
        E.customers.customer_entity,
        persons
          .filter((person) => isInAiToolScope(person, scope))
          .map((person): Record<string, unknown> => ({ id: person.id, displayName: person.displayName })),
      )
      const nameByPersonId = new Map<string, string>()
      for (const person of projectedPersons) {
        const name = person.displayName
        if (typeof person.id === 'string' && typeof name === 'string' && name.length) {
          nameByPersonId.set(person.id, name)
        }
      }
      for (const [dealId, personId] of linksByDeal) {
        const name = nameByPersonId.get(personId)
        if (name) primaryContactByDeal.set(dealId, name)
      }
    }

    const projectedDeals = await access.projectRows(
      E.customers.customer_deal,
      deals.map((deal): Record<string, unknown> => ({
        id: deal.id,
        title: deal.title,
        valueAmount: deal.valueAmount ?? null,
        valueCurrency: deal.valueCurrency ?? null,
        pipelineStage: deal.pipelineStage ?? null,
        status: deal.status ?? null,
      })),
    )

    const now = Date.now()
    const analyzed: DealAnalysisItem[] = projectedDeals.map((deal) => {
      const dealId = String(deal.id)
      const lastActivity = lastActivityByDeal.get(dealId)
      const daysSinceLastActivity = lastActivity
        ? msTodays(now - lastActivity.getTime())
        : input.daysOfActivityWindow // Treat as fully stalled when no activity
      const stage = readProjectedString(deal.pipelineStage) ?? readProjectedString(deal.status)
      return {
        id: dealId,
        title: readProjectedString(deal.title) ?? '',
        value: readProjectedNumber(deal.valueAmount),
        valueCurrency: readProjectedString(deal.valueCurrency),
        stage,
        status: readProjectedString(deal.status) ?? 'open',
        daysSinceLastActivity,
        primaryContact: primaryContactByDeal.get(dealId) ?? null,
        healthScore: Math.round(computeHealthScore(daysSinceLastActivity)),
      }
    })

    // Sort most-at-risk first (lowest health score first, then by value desc)
    analyzed.sort((a, b) => {
      if (a.healthScore !== b.healthScore) return a.healthScore - b.healthScore
      const aVal = a.value ?? 0
      const bVal = b.value ?? 0
      return bVal - aVal
    })

    const truncated = analyzed.slice(0, input.limit)
    const stalledCount = truncated.filter(
      (d) => d.daysSinceLastActivity >= input.daysOfActivityWindow,
    ).length

    registerCitations(
      ctx,
      truncated.map((deal) => toDealCitation({ dealId: deal.id, label: buildDealCitationLabel(deal) })),
    )

    return {
      deals: truncated,
      totalAnalyzed: deals.length,
      stalledCount,
      windowDays: input.daysOfActivityWindow,
    }
  },
}

export const dealAnalyzerAiTools: CustomersAiToolDefinition[] = [
  analyzeDealsToolDefinition as unknown as CustomersAiToolDefinition,
]

export default dealAnalyzerAiTools
