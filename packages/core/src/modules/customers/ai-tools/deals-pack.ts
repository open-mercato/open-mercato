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
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { E } from '#generated/entities.ids.generated'
import { defineApiBackedAiTool } from '@open-mercato/shared/lib/ai/api-backed-tool'
import {
  createAiApiOperationRunner,
  expectedRecordVersionFor,
  type AiApiOperationRequest,
  type AiToolExecutionContext,
} from '@open-mercato/shared/lib/ai/api-operation-runner'
import { resolveAiToolScope } from '@open-mercato/core/modules/directory/utils/aiToolScope'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerPipelineStage, type CustomerDeal } from '../data/entities'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { dealReopenFeatures } from '../lib/dealReopen'
import { resolveDealLossReason } from './deal-loss-reasons'
import activitiesTasksAiTools from './activities-tasks-pack'
import { loadDealForScope, projectDealStageSnapshot, resolveEm } from './_shared'
import { resolveAiToolRecordReadGuard } from '@open-mercato/shared/lib/access/aiTool'
import {
  loadClosurePipelineStageSnapshot,
  normalizePipelineStageLabel,
  TERMINAL_PIPELINE_STAGE_LABELS,
} from '../lib/closureStage'
import { canonicalDealStatus, getDealStatusAliases } from '../lib/dealStatus'
import { resolveDealClosure } from '../lib/dealClosure'
import { resolveDealStatusVocabulary } from '../lib/dealStatusVocabulary'
import { dealStageApprovalDigest } from '../lib/dealStageApproval'
import { resolveStageDefaultProbability } from '../lib/stageDefaultProbability'
import { dealFilters, dealListQuery, readDealRow, type DealListPage } from './deal-read'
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
  type CustomersToolContext,
  type CustomersToolLoadBeforeSingleRecord,
} from './types'

const listDealsInput = z
  .object({
    ...dealFilters,
    dealIds: z.array(z.string().uuid()).min(1).max(200).optional().describe('Limit results to the provided deal IDs.'),
    limit: z.number().int().min(1).max(100).optional().describe('Maximum rows to return (default 50, max 100).'),
    offset: z.number().int().min(0).optional().describe('Number of rows to skip (default 0).'),
  })
  .passthrough()

type ListDealsInput = z.infer<typeof listDealsInput>

type ListDealsOutput = {
  items: Array<Record<string, unknown>>
  total: number
  limit: number
  offset: number
}

const listDealsTool = Object.assign(defineApiBackedAiTool<ListDealsInput, DealListPage, ListDealsOutput>({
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

    const query = {
      ...dealListQuery(input),
      ...(input.dealIds ? { ids: input.dealIds.join(',') } : {}),
      page,
      pageSize: limit,
    }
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
    const data = response.data
    const rawItems = Array.isArray(data?.items) ? data.items.map(readDealRow) : []
    registerCitations(
      ctx,
      rawItems
        .filter((row): row is ReturnType<typeof readDealRow> & { id: string } => typeof row.id === 'string' && row.id.length > 0)
        .map((row) => toDealCitation({ dealId: row.id, label: buildDealCitationLabel(row) })),
    )
    return {
      items: rawItems,
      total: typeof data?.total === 'number' ? data.total : 0,
      // A capped count reports a floor: phrase the total as "at least N" and
      // never treat it as proof that pagination is exhausted.
      totalIsCapped: data?.totalIsCapped === true,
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
    const runner = createAiApiOperationRunner({ ...ctx, tool: ctx.tool ?? getDealTool } as AiToolExecutionContext)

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
      // These routes have their own activity permission. Keep the primary
      // deal readable when the caller can only see the deal and its links.
      const readRelated = (name: string, request: AiApiOperationRequest) => {
        const tool = activitiesTasksAiTools.find((candidate) => candidate.name === name)
        if (!tool?.requiredFeatures?.length || !authorizeFeatures(tool.requiredFeatures, {
          grantedFeatures: ctx.userFeatures, unrestricted: ctx.isSuperAdmin,
        })) return null
        return createAiApiOperationRunner({ ...ctx, tool }).run<{ items?: Array<Record<string, unknown>>; total?: number }>(request)
      }
      const [activitiesResponse, commentsResponse] = await Promise.all([
        readRelated('customers.list_activities', {
          method: 'GET',
          path: '/customers/activities',
          query: { dealId: input.dealId, page: 1, pageSize: 100, sortField: 'occurredAt', sortDir: 'desc' },
        }),
        readRelated('customers.list_deal_comments', {
          method: 'GET',
          path: '/customers/comments',
          query: { dealId: input.dealId, page: 1, pageSize: 100 },
        }),
      ])
      const activities =
        activitiesResponse?.success && Array.isArray(activitiesResponse.data?.items)
          ? (activitiesResponse.data!.items as Array<Record<string, unknown>>)
          : []
      const comments =
        commentsResponse?.success && Array.isArray(commentsResponse.data?.items)
          ? (commentsResponse.data!.items as Array<Record<string, unknown>>)
          : []

      related = {
        activitiesAvailable: activitiesResponse?.success === true,
        notesAvailable: commentsResponse?.success === true,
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
        pipelineStage: dealRow.pipelineStage ?? null,
        valueMode: dealRow.valueMode ?? null,
        calculatedValue: dealRow.calculatedValue ?? null,
        closedAt: toIsoDeal(dealRow.closedAt),
        closureOutcome: dealRow.closureOutcome ?? null,
        lossReasonId: dealRow.lossReasonId ?? null,
        lossNotes: dealRow.lossNotes ?? null,
        ...('lastContactedAt' in dealRow ? { lastContactedAt: toIsoDeal(dealRow.lastContactedAt) } : {}),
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
      linkedPersonIds: detail.linkedPersonIds ?? [],
      linkedCompanyIds: detail.linkedCompanyIds ?? [],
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
  .strictObject({
    dealId: z.string().uuid().describe('Deal id (UUID) to update.'),
    dealType: dealFilters.dealType.describe('Legacy read-only context. To edit the deal type use customers.update_deal.'),
    closureOutcome: z.enum(['won', 'lost']).optional().describe('Explicitly close as won or lost when supplying a terminal pipeline stage ID.'),
    lossReasonId: z.string().uuid().optional().describe('Use customers.list_deal_loss_reasons for the configured ID. Only for a lost outcome.'),
    lossNotes: z.string().trim().min(1).max(4000).optional().describe('Operator-provided explanation for a loss.'),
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

async function stageChange(
  ctx: CustomersToolContext,
  input: UpdateDealStageInput,
  deal: CustomerDeal,
  access: ReturnType<typeof resolveAiToolRecordReadGuard>,
) {
  const { vocabulary } = await resolveDealStatusVocabulary(ctx.container, deal.tenantId)
  const rawStatus = input.toStage ?? input.closureOutcome
  const status = rawStatus ? canonicalDealStatus(rawStatus, vocabulary) : undefined
  const closure = status ? resolveDealClosure(deal, { status, closureOutcome: input.closureOutcome }, vocabulary) : null
  if (status && !closure) throw new Error('The requested deal status conflicts with the closure outcome.')
  if (closure?.reopens && !authorizeFeatures(dealReopenFeatures, {
    grantedFeatures: ctx.userFeatures, unrestricted: ctx.isSuperAdmin,
  })) throw new Error('Reopening this deal requires sales.reopen. Use customers.reopen_deal.')
  if ((input.lossReasonId || input.lossNotes) && closure?.closureOutcome !== 'lost') {
    throw new Error('Loss reason and notes require a lost outcome.')
  }
  const stage = input.toPipelineStageId
    ? await loadPipelineStage(resolveEm(ctx), deal.tenantId, input.toPipelineStageId, deal.organizationId)
    : null
  if (input.toPipelineStageId && (!stage || (deal.pipelineId && stage.pipelineId !== deal.pipelineId))) {
    throw new CrudHttpError(404, 'Pipeline stage not found in the deal pipeline.')
  }
  if (stage) {
    const label = normalizePipelineStageLabel(stage.label)
    const aliases = getDealStatusAliases(vocabulary)
    const outcomes = (['won', 'lost'] as const).filter((candidate) =>
      TERMINAL_PIPELINE_STAGE_LABELS[candidate].has(label)
      || aliases[candidate].some((alias) => normalizePipelineStageLabel(alias) === label),
    )
    if (outcomes.length > 1 || outcomes[0] !== input.closureOutcome) {
      throw new CrudHttpError(422, 'Specify closureOutcome only for a matching terminal stage.')
    }
  }
  // The update command resolves a terminal stage when the current stage ID is echoed or omitted.
  const terminalStage = closure?.closureOutcome && (!stage || stage.id === deal.pipelineStageId)
    ? await loadClosurePipelineStageSnapshot(resolveEm(ctx), {
      pipelineId: deal.pipelineId ?? null,
      closureOutcome: closure.closureOutcome,
      vocabulary,
      tenantId: deal.tenantId,
      organizationId: deal.organizationId,
    })
    : null
  if (stage && terminalStage && stage.id !== terminalStage.id) {
    throw new CrudHttpError(422, 'The requested closureOutcome would move the deal to a different terminal stage.')
  }
  const target = stage ?? terminalStage
  const defaultProbability = target && target.id !== deal.pipelineStageId
    ? await resolveStageDefaultProbability(resolveEm(ctx), {
      stageId: target.id, tenantId: deal.tenantId, organizationId: deal.organizationId,
    })
    : null
  const digest = dealStageApprovalDigest(vocabulary, target, defaultProbability)
  const updatedAt = recordVersionFromUpdatedAt(deal.updatedAt)
  const recordVersion = `${updatedAt ?? 'unversioned'}:${digest}`
  const approvedVersion = expectedRecordVersionFor(ctx, deal.id)
  if ((ctx.approvedPendingActionId && (!approvedVersion || !updatedAt)) || (approvedVersion && approvedVersion !== recordVersion)) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(412, {
      code: 'stale_version',
      error: translate('ai_assistant.pendingActions.errors.stale_version', 'The record changed after this action was proposed. Ask for a fresh proposal.'),
    })
  }
  const probabilityChanged = defaultProbability !== null && defaultProbability !== deal.probability
  if (probabilityChanged) {
    const [before, after] = await access.projectRows(E.customers.customer_deal, [
      { id: deal.id, probability: deal.probability ?? null },
      { id: deal.id, probability: defaultProbability },
    ])
    if (before?.probability !== (deal.probability ?? null) || after?.probability !== defaultProbability) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(403, translate('customers.errors.access_denied', 'Access denied'))
    }
  }
  const reason = input.lossReasonId ? await resolveDealLossReason(ctx, deal.organizationId, input.lossReasonId) : null
  return { status, closure, reason, stage: target, probabilityChanged, defaultProbability, recordVersion, updatedAt, digest }
}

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
    'Move by toPipelineStageId from customers.list_pipeline_stages or set a top-level toStage status. For a terminal stage ID include closureOutcome. For lost capture lossReasonId and lossNotes. Reopen through customers.reopen_deal.',
  inputSchema: updateDealStageInput as z.ZodType<unknown>,
  requiredFeatures: ['customers.deals.manage'],
  tags: ['write', 'customers'],
  isMutation: true,
  loadBeforeRecord: async (rawInput, ctx): Promise<CustomersToolLoadBeforeSingleRecord | null> => {
    const scope = await resolveAiToolScope({ ...ctx, tool: updateDealStageTool })
    const input: UpdateDealStageInput = updateDealStageInput.parse(rawInput)
    const em = resolveEm(ctx)
    const access = resolveAiToolRecordReadGuard(ctx, updateDealStageTool.requiredFeatures)
    const deal = await loadDealForScope(em, scope, input.dealId, access)
    if (!deal) return null
    const { status, closure, reason, stage, probabilityChanged, defaultProbability, recordVersion } =
      await stageChange(ctx, input, deal, access)
    const probabilityLabel = probabilityChanged
      ? (await resolveTranslations()).translate('customers.deals.detail.fields.probability', 'Probability')
      : null
    const visible = await projectDealStageSnapshot(access, deal)
    const afterStatus = status ?? visible.status
    const afterPipelineStageId = stage?.id ?? visible.pipelineStageId
    const afterPipelineStageLabel = stage?.label ?? visible.pipelineStage
    const beforeStatus = visible.status
    const beforePipelineStageId = visible.pipelineStageId
    const beforePipelineStageLabel = visible.pipelineStage ?? beforePipelineStageId
    const beforeClosureOutcome = visible.closureOutcome
    const beforeLossReasonId = visible.lossReasonId
    const beforeLossNotes = visible.lossNotes
    const afterClosureOutcome = closure ? closure.closureOutcome : beforeClosureOutcome
    const closureOutcomeCleared = beforeClosureOutcome !== null && afterClosureOutcome === null
    const afterLossReasonId = closure?.clearLoss ? null : input.lossReasonId ?? beforeLossReasonId
    const afterLossNotes = closure?.clearLoss ? null : input.lossNotes ?? beforeLossNotes
    return {
      recordId: deal.id,
      entityType: 'customers.deal',
      recordVersion,
      before: {
        status: beforeStatus,
        pipelineStageId: beforePipelineStageId,
        ...(probabilityChanged ? { probability: deal.probability ?? null } : {}),
        closureOutcome: beforeClosureOutcome,
        lossReasonId: beforeLossReasonId,
        lossNotes: beforeLossNotes,
      },
      after: {
        status: afterStatus,
        pipelineStageId: afterPipelineStageId,
        ...(probabilityChanged ? { probability: defaultProbability } : {}),
        closureOutcome: afterClosureOutcome,
        lossReasonId: afterLossReasonId,
        lossNotes: afterLossNotes,
      },
      display: {
        fieldLabels: {
          status: 'Status',
          pipelineStageId: 'Pipeline stage',
          ...(probabilityLabel ? { probability: probabilityLabel } : {}),
          closureOutcome: 'Closure outcome',
          lossReasonId: 'Loss reason',
          lossNotes: 'Loss notes',
        },
        before: {
          ...(beforeStatus ? { status: titleStatus(beforeStatus) } : {}),
          ...(beforePipelineStageLabel ? { pipelineStageId: beforePipelineStageLabel } : {}),
          ...(probabilityChanged ? { probability: deal.probability == null ? '—' : `${deal.probability}%` } : {}),
          ...(beforeClosureOutcome ? { closureOutcome: titleStatus(beforeClosureOutcome) } : {}),
          ...(beforeLossReasonId ? { lossReasonId: beforeLossReasonId } : {}),
          ...(beforeLossNotes ? { lossNotes: beforeLossNotes } : {}),
        },
        after: {
          ...(afterStatus ? { status: titleStatus(afterStatus) } : {}),
          ...(afterPipelineStageLabel ? { pipelineStageId: afterPipelineStageLabel } : {}),
          ...(probabilityChanged ? { probability: `${defaultProbability}%` } : {}),
          ...(afterClosureOutcome
            ? { closureOutcome: titleStatus(afterClosureOutcome) }
            : closureOutcomeCleared
              ? { closureOutcome: '—' }
              : {}),
          ...(afterLossReasonId ? { lossReasonId: reason?.label ?? afterLossReasonId } : {}),
          ...(afterLossNotes ? { lossNotes: afterLossNotes } : {}),
        },
      },
    }
  },
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope({ ...ctx, tool: updateDealStageTool })
    const { tenantId } = scope
    const input: UpdateDealStageInput = updateDealStageInput.parse(rawInput)
    const em = resolveEm(ctx)
    const access = resolveAiToolRecordReadGuard(ctx, updateDealStageTool.requiredFeatures)
    const deal = await loadDealForScope(em, scope, input.dealId, access)
    if (!deal) {
      throw new Error(`Deal "${input.dealId}" is not accessible to the caller.`)
    }
    const organizationId = deal.organizationId
    if (!organizationId) {
      throw new Error(`Deal "${input.dealId}" has no organization scope.`)
    }

    const { status, digest, updatedAt } = await stageChange(ctx, input, deal, access)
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
    if (input.toPipelineStageId) body.pipelineStageId = input.toPipelineStageId
    if (status) body.status = status
    if (input.closureOutcome) body.closureOutcome = input.closureOutcome
    if (input.lossReasonId) body.lossReasonId = input.lossReasonId
    if (input.lossNotes) body.lossNotes = input.lossNotes

    const runner = createAiApiOperationRunner({ ...ctx, tool: ctx.tool ?? updateDealStageTool })
    const response = await runner.run({
      method: 'PUT',
      path: '/customers/deals',
      expectedUpdatedAt: updatedAt,
      ...(ctx.approvedPendingActionId ? { query: { expectedDealStageVersion: digest } } : {}),
      body,
    })
    if (!response.success) {
      throw new Error(response.error ?? `Failed to update deal "${deal.id}"`)
    }

    // The in-process route writes through a separate request container. The
    // preview manager can still have the original deal in its identity map.
    const after = await loadDealForScope(em.fork?.() ?? em, scope, deal.id, access)
    const visibleAfter = after ? await projectDealStageSnapshot(access, after) : null
    return {
      recordId: deal.id,
      commandName: 'customers.deals.update',
      before,
      after: visibleAfter,
    }
  },
}

export const dealsAiTools: CustomersAiToolDefinition[] = [listDealsTool, getDealTool, updateDealStageTool]

export default dealsAiTools
