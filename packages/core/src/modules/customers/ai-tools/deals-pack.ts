/**
 * `customers.list_deals` + `customers.get_deal` (Phase 1 WS-C, Step 3.9).
 * `customers.update_deal_stage` mutation tool (Phase 3 WS-C, Step 5.13).
 *
 * Phase 3a of `.ai/specs/implemented/2026-04-27-ai-tools-api-backed-dry-refactor.md`:
 * `customers.list_deals` is now an API-backed wrapper over
 * `GET /api/customers/deals`. Tool name, schema, requiredFeatures, and output
 * shape are unchanged.
 *
 * Phase 3c of the same spec migrates `customers.get_deal` to the documented
 * aggregate detail route. The handler issues 1 call without `includeRelated`
 * (`GET /customers/deals/<id>`) and 3 bounded calls with `includeRelated`
 * (deal detail + activities + comments by `dealId`). The 3-call cap matches
 * the spec's residual N+1 budget; deeper aggregation can earn a first-class
 * API later without touching the AI surface.
 */
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { createHash } from 'node:crypto'
import { defineApiBackedAiTool } from '@open-mercato/shared/lib/ai/api-backed-tool'
import {
  createAiApiOperationRunner,
  type AiApiOperationRequest,
  type AiToolExecutionContext,
} from '@open-mercato/shared/lib/ai/api-operation-runner'
import { resolveAiToolScope } from '@open-mercato/core/modules/directory/utils/aiToolScope'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerPipelineStage } from '../data/entities'
import { loadDealForScope, projectDealStageSnapshot, resolveEm } from './_shared'
import { resolveAiToolRecordReadGuard } from '@open-mercato/shared/lib/access/aiTool'
import {
  closureOutcomeFromPipelineStageLabel,
  dealClosureOutcomeFromStatus,
  loadClosurePipelineStageSnapshot,
  type DealClosureOutcome,
} from '../lib/closureStage'
import { canonicalDealStatus, isClosedDealStatus } from '../lib/dealStatus'
import { resolveDealStatusVocabulary } from '../lib/dealStatusVocabulary'
import { DEAL_TYPE_MAX_LENGTH } from '../lib/dealTypeConstants'
import { buildDealCitationLabel } from '../lib/recordLinks'
import {
  loadCustomerProfileIds,
  registerCitations,
  toCustomerCitation,
  toDealCitation,
} from './_citations'
import type { AiCitationCandidate } from '@open-mercato/shared/lib/ai/citations'
import {
  assertTenantScope,
  type CustomersAiToolDefinition,
  type CustomersToolLoadBeforeSingleRecord,
} from './types'

const listDealsInput = z
  .object({
    q: z.string().trim().optional().describe('Search text matched against deal title / description. Omit or leave empty to list all.'),
    limit: z.number().int().min(1).max(100).optional().describe('Maximum rows to return (default 50, max 100).'),
    offset: z.number().int().min(0).optional().describe('Number of rows to skip (default 0).'),
    personId: z.string().uuid().optional().describe('Return only deals linked to this person entity id.'),
    companyId: z.string().uuid().optional().describe('Return only deals linked to this company entity id.'),
    pipelineStageId: z.string().uuid().optional().describe('Return only deals at this pipeline stage.'),
    status: z.string().optional().describe('Filter by deal status (e.g. "open", "won", "lost").'),
    dealType: z.string().trim().min(1).max(DEAL_TYPE_MAX_LENGTH).optional().describe(
      'Exact, case-sensitive stored deal-type token, usually a configured value. Use the dealType returned by customers.list_deals or customers.get_deal.',
    ),
  })
  .passthrough()

type ListDealsInput = z.infer<typeof listDealsInput>

type ListDealsApiItem = {
  id?: string
  title?: string | null
  description?: string | null
  status?: string | null
  deal_type?: string | null
  pipeline_id?: string | null
  pipelineId?: string | null
  pipeline_stage_id?: string | null
  pipelineStageId?: string | null
  value_amount?: string | number | null
  valueAmount?: string | number | null
  value_currency?: string | null
  valueCurrency?: string | null
  probability?: number | null
  owner_user_id?: string | null
  ownerUserId?: string | null
  expected_close_at?: string | null
  expectedCloseAt?: string | null
  source?: string | null
  organization_id?: string | null
  organizationId?: string | null
  tenant_id?: string | null
  tenantId?: string | null
  created_at?: string | null
  createdAt?: string | null
}

type ListDealsApiResponse = {
  items?: ListDealsApiItem[]
  total?: number
}

type ListDealsOutput = {
  items: Array<Record<string, unknown>>
  total: number
  limit: number
  offset: number
}

const listDealsTool = Object.assign(defineApiBackedAiTool<ListDealsInput, ListDealsApiResponse, ListDealsOutput>({
  name: 'customers.list_deals',
  displayName: 'List deals',
  description:
    'Search / list deals for the caller tenant + organization. Optional filters include linked person / company / pipeline stage. Returns { items, total, totalIsCapped, limit, offset }. When totalIsCapped is true, total is a floor ("at least N", render it as "N+"), and pagination is exhausted only when a page returns fewer than limit items — never when offset reaches total.',
  inputSchema: listDealsInput,
  requiredFeatures: ['customers.deals.view'],
  toOperation: (input, ctx) => {
    assertTenantScope(ctx)
    const limit = input.limit ?? 50
    const offset = input.offset ?? 0
    const page = Math.floor(offset / limit) + 1

    const query: Record<string, string | number | boolean | null | undefined> = {
      page,
      pageSize: limit,
    }
    if (input.q?.trim()) query.search = input.q.trim()
    if (input.personId) query.personId = input.personId
    if (input.companyId) query.companyId = input.companyId
    if (input.pipelineStageId) query.pipelineStageId = input.pipelineStageId
    if (input.status) query.status = input.status
    if (input.dealType) query.dealType = input.dealType

    const operation: AiApiOperationRequest = {
      method: 'GET',
      path: '/customers/deals',
      query,
    }
    return operation
  },
  mapResponse: (response, input, ctx) => {
    const limit = input.limit ?? 50
    const offset = input.offset ?? 0
    const data = (response.data ?? {}) as ListDealsApiResponse
    const rawItems: ListDealsApiItem[] = Array.isArray(data.items) ? data.items : []
    registerCitations(
      ctx,
      rawItems
        .filter((row): row is ListDealsApiItem & { id: string } => typeof row.id === 'string' && row.id.length > 0)
        .map((row) => toDealCitation({ dealId: row.id, label: buildDealCitationLabel(row) })),
    )
    return {
      items: rawItems.map((row) => {
        const expectedCloseRaw = row.expected_close_at ?? row.expectedCloseAt ?? null
        const expectedCloseAt = expectedCloseRaw ? new Date(String(expectedCloseRaw)).toISOString() : null
        const createdAtRaw = row.created_at ?? row.createdAt ?? null
        const createdAt = createdAtRaw ? new Date(String(createdAtRaw)).toISOString() : null
        return {
          id: row.id,
          title: row.title ?? null,
          description: row.description ?? null,
          status: row.status ?? null,
          dealType: row.deal_type ?? null,
          pipelineId: row.pipeline_id ?? row.pipelineId ?? null,
          pipelineStageId: row.pipeline_stage_id ?? row.pipelineStageId ?? null,
          valueAmount: row.value_amount ?? row.valueAmount ?? null,
          valueCurrency: row.value_currency ?? row.valueCurrency ?? null,
          probability: row.probability ?? null,
          ownerUserId: row.owner_user_id ?? row.ownerUserId ?? null,
          expectedCloseAt,
          source: row.source ?? null,
          organizationId: row.organization_id ?? row.organizationId ?? null,
          tenantId: row.tenant_id ?? row.tenantId ?? null,
          createdAt,
        }
      }),
      total: typeof data.total === 'number' ? data.total : 0,
      // A capped count reports a floor: phrase the total as "at least N" and
      // never treat it as proof that pagination is exhausted.
      totalIsCapped: (data as { totalIsCapped?: boolean }).totalIsCapped === true,
      limit,
      offset,
    }
  },
}), { tags: ['read', 'customers', 'citations'] }) as unknown as CustomersAiToolDefinition

const getDealInput = z.object({
  dealId: z.string().uuid().describe('Deal id (UUID).'),
  includeRelated: z
    .boolean()
    .optional()
    .describe('When true, include notes, activities, linked people and companies (each capped at 100).'),
})

type GetDealInput = z.infer<typeof getDealInput>

function toIsoDeal(value: unknown): string | null {
  if (!value) return null
  const dt = value instanceof Date ? value : new Date(String(value))
  if (Number.isNaN(dt.getTime())) return null
  return dt.toISOString()
}

function readAssociation(row: Record<string, unknown> | null | undefined): { id: string; label: string | null } | null {
  if (!row || typeof row !== 'object' || typeof row.id !== 'string' || !row.id) return null
  const label = typeof row.label === 'string' ? row.label.trim() : ''
  return { id: row.id, label: label.length > 0 && label !== row.id ? label : null }
}

function isAssociation(row: { id: string; label: string | null } | null): row is { id: string; label: string | null } {
  return row !== null
}

async function registerDealDetailCitations(
  ctx: Parameters<CustomersAiToolDefinition['handler']>[1],
  input: {
    dealId: string
    label: string | null
    people: Array<Record<string, unknown>>
    companies: Array<Record<string, unknown>>
  },
): Promise<void> {
  const candidates: AiCitationCandidate[] = [toDealCitation({ dealId: input.dealId, label: input.label })]
  const groups = [
    { kind: 'person' as const, rows: input.people.map(readAssociation).filter(isAssociation) },
    { kind: 'company' as const, rows: input.companies.map(readAssociation).filter(isAssociation) },
  ]
  for (const group of groups) {
    if (group.rows.length === 0) continue
    const profileIds = await loadCustomerProfileIds(
      ctx,
      group.kind,
      group.rows.map((row) => row.id),
    )
    for (const row of group.rows) {
      const profileId = profileIds.get(row.id)
      if (profileId) candidates.push(toCustomerCitation(group.kind, { customerId: row.id, profileId, label: row.label }))
    }
  }
  registerCitations(ctx, candidates)
}

const getDealTool: CustomersAiToolDefinition = {
  name: 'customers.get_deal',
  displayName: 'Get deal',
  description:
    'Fetch a deal by id with fields and (optionally) notes, activities, linked people, and linked companies. Returns { found: false } when outside tenant/org scope.',
  inputSchema: getDealInput,
  requiredFeatures: ['customers.deals.view'],
  tags: ['read', 'customers', 'citations'],
  handler: async (rawInput, ctx) => {
    const { tenantId: _tenantId } = assertTenantScope(ctx)
    void _tenantId
    const input: GetDealInput = getDealInput.parse(rawInput)
    const includeRelated = !!input.includeRelated
    const runner = createAiApiOperationRunner(ctx as unknown as AiToolExecutionContext)

    const detailResponse = await runner.run<Record<string, unknown>>({
      method: 'GET',
      path: `/customers/deals/${input.dealId}`,
    })
    if (!detailResponse.success) {
      if (detailResponse.statusCode === 404 || detailResponse.statusCode === 403) {
        return { found: false as const, dealId: input.dealId }
      }
      throw new Error(detailResponse.error ?? `Failed to fetch deal ${input.dealId}`)
    }
    const detail = (detailResponse.data ?? {}) as Record<string, unknown>
    const dealRow = (detail.deal ?? null) as Record<string, unknown> | null
    if (!dealRow) {
      return { found: false as const, dealId: input.dealId }
    }
    const customFields = (detail.customFields ?? {}) as Record<string, unknown>
    const peopleRows = Array.isArray(detail.people) ? (detail.people as Array<Record<string, unknown>>) : []
    const companiesRows = Array.isArray(detail.companies)
      ? (detail.companies as Array<Record<string, unknown>>)
      : []

    let related: Record<string, unknown> | null = null
    if (includeRelated) {
      const [activitiesResponse, commentsResponse] = await Promise.all([
        runner.run<{ items?: Array<Record<string, unknown>>; total?: number }>({
          method: 'GET',
          path: '/customers/activities',
          query: { dealId: input.dealId, page: 1, pageSize: 100, sortField: 'occurredAt', sortDir: 'desc' },
        }),
        runner.run<{ items?: Array<Record<string, unknown>>; total?: number }>({
          method: 'GET',
          path: '/customers/comments',
          query: { dealId: input.dealId, page: 1, pageSize: 100 },
        }),
      ])
      const activities =
        activitiesResponse.success && Array.isArray(activitiesResponse.data?.items)
          ? (activitiesResponse.data!.items as Array<Record<string, unknown>>)
          : []
      const comments =
        commentsResponse.success && Array.isArray(commentsResponse.data?.items)
          ? (commentsResponse.data!.items as Array<Record<string, unknown>>)
          : []

      related = {
        activities: activities.map((activity) => ({
          id: activity.id,
          activityType: activity.activityType ?? activity.activity_type ?? null,
          subject: activity.subject ?? null,
          body: activity.body ?? null,
          occurredAt: toIsoDeal(activity.occurredAt ?? activity.occurred_at),
          createdAt: toIsoDeal(activity.createdAt ?? activity.created_at),
        })),
        notes: comments.map((comment) => ({
          id: comment.id,
          body: comment.body,
          authorUserId: comment.authorUserId ?? comment.author_user_id ?? null,
          createdAt: toIsoDeal(comment.createdAt ?? comment.created_at),
        })),
        people: peopleRows
          .map((person) => {
            if (!person || typeof person !== 'object') return null
            const id = typeof person.id === 'string' ? person.id : null
            if (!id) return null
            const subtitle = typeof person.subtitle === 'string' ? person.subtitle : null
            const label = typeof person.label === 'string' ? person.label : ''
            const entry: {
              id: string
              displayName: string
              primaryEmail: string | null
              primaryPhone: string | null
              participantRole: string | null
            } = {
              id,
              displayName: label,
              primaryEmail: subtitle && subtitle.includes('@') ? subtitle : null,
              primaryPhone: subtitle && !subtitle.includes('@') ? subtitle : null,
              participantRole: null as string | null,
            }
            return entry
          })
          .filter(
            (value): value is {
              id: string
              displayName: string
              primaryEmail: string | null
              primaryPhone: string | null
              participantRole: string | null
            } => value !== null,
          ),
        companies: companiesRows
          .map((company) => {
            if (!company || typeof company !== 'object') return null
            const id = typeof company.id === 'string' ? company.id : null
            if (!id) return null
            const label = typeof company.label === 'string' ? company.label : ''
            const entry: {
              id: string
              displayName: string
              primaryEmail: string | null
              primaryPhone: string | null
            } = {
              id,
              displayName: label,
              primaryEmail: null as string | null,
              primaryPhone: null as string | null,
            }
            return entry
          })
          .filter(
            (value): value is {
              id: string
              displayName: string
              primaryEmail: string | null
              primaryPhone: string | null
            } => value !== null,
          ),
      }
    }

    await registerDealDetailCitations(ctx, {
      dealId: typeof dealRow.id === 'string' ? dealRow.id : input.dealId,
      label: buildDealCitationLabel(dealRow),
      people: includeRelated ? peopleRows : [],
      companies: includeRelated ? companiesRows : [],
    })

    return {
      found: true as const,
      deal: {
        id: dealRow.id,
        title: typeof dealRow.title === 'string' ? dealRow.title : '',
        description: dealRow.description ?? null,
        status: dealRow.status ?? null,
        dealType: dealRow.dealType ?? null,
        pipelineId: dealRow.pipelineId ?? null,
        pipelineStageId: dealRow.pipelineStageId ?? null,
        valueAmount: dealRow.valueAmount ?? null,
        valueCurrency: dealRow.valueCurrency ?? null,
        probability: dealRow.probability ?? null,
        ownerUserId: dealRow.ownerUserId ?? null,
        expectedCloseAt: toIsoDeal(dealRow.expectedCloseAt),
        source: dealRow.source ?? null,
        organizationId: dealRow.organizationId ?? null,
        tenantId: dealRow.tenantId ?? null,
        createdAt: toIsoDeal(dealRow.createdAt),
        updatedAt: toIsoDeal(dealRow.updatedAt),
      },
      customFields,
      related,
    }
  },
}

/**
 * Mutation tool: move a deal to a different pipeline stage. Step 5.13 — first
 * mutation-capable flow on the pending-action contract.
 *
 * Accepts either `toPipelineStageId` (UUID — preferred, tenant-scoped stage
 * record) or `toStage` (free-form string that maps to `CustomerDeal.status`
 * for pipeline roots like `open`/`won`/`lost`). Exactly one must be provided.
 *
 * The handler delegates to the existing `customers.deals.update` command so
 * all side effects (audit log, `customers.deal.updated` event, query index
 * refresh, notifications) stay identical to a direct API write.
 */
// LLMs frequently emit `""` for "not provided" — coerce blanks (and surrounding
// whitespace) to `undefined` BEFORE the per-field validators run so the
// `.uuid()` check on `toPipelineStageId` does not blow up on an empty string
// the caller actually meant as "skip this field".
const blankToUndefined = (value: unknown): unknown => {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

const updateDealStageInput = z
  .object({
    dealId: z.string().uuid().describe('Deal id (UUID) to update.'),
    toPipelineStageId: z
      .preprocess(blankToUndefined, z.string().uuid().optional())
      .describe('Target pipeline stage id (UUID). Preferred — tenant-scoped stage record.'),
    toStage: z
      .preprocess(blankToUndefined, z.string().min(1).max(50).optional())
      .describe(
        'Target status slug (e.g. "open", "won", "lost"). Used when the deal does not belong to a managed pipeline.',
      ),
  })
  .refine(
    (value) => Boolean(value.toPipelineStageId) !== Boolean(value.toStage),
    {
      message: 'Provide exactly one of toPipelineStageId or toStage.',
      path: ['toPipelineStageId'],
    },
  )

type UpdateDealStageInput = z.infer<typeof updateDealStageInput>

function recordVersionFromUpdatedAt(updatedAt: Date | null | undefined): string | null {
  if (!updatedAt) return null
  const value = updatedAt instanceof Date ? updatedAt : new Date(updatedAt)
  if (Number.isNaN(value.getTime())) return null
  return value.toISOString()
}

function titleStatus(value: string | null | undefined): string | undefined {
  if (!value) return undefined
  return value
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

async function loadPipelineStage(
  em: EntityManager,
  tenantId: string,
  stageId: string,
  organizationId: string,
): Promise<CustomerPipelineStage | null> {
  return findOneWithDecryption<CustomerPipelineStage>(
    em,
    CustomerPipelineStage,
    {
      id: stageId,
      tenantId,
      organizationId,
    },
    undefined,
    { tenantId, organizationId },
  )
}

const updateDealStageTool: CustomersAiToolDefinition = {
  name: 'customers.update_deal_stage',
  displayName: 'Update deal stage',
  description:
    'Move a deal to a different pipeline stage (by stage id) or change its top-level status (e.g. "open", "won", "lost"). Mutation tool — flows through the AI pending-action approval gate.',
  inputSchema: updateDealStageInput as z.ZodType<unknown>,
  requiredFeatures: ['customers.deals.manage'],
  tags: ['write', 'customers'],
  isMutation: true,
  loadBeforeRecord: async (rawInput, ctx): Promise<CustomersToolLoadBeforeSingleRecord | null> => {
    const scope = await resolveAiToolScope(ctx)
    const { tenantId } = scope
    const input: UpdateDealStageInput = updateDealStageInput.parse(rawInput)
    const em = resolveEm(ctx)
    const access = resolveAiToolRecordReadGuard(ctx)
    const deal = await loadDealForScope(em, scope, input.dealId, access)
    if (!deal) return null
    const resolvedVocabulary = await resolveDealStatusVocabulary(ctx.container, tenantId)
    const { vocabulary } = resolvedVocabulary
    const vocabularyVersion = resolvedVocabulary.source === 'default'
      ? null
      : createHash('sha256').update(JSON.stringify(vocabulary)).digest('hex')
    const visible = await projectDealStageSnapshot(access, deal)
    let afterStatus = visible.status
    let afterPipelineStageId = visible.pipelineStageId
    let afterPipelineStageLabel = visible.pipelineStage
    let stageClosureOutcome: DealClosureOutcome | null = null
    if (input.toPipelineStageId) {
      const organizationId = deal.organizationId
      const stage = organizationId
        ? await loadPipelineStage(em, tenantId, input.toPipelineStageId, organizationId)
        : null
      afterPipelineStageId = input.toPipelineStageId
      afterPipelineStageLabel = stage?.label ?? input.toPipelineStageId
      // The update command closes a deal that a stage-only write moves into a won/lost
      // stage (#12269) — preview that same projection.
      if (input.toPipelineStageId !== (deal.pipelineStageId ?? null)) {
        stageClosureOutcome = closureOutcomeFromPipelineStageLabel(stage?.label, vocabulary)
        if (stageClosureOutcome) afterStatus = canonicalDealStatus(stageClosureOutcome, vocabulary)
      }
    } else if (input.toStage) {
      afterStatus = canonicalDealStatus(input.toStage, vocabulary)
      // The update command derives a closure outcome from terminal status spellings and
      // relocates the deal to the pipeline's terminal stage (#5107) — preview that same
      // projection so the approval card states the full blast radius.
      const organizationId = deal.organizationId
      const outcome = dealClosureOutcomeFromStatus(input.toStage, vocabulary)
      if (outcome && organizationId) {
        const terminalStage = await loadClosurePipelineStageSnapshot(em, {
          pipelineId: deal.pipelineId ?? null,
          closureOutcome: outcome,
          vocabulary,
          tenantId,
          organizationId,
        })
        if (terminalStage) {
          afterPipelineStageId = terminalStage.id
          afterPipelineStageLabel = terminalStage.label
        }
      }
    }
    const beforeStatus = visible.status
    const beforePipelineStageId = visible.pipelineStageId
    const beforePipelineStageLabel = visible.pipelineStage ?? beforePipelineStageId
    const beforeClosureOutcome = visible.closureOutcome
    const beforeLossReasonId = visible.lossReasonId
    const beforeLossNotes = visible.lossNotes
    // Mirror the update command exactly (#5107): a status-only write derives the closure
    // outcome for terminal spellings, clears outcome plus loss columns for non-closed
    // non-terminal ones (reopen), and leaves `closed` and stage-only writes untouched.
    // `toStage` is free-form model text, so canonicalize before the `closed` check — the
    // command does the same, and the two must stay in lockstep or the approval card would
    // preview a different write than the one that lands.
    const requestedOutcome = dealClosureOutcomeFromStatus(input.toStage, vocabulary)
    const clearsClosure =
      input.toPipelineStageId === undefined &&
      input.toStage !== undefined &&
      !requestedOutcome &&
      !isClosedDealStatus(canonicalDealStatus(input.toStage, vocabulary), vocabulary)
    const afterClosureOutcome = clearsClosure
      ? null
      : stageClosureOutcome ?? requestedOutcome ?? beforeClosureOutcome
    const closureOutcomeCleared = beforeClosureOutcome !== null && afterClosureOutcome === null
    const afterLossReasonId = closureOutcomeCleared ? null : beforeLossReasonId
    const afterLossNotes = closureOutcomeCleared ? null : beforeLossNotes
    return {
      recordId: deal.id,
      entityType: 'customers.deal',
      recordVersion: vocabularyVersion
        ? `${recordVersionFromUpdatedAt(deal.updatedAt) ?? 'unversioned'}:${vocabularyVersion}`
        : recordVersionFromUpdatedAt(deal.updatedAt),
      before: {
        status: beforeStatus,
        pipelineStageId: beforePipelineStageId,
        closureOutcome: beforeClosureOutcome,
        lossReasonId: beforeLossReasonId,
        lossNotes: beforeLossNotes,
      },
      after: {
        status: afterStatus,
        pipelineStageId: afterPipelineStageId,
        closureOutcome: afterClosureOutcome,
        lossReasonId: afterLossReasonId,
        lossNotes: afterLossNotes,
      },
      display: {
        fieldLabels: {
          status: 'Status',
          pipelineStageId: 'Pipeline stage',
          closureOutcome: 'Closure outcome',
          lossReasonId: 'Loss reason',
          lossNotes: 'Loss notes',
        },
        before: {
          ...(beforeStatus ? { status: titleStatus(beforeStatus) } : {}),
          ...(beforePipelineStageLabel ? { pipelineStageId: beforePipelineStageLabel } : {}),
          ...(beforeClosureOutcome ? { closureOutcome: titleStatus(beforeClosureOutcome) } : {}),
          ...(beforeLossReasonId ? { lossReasonId: beforeLossReasonId } : {}),
          ...(beforeLossNotes ? { lossNotes: beforeLossNotes } : {}),
        },
        after: {
          ...(afterStatus ? { status: titleStatus(afterStatus) } : {}),
          ...(afterPipelineStageLabel ? { pipelineStageId: afterPipelineStageLabel } : {}),
          ...(afterClosureOutcome
            ? { closureOutcome: titleStatus(afterClosureOutcome) }
            : closureOutcomeCleared
              ? { closureOutcome: '—' }
              : {}),
          ...(afterLossReasonId ? { lossReasonId: afterLossReasonId } : {}),
          ...(afterLossNotes ? { lossNotes: afterLossNotes } : {}),
        },
      },
    }
  },
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const { tenantId } = scope
    const input: UpdateDealStageInput = updateDealStageInput.parse(rawInput)
    const em = resolveEm(ctx)
    const access = resolveAiToolRecordReadGuard(ctx)
    const deal = await loadDealForScope(em, scope, input.dealId, access)
    if (!deal) {
      throw new Error(`Deal "${input.dealId}" is not accessible to the caller.`)
    }
    const organizationId = deal.organizationId
    if (!organizationId) {
      throw new Error(`Deal "${input.dealId}" has no organization scope.`)
    }

    const visibleBefore = await projectDealStageSnapshot(access, deal)
    const before = {
      status: visibleBefore.status,
      pipelineStage: visibleBefore.pipelineStage,
      pipelineStageId: visibleBefore.pipelineStageId,
    }

    const body: Record<string, unknown> = {
      id: deal.id,
      tenantId,
      organizationId,
    }
    if (input.toPipelineStageId) {
      const stage = await loadPipelineStage(em, tenantId, input.toPipelineStageId, organizationId)
      if (!stage) {
        throw new Error('Pipeline stage not found.')
      }
      body.pipelineStageId = input.toPipelineStageId
    } else if (input.toStage) {
      const { vocabulary } = await resolveDealStatusVocabulary(ctx.container, tenantId)
      body.status = canonicalDealStatus(input.toStage, vocabulary)
    }

    const runner = createAiApiOperationRunner(ctx as unknown as AiToolExecutionContext)
    const response = await runner.run({
      method: 'PUT',
      path: '/customers/deals',
      body,
    })
    if (!response.success) {
      throw new Error(response.error ?? `Failed to update deal "${deal.id}"`)
    }

    const after = await loadDealForScope(em, scope, deal.id, access)
    const visibleAfter = after ? await projectDealStageSnapshot(access, after) : null
    return {
      recordId: deal.id,
      commandName: 'customers.deals.update',
      before,
      after: visibleAfter
        ? {
            status: visibleAfter.status,
            pipelineStage: visibleAfter.pipelineStage,
            pipelineStageId: visibleAfter.pipelineStageId,
          }
        : null,
    }
  },
}

export const dealsAiTools: CustomersAiToolDefinition[] = [listDealsTool, getDealTool, updateDealStageTool]

export default dealsAiTools
