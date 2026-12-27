import { composeCustomerDetailResponse } from '../../../lib/interactionRecencyHttp'
import { lastContactedAtSchema, lastContactedDetailUnavailableError } from '../../openapi'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  CustomerDeal,
  CustomerDealPersonLink,
  CustomerDealCompanyLink,
  CustomerDealStageTransition,
  CustomerDictionaryEntry,
  CustomerEntity,
  CustomerPipeline,
  CustomerPipelineStage,
} from '../../../data/entities'
import { dealValueModeSchema } from '../../../data/validators'
import { dealValueEnvelope } from '../../../commands/dealValue'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import { loadCustomFieldValues } from '@open-mercato/shared/lib/crud/custom-fields'
import { normalizeCustomFieldResponse } from '@open-mercato/shared/lib/custom-fields/normalize'
import { E } from '#generated/entities.ids.generated'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { findWithDecryption, findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { resolveDetailTenantScope } from '@open-mercato/shared/lib/crud/detailTenantScope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { denyCustomerDetailReadAsNotFound } from '../../../lib/detailReadAccess'
import { canReadDealAmount } from '../../../lib/dealLineAccess'
import { dealReopenFeatures, isDealClosedForReopen } from '../../../lib/dealReopen'
import { resolveDealStatusVocabulary } from '../../../lib/dealStatusVocabulary'
import { resolveEffectivePipelineStage } from '../../../lib/effectiveDealPipelineStage'
import { normalizeCreatorDisplayName } from '../../../lib/creatorName'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { runWithCacheTenant } from '@open-mercato/cache'
import {
  buildCollectionTags,
  debugCrudCache,
  expandResourceAliases,
  isCrudCacheEnabled,
  resolveCrudCache,
} from '@open-mercato/shared/lib/crud/cache'
import type { OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isMissingDealStageTransitionTable, warnMissingDealStageTransitionTable } from '../../../lib/dealStageTransitionTable'
import { recordReadScope } from '@open-mercato/shared/lib/auth/readScope'
import { listActionLogsWithReadScope } from '@open-mercato/core/modules/audit_logs/lib/readScopeBridge'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.deals.view'] },
}

const paramsSchema = z.object({
  id: z.string().uuid(),
})

function notFound(message: string) {
  return NextResponse.json({ error: message }, { status: 404 })
}

type DealAssociation = {
  id: string
  label: string
  subtitle: string | null
  kind: 'person' | 'company'
  isPrimary?: boolean
}

function collectLinkedIds(refs: Array<CustomerEntity | string | null | undefined>): string[] {
  const ids = refs
    .map((ref) => typeof ref === 'string' ? ref : ref?.id)
    .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
  return Array.from(new Set(ids))
}

function normalizePersonAssociation(entity: CustomerEntity): { label: string; subtitle: string | null } {
  const displayName = typeof entity.displayName === 'string' ? entity.displayName.trim() : ''
  const email =
    typeof entity.primaryEmail === 'string' && entity.primaryEmail.trim().length
      ? entity.primaryEmail.trim()
      : null
  const phone =
    typeof entity.primaryPhone === 'string' && entity.primaryPhone.trim().length
      ? entity.primaryPhone.trim()
      : null
  const jobTitle =
    entity.personProfile &&
    typeof (entity.personProfile as { jobTitle?: string | null })?.jobTitle === 'string' &&
    (entity.personProfile as { jobTitle?: string | null }).jobTitle?.trim().length
      ? ((entity.personProfile as { jobTitle?: string | null }).jobTitle as string).trim()
      : null
  const subtitle = jobTitle ?? email ?? phone ?? null
  const label = displayName.length ? displayName : email ?? phone ?? entity.id
  return { label, subtitle }
}

function normalizeCompanyAssociation(entity: CustomerEntity): { label: string; subtitle: string | null } {
  const displayName = typeof entity.displayName === 'string' ? entity.displayName.trim() : ''
  const domain =
    entity.companyProfile &&
    typeof (entity.companyProfile as { domain?: string | null })?.domain === 'string' &&
    (entity.companyProfile as { domain?: string | null }).domain?.trim().length
      ? ((entity.companyProfile as { domain?: string | null }).domain as string).trim()
      : null
  const website =
    entity.companyProfile &&
    typeof (entity.companyProfile as { websiteUrl?: string | null })?.websiteUrl === 'string' &&
    (entity.companyProfile as { websiteUrl?: string | null }).websiteUrl?.trim().length
      ? ((entity.companyProfile as { websiteUrl?: string | null }).websiteUrl as string).trim()
      : null
  const subtitle = domain ?? website ?? null
  const label = displayName.length ? displayName : domain ?? website ?? entity.id
  return { label, subtitle }
}

function readIncludeFlags(request: Request): Set<string> {
  const flags = new Set<string>()
  const url = new URL(request.url)
  for (const rawValue of url.searchParams.getAll('include')) {
    rawValue
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean)
      .forEach((value) => flags.add(value))
  }
  return flags
}

function readViewMode(request: Request): 'full' | 'lite' {
  const raw = new URL(request.url).searchParams.get('view')
  return raw === 'lite' || raw === 'detail-lite' ? 'lite' : 'full'
}

type StageTransitionPayload = {
  stageId: string
  stageLabel: string
  stageOrder: number
  transitionedAt: string
}

type DealSnapshotStageInfo = {
  pipelineId: string | null
  stageId: string | null
  stageLabel: string | null
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function readRecordString(record: Record<string, unknown> | null, ...keys: string[]): string | null {
  if (!record) return null
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim()
    }
  }
  return null
}

function readSnapshotDealRecord(snapshot: unknown): Record<string, unknown> | null {
  const root = asObject(snapshot)
  if (!root) return null
  return asObject(root.deal) ?? root
}

function readSnapshotStageInfo(snapshot: unknown): DealSnapshotStageInfo {
  const dealRecord = readSnapshotDealRecord(snapshot)
  return {
    pipelineId: readRecordString(dealRecord, 'pipelineId', 'pipeline_id'),
    stageId: readRecordString(dealRecord, 'pipelineStageId', 'pipeline_stage_id'),
    stageLabel: readRecordString(dealRecord, 'pipelineStage', 'pipeline_stage'),
  }
}

async function loadAuditStageTransitionsFallback({
  container,
  deal,
  pipelineStages,
}: {
  container: Awaited<ReturnType<typeof createRequestContainer>>
  deal: CustomerDeal
  pipelineStages: CustomerPipelineStage[]
}): Promise<StageTransitionPayload[]> {
  if (!deal.tenantId || !deal.organizationId || !pipelineStages.length) return []

  let actionLogs: ActionLogService | null = null
  try {
    actionLogs = container.resolve('actionLogService') as ActionLogService
  } catch {
    return []
  }
  if (!actionLogs || typeof actionLogs.list !== 'function') return []
  const stageOrderById = new Map(pipelineStages.map((stage) => [stage.id, stage.order]))
  const stageLabelById = new Map(pipelineStages.map((stage) => [stage.id, stage.label]))
  const transitionsByStageId = new Map<string, StageTransitionPayload>()
  const logsResult = await listActionLogsWithReadScope(actionLogs, recordReadScope({ tenantId: deal.tenantId, organizationId: deal.organizationId }), {
    resourceKind: 'customers.deal',
    resourceId: deal.id,
    limit: 200,
    offset: 0,
    sortField: 'createdAt',
    sortDir: 'asc',
  }).catch(() => null)
  const logs = logsResult?.items ?? []

  let previousStageId: string | null = null
  for (const log of logs) {
    if (log.executionState === 'failed' || log.executionState === 'undone') continue

    const before = readSnapshotStageInfo(log.snapshotBefore)
    const after = readSnapshotStageInfo(log.snapshotAfter)
    const nextStageId = after.stageId
    if (!nextStageId) continue

    const stageOrder = stageOrderById.get(nextStageId)
    if (typeof stageOrder !== 'number') {
      previousStageId = nextStageId
      continue
    }

    const effectivePreviousStageId: string | null = before.stageId ?? previousStageId
    if (effectivePreviousStageId === nextStageId && transitionsByStageId.has(nextStageId)) {
      previousStageId = nextStageId
      continue
    }

    transitionsByStageId.set(nextStageId, {
      stageId: nextStageId,
      stageLabel: after.stageLabel ?? stageLabelById.get(nextStageId) ?? nextStageId,
      stageOrder,
      transitionedAt: log.createdAt.toISOString(),
    })
    previousStageId = nextStageId
  }

  return Array.from(transitionsByStageId.values()).sort((left, right) => left.stageOrder - right.stageOrder)
}

function mergeStageTransitions({
  persisted,
  recovered,
  currentStage,
  fallbackTimestamp,
}: {
  persisted: StageTransitionPayload[]
  recovered: StageTransitionPayload[]
  currentStage: { id: string; label: string; order: number } | null
  fallbackTimestamp: string
}): StageTransitionPayload[] {
  const merged = new Map<string, StageTransitionPayload>()
  for (const transition of persisted) {
    merged.set(transition.stageId, transition)
  }
  for (const transition of recovered) {
    if (!merged.has(transition.stageId)) {
      merged.set(transition.stageId, transition)
    }
  }
  if (currentStage && !merged.has(currentStage.id)) {
    merged.set(currentStage.id, {
      stageId: currentStage.id,
      stageLabel: currentStage.label,
      stageOrder: currentStage.order,
      transitionedAt: fallbackTimestamp,
    })
  }
  return Array.from(merged.values()).sort((left, right) => left.stageOrder - right.stageOrder)
}

async function loadPipelineStageAppearanceMap(
  em: EntityManager,
  stages: CustomerPipelineStage[],
  organizationId: string,
  tenantId: string,
): Promise<Map<string, CustomerDictionaryEntry>> {
  const normalizedValues = stages
    .map((stage) => stage.label.trim().toLowerCase())
    .filter((value) => value.length > 0)
  if (!normalizedValues.length) return new Map<string, CustomerDictionaryEntry>()
  const entries = await findWithDecryption(
    em,
    CustomerDictionaryEntry,
    {
      organizationId,
      tenantId,
      kind: 'pipeline_stage',
      normalizedValue: { $in: normalizedValues },
    },
    undefined,
    { tenantId, organizationId },
  )
  const map = new Map<string, CustomerDictionaryEntry>()
  entries.forEach((entry) => map.set(entry.normalizedValue, entry))
  return map
}

const DEAL_DETAIL_CACHE_RESOURCE = 'customers.deal'
// Every entity the detail payload reads, expressed with the same resourceKind
// strings the customers commands declare. `expandResourceAliases` canonicalizes
// them exactly the way `invalidateCrudCache` does on the write side (camelCase is
// split, `_`/`-` become `.`), so `customers.pipelineStage` resolves to
// `customers.pipeline.stage` and `customers.dictionary_entry` to
// `customers.dictionary.entry`. That guarantees the collection tags stored here
// match the ones the deal/pipeline/stage/dictionary commands flush.
const DEAL_DETAIL_CACHE_TAG_RESOURCES = [
  'customers.pipeline',
  'customers.pipelineStage',
  'customers.dictionary_entry',
]
const DEAL_DETAIL_CACHE_TTL_MS = 60_000

type DealDetailCacheAuth = {
  isSuperAdmin?: boolean | null
  orgId?: string | null
}

// Capture every input `isOrganizationReadAccessAllowed` consults, so two requests
// that share a signature also share an authorization outcome for the same deal.
// The lookup runs after the access check, so this is defense in depth plus the
// per-scope cache partitioning the issue asks for.
function buildDealDetailScopeSignature(
  auth: DealDetailCacheAuth,
  scope: Pick<OrganizationScope, 'allowedIds' | 'filterIds'> | null | undefined,
): string {
  if (auth?.isSuperAdmin === true) return 'super'
  if (scope?.allowedIds === null) return 'all'
  const filterIds = Array.isArray(scope?.filterIds)
    ? scope!.filterIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : []
  if (filterIds.length) return `filter:${[...filterIds].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)).join(',')}`
  return `home:${auth?.orgId ?? 'null'}`
}

function buildDealDetailCacheKey(params: {
  tenantId: string | null
  organizationId: string | null
  dealId: string
  scopeSignature: string
  view: 'full' | 'lite'
  includeKey: string
  relatedAccess: string
}): string {
  return [
    'customers:deal:detail:v4',
    `tenant=${params.tenantId ?? 'null'}`,
    `org=${params.organizationId ?? 'null'}`,
    `deal=${params.dealId}`,
    `scope=${params.scopeSignature}`,
    `view=${params.view}`,
    `include=${params.includeKey}`,
    `related=${params.relatedAccess}`,
  ].join(':')
}

function buildDealDetailCacheTags(tenantId: string | null, organizationId: string | null): string[] {
  const tags = new Set<string>()
  for (const key of expandResourceAliases(DEAL_DETAIL_CACHE_RESOURCE, DEAL_DETAIL_CACHE_TAG_RESOURCES)) {
    for (const tag of buildCollectionTags(key, tenantId, [organizationId])) {
      tags.add(tag)
    }
  }
  return Array.from(tags)
}

export async function GET(request: Request, context: { params?: Record<string, unknown> }) {
  const parsedParams = paramsSchema.safeParse(context.params)
  if (!parsedParams.success) {
    return notFound('Deal not found')
  }

  const includeFlags = readIncludeFlags(request)
  const viewMode = readViewMode(request)
  const liteView = viewMode === 'lite'
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(request)
  if (!auth?.sub && !auth?.isApiKey) {
    return NextResponse.json({ error: 'Authentication required' }, { status: 401 })
  }

  // The API dispatcher already enforces `requireFeatures: ['customers.deals.view']`
  // against the caller's effective (selected) organization before this handler
  // runs, so no in-route feature re-check is needed. Re-checking here against the
  // token org (auth.orgId) would wrongly 403 org-switched callers (#5012).

  const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
  const em = (container.resolve('em') as EntityManager)

  const tenantScope = resolveDetailTenantScope({ id: parsedParams.data.id, deletedAt: null }, auth)
  if (!tenantScope.allowed) {
    const { translate } = await resolveTranslations()
    return notFound(translate('customers.errors.deal_not_found', 'Deal not found'))
  }

  const deal = await findOneWithDecryption(
    em,
    CustomerDeal,
    tenantScope.where,
    {},
    { tenantId: tenantScope.tenantId, organizationId: auth.orgId ?? null },
  )
  if (!deal) {
    return notFound('Deal not found')
  }

  // Existence oracle (issue #5504): a caller who holds customers.deals.view but
  // whose scope excludes the record's organization must get the SAME response as
  // for a non-existent id, so 403-when-present / 404-when-absent collapses to a
  // uniform 404 not-found. The dispatcher already returns a uniform 403 for
  // callers who lack the feature entirely.
  const organizationReadDenied = denyCustomerDetailReadAsNotFound(
    { scope, auth, organizationId: deal.organizationId },
    'Deal not found',
  )
  if (organizationReadDenied) return organizationReadDenied

  const recordAccess = resolveRouteRecordReadGuard(container, { request, auth })
  if (!(await recordAccess.canRead(E.customers.customer_deal, deal.id))) {
    return notFound('Deal not found')
  }

  const decryptionScope = {
    tenantId: deal.tenantId ?? auth.tenantId ?? null,
    organizationId: deal.organizationId ?? auth.orgId ?? null,
  }
  const actorId = auth.sub
  const recordScope = { tenantId: deal.tenantId, organizationId: deal.organizationId }
  const rbac = actorId && recordScope.tenantId && recordScope.organizationId
    ? container.resolve<RbacService>('rbacService')
    : null
  const [canViewPeople, canViewCompanies, canViewPipeline] = actorId && rbac
    ? await Promise.all([
        rbac.userHasAllFeatures(actorId, ['customers.people.view'], recordScope),
        rbac.userHasAllFeatures(actorId, ['customers.companies.view'], recordScope),
        rbac.userHasAllFeatures(actorId, ['customers.pipelines.view'], recordScope),
      ])
    : [false, false, false]
  const includeStages = canViewPipeline && includeFlags.has('stages')

  const viewerUserId = auth.isApiKey ? null : auth.sub ?? null
  const resolveViewer = async () => {
    if (!viewerUserId) {
      return { userId: null, name: null, email: auth.email ?? null }
    }
    const [viewer, canReopenDeal] = await Promise.all([
      findOneWithDecryption(
        em,
        User,
        { id: viewerUserId, tenantId: auth.tenantId ?? null },
        {},
        { tenantId: auth.tenantId ?? null, organizationId: auth.orgId ?? null },
      ),
      resolveDealStatusVocabulary(container, decryptionScope.tenantId).then(({ vocabulary }) => {
        if (!isDealClosedForReopen(deal, vocabulary)) return undefined
        return Promise.resolve().then(() => (
          container.resolve<RbacService>('rbacService').userHasAllFeatures(viewerUserId, dealReopenFeatures, decryptionScope)
        )).catch((error: unknown) => {
          reportTelemetryError(error, { module: 'customers', code: 'customers.deal.reopen.viewer_access_failed' })
          return false
        })
      }),
    ])
    return {
      userId: viewerUserId,
      name: viewer?.name ?? null,
      email: viewer?.email ?? auth.email ?? null,
      ...(canReopenDeal === undefined ? {} : { canReopenDeal }),
    }
  }

  const cacheTenantId = deal.tenantId ?? auth.tenantId ?? null
  const cacheOrganizationId = deal.organizationId ?? null
  const respond = (payload: Record<string, unknown>) => composeCustomerDetailResponse(payload, 'deal', {
    request, auth, container, em,
    record: { id: deal.id, organizationId: deal.organizationId, tenantId: cacheTenantId },
    enrichment: { auth, container, em, tenantId: cacheTenantId, organizationId: cacheOrganizationId },
  })
  const detailCache = isCrudCacheEnabled() && !recordAccess.isActive ? resolveCrudCache(container) : null
  const includeKey = includeFlags.size ? Array.from(includeFlags).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)).join(',') : 'none'
  const detailCacheKey = detailCache
    ? buildDealDetailCacheKey({
        tenantId: cacheTenantId,
        organizationId: cacheOrganizationId,
        dealId: deal.id,
        scopeSignature: buildDealDetailScopeSignature(auth, scope),
        view: viewMode,
        includeKey,
        relatedAccess: [canViewPeople, canViewCompanies, canViewPipeline].map(Number).join(''),
      })
    : null

  let cachedBody: Record<string, unknown> | null = null
  if (detailCache && detailCacheKey) {
    try {
      const cached = await runWithCacheTenant(cacheTenantId, () => detailCache.get(detailCacheKey))
      if (cached && typeof cached === 'object') cachedBody = cached as Record<string, unknown>
    } catch (err) {
      // A cache-backend read error must degrade to a fresh DB read, never a 500.
      debugCrudCache('get', {
        resource: DEAL_DETAIL_CACHE_RESOURCE,
        key: detailCacheKey,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  if (cachedBody) {
    const viewer = await resolveViewer()
    return respond({ ...cachedBody, viewer })
  }

  // Issue #3175: the reads below only depend on the already-resolved deal +
  // organization scope + decryption scope, so they are grouped into Promise.all
  // batches instead of being awaited one after another. True dependencies stay
  // ordered: preview/decrypt run after their link rows, pipeline reads after the
  // effective stage is known, and the appearance map / audit fallback after the
  // pipeline stages load. This mirrors the parallel-read pattern already used
  // across the customers list/interactions/activities routes.
  const resolveAssociations = async (): Promise<{
    people: DealAssociation[]
    companies: DealAssociation[]
    linkedPersonIds: string[]
    linkedCompanyIds: string[]
  }> => {
    if (!recordScope.tenantId || !recordScope.organizationId) {
      return { people: [], companies: [], linkedPersonIds: [], linkedCompanyIds: [] }
    }
    const personFilter = { ...recordScope, kind: 'person' as const, deletedAt: null }
    const companyFilter = { ...recordScope, kind: 'company' as const, deletedAt: null }
    if (liteView) {
      const [personLinkRows, companyLinkRows] = await Promise.all([
        findWithDecryption(
          em,
          CustomerDealPersonLink,
          { deal: deal.id, person: personFilter },
          { orderBy: { createdAt: 'ASC' } },
          decryptionScope,
        ),
        findWithDecryption(
          em,
          CustomerDealCompanyLink,
          { deal: deal.id, company: companyFilter },
          { orderBy: { createdAt: 'ASC' } },
          decryptionScope,
        ),
      ])

      const linkedPersonIds = collectLinkedIds(personLinkRows.map((link) => link.person))
      const linkedCompanyIds = collectLinkedIds(companyLinkRows.map((link) => link.company))

      const [previewPeople, previewCompanies] = await Promise.all([
        canViewPeople && linkedPersonIds.length
          ? findWithDecryption(
              em,
              CustomerEntity,
              { id: { $in: linkedPersonIds.slice(0, 3) }, ...personFilter },
              { populate: ['personProfile'] },
              decryptionScope,
            )
          : [],
        canViewCompanies && linkedCompanyIds.length
          ? findWithDecryption(
              em,
              CustomerEntity,
              { id: { $in: linkedCompanyIds.slice(0, 3) }, ...companyFilter },
              { populate: ['companyProfile'] },
              decryptionScope,
            )
          : [],
      ])
      const primaryPersonIds = new Set(
        personLinkRows
          .filter((link) => link.isPrimary === true)
          .map((link) => (typeof link.person === 'string' ? link.person : link.person?.id))
          .filter((value): value is string => typeof value === 'string'),
      )
      const previewPeopleMap = new Map(previewPeople.map((entity) => [entity.id, entity]))
      const previewCompaniesMap = new Map(previewCompanies.map((entity) => [entity.id, entity]))
      const people = linkedPersonIds.slice(0, 3).reduce<DealAssociation[]>((acc, personId) => {
        const entity = previewPeopleMap.get(personId) ?? null
        if (!entity || entity.deletedAt) return acc
        const { label, subtitle } = normalizePersonAssociation(entity)
        acc.push({ id: entity.id, label, subtitle, kind: 'person', isPrimary: primaryPersonIds.has(entity.id) })
        return acc
      }, [])
      const companies = linkedCompanyIds.slice(0, 3).reduce<DealAssociation[]>((acc, companyId) => {
        const entity = previewCompaniesMap.get(companyId) ?? null
        if (!entity || entity.deletedAt) return acc
        const { label, subtitle } = normalizeCompanyAssociation(entity)
        acc.push({ id: entity.id, label, subtitle, kind: 'company' })
        return acc
      }, [])
      return { people, companies, linkedPersonIds, linkedCompanyIds }
    }

    const [personLinks, companyLinks] = await Promise.all([
      findWithDecryption(
        em,
        CustomerDealPersonLink,
        { deal: deal.id, person: personFilter },
        canViewPeople ? { populate: ['person', 'person.personProfile'] } : {},
        decryptionScope,
      ),
      findWithDecryption(
        em,
        CustomerDealCompanyLink,
        { deal: deal.id, company: companyFilter },
        canViewCompanies ? { populate: ['company', 'company.companyProfile'] } : {},
        decryptionScope,
      ),
    ])
    const people = (canViewPeople ? personLinks : []).reduce<DealAssociation[]>((acc, link) => {
      const entity = link.person as CustomerEntity | null
      if (!entity || entity.deletedAt) return acc
      const { label, subtitle } = normalizePersonAssociation(entity)
      acc.push({ id: entity.id, label, subtitle, kind: 'person', isPrimary: link.isPrimary === true })
      return acc
    }, [])

    const companies = (canViewCompanies ? companyLinks : []).reduce<DealAssociation[]>((acc, link) => {
      const entity = link.company as CustomerEntity | null
      if (!entity || entity.deletedAt) return acc
      const { label, subtitle } = normalizeCompanyAssociation(entity)
      acc.push({ id: entity.id, label, subtitle, kind: 'company' })
      return acc
    }, [])
    return {
      people,
      companies,
      linkedPersonIds: canViewPeople ? people.map((entry) => entry.id) : collectLinkedIds(personLinks.map((link) => link.person)),
      linkedCompanyIds: canViewCompanies ? companies.map((entry) => entry.id) : collectLinkedIds(companyLinks.map((link) => link.company)),
    }
  }

  const creatorTenantId = deal.tenantId ?? auth.tenantId ?? null
  const resolveOwner = async () =>
    deal.ownerUserId
      ? await findOneWithDecryption(
        em,
        User,
        { id: deal.ownerUserId, tenantId: creatorTenantId },
        {},
        decryptionScope,
      )
      : null

  const resolveCreator = async () => {
    if (!deal.createdByUserId || deal.createdByUserId === deal.ownerUserId || !creatorTenantId) {
      return null
    }
    return await findOneWithDecryption(
      em,
      User,
      { id: deal.createdByUserId, tenantId: creatorTenantId, deletedAt: null },
      {},
      decryptionScope,
    )
  }

  const resolveStageTransitions = async (): Promise<CustomerDealStageTransition[]> => {
    if (!includeStages) return []
    try {
      return await findWithDecryption(
        em,
        CustomerDealStageTransition,
        { deal: deal.id, deletedAt: null, ...recordScope },
        { orderBy: { stageOrder: 'ASC', transitionedAt: 'ASC' } },
        decryptionScope,
      )
    } catch (error) {
      if (!isMissingDealStageTransitionTable(error)) {
        throw error
      }
      warnMissingDealStageTransitionTable('customers.api.deals.detail.GET')
      return []
    }
  }

  const [associations, customFieldValues, viewer, owner, creator, effectiveStage, stageTransitions] = await Promise.all([
    resolveAssociations(),
    loadCustomFieldValues({
      em,
      entityId: E.customers.customer_deal,
      recordIds: [deal.id],
      tenantIdByRecord: { [deal.id]: deal.tenantId ?? null },
      organizationIdByRecord: { [deal.id]: deal.organizationId ?? null },
      tenantFallbacks: [deal.tenantId ?? auth.tenantId ?? null].filter((value): value is string => !!value),
    }),
    resolveViewer(),
    resolveOwner(),
    resolveCreator(),
    includeStages ? resolveEffectivePipelineStage(em, deal, decryptionScope) : Promise.resolve(null),
    resolveStageTransitions(),
  ])

  const readableEntityIds = new Set(await recordAccess.filterIds(
    E.customers.customer_entity,
    [...associations.linkedPersonIds, ...associations.linkedCompanyIds],
  ))
  const people = associations.people.filter((entry) => readableEntityIds.has(entry.id))
  const companies = associations.companies.filter((entry) => readableEntityIds.has(entry.id))
  const linkedPersonIds = associations.linkedPersonIds.filter((id) => readableEntityIds.has(id))
  const linkedCompanyIds = associations.linkedCompanyIds.filter((id) => readableEntityIds.has(id))
  const customFields = normalizeCustomFieldResponse(customFieldValues[deal.id]) ?? {}
  const ownerPayload = owner
    ? {
      id: owner.id,
      name: owner.name ?? owner.email ?? owner.id,
      email: owner.email ?? '',
    }
    : null
  const creatorUser = deal.createdByUserId && creatorTenantId
    ? (deal.createdByUserId === deal.ownerUserId ? owner : creator)
    : null
  const createdByName = normalizeCreatorDisplayName(creatorUser)

  const effectivePipelineId = deal.pipelineId ?? effectiveStage?.pipelineId ?? null
  const effectivePipelineStageId = deal.pipelineStageId ?? effectiveStage?.id ?? null
  const effectivePipelineStageLabel = deal.pipelineStage ?? effectiveStage?.label ?? null

  const [pipelineStages, pipeline] = await Promise.all([
    includeStages && effectivePipelineId
      ? findWithDecryption(
        em,
        CustomerPipelineStage,
        {
          pipelineId: effectivePipelineId,
          organizationId: deal.organizationId,
          tenantId: deal.tenantId,
        },
        { orderBy: { order: 'ASC' } },
        decryptionScope,
      )
      : [],
    canViewPipeline && effectivePipelineId
      ? findOneWithDecryption(
        em,
        CustomerPipeline,
        {
          id: effectivePipelineId,
          organizationId: deal.organizationId,
          tenantId: deal.tenantId,
        },
        {},
        decryptionScope,
      )
      : null,
  ])

  const persistedStageTransitions = stageTransitions.map((transition) => ({
    stageId: transition.stageId,
    stageLabel: transition.stageLabel,
    stageOrder: transition.stageOrder,
    transitionedAt: transition.transitionedAt.toISOString(),
  }))
  const [pipelineStageAppearanceMap, recoveredStageTransitions] = await Promise.all([
    pipelineStages.length
      ? loadPipelineStageAppearanceMap(em, pipelineStages, deal.organizationId, deal.tenantId)
      : new Map<string, CustomerDictionaryEntry>(),
    includeStages && persistedStageTransitions.length === 0
      ? loadAuditStageTransitionsFallback({ container, deal, pipelineStages })
      : [],
  ])
  const effectiveCurrentStage = (() => {
    if (!effectivePipelineStageId) return null
    const matchingStage = pipelineStages.find((stage) => stage.id === effectivePipelineStageId)
    if (matchingStage) {
      return {
        id: matchingStage.id,
        label: matchingStage.label,
        order: matchingStage.order,
      }
    }
    if (!effectivePipelineStageLabel) return null
    return {
      id: effectivePipelineStageId,
      label: effectivePipelineStageLabel,
      order: 0,
    }
  })()
  const stageTransitionPayload = canViewPipeline ? mergeStageTransitions({
    persisted: persistedStageTransitions,
    recovered: recoveredStageTransitions,
    currentStage: effectiveCurrentStage,
    fallbackTimestamp: deal.createdAt.toISOString(),
  }) : []

  const cacheableBody = {
    deal: {
      id: deal.id,
      title: deal.title,
      description: deal.description ?? null,
      status: deal.status ?? null,
      pipelineStage: effectivePipelineStageLabel,
      pipelineId: effectivePipelineId,
      pipelineStageId: effectivePipelineStageId,
      valueAmount: deal.valueAmount ?? null,
      valueCurrency: deal.valueCurrency ?? null,
      valueMode: deal.valueMode,
      calculatedValue: await canReadDealAmount(recordAccess) ? dealValueEnvelope(deal).calculatedValue : null,
      probability: deal.probability ?? null,
      expectedCloseAt: deal.expectedCloseAt ? deal.expectedCloseAt.toISOString() : null,
      closedAt: deal.closedAt?.toISOString() ?? null,
      ownerUserId: deal.ownerUserId ?? null,
      createdByUserId: deal.createdByUserId ?? null,
      createdByName,
      source: deal.source ?? null,
      dealType: deal.dealType ?? null,
      closureOutcome: deal.closureOutcome ?? null,
      lossReasonId: deal.lossReasonId ?? null,
      lossNotes: deal.lossNotes ?? null,
      organizationId: deal.organizationId ?? null,
      tenantId: deal.tenantId ?? null,
      createdAt: deal.createdAt.toISOString(),
      updatedAt: deal.updatedAt.toISOString(),
    },
    people,
    companies,
    linkedPersonIds,
    linkedCompanyIds,
    counts: {
      people: linkedPersonIds.length,
      companies: linkedCompanyIds.length,
    },
    customFields,
    pipelineStages: pipelineStages.map((stage) => {
      const appearance = pipelineStageAppearanceMap.get(stage.label.trim().toLowerCase())
      return {
        id: stage.id,
        label: stage.label,
        order: stage.order,
        defaultProbability: stage.defaultProbability ?? null,
        color: appearance?.color ?? null,
        icon: appearance?.icon ?? null,
      }
    }),
    pipelineName: pipeline?.name ?? null,
    pipelineStageProbabilitiesEnabled: pipeline?.stageProbabilitiesEnabled === true,
    stageTransitions: stageTransitionPayload,
    owner: ownerPayload,
  }

  cacheableBody.deal = await recordAccess.projectRecord(E.customers.customer_deal, cacheableBody.deal)

  if (detailCache && detailCacheKey) {
    try {
      await runWithCacheTenant(cacheTenantId, () =>
        detailCache.set(detailCacheKey, cacheableBody, {
          ttl: DEAL_DETAIL_CACHE_TTL_MS,
          tags: buildDealDetailCacheTags(cacheTenantId, cacheOrganizationId),
        }),
      )
    } catch (err) {
      // A cache write must never break the request; log it for observability
      // instead of failing the response (matches the CRUD factory).
      debugCrudCache('store', {
        resource: DEAL_DETAIL_CACHE_RESOURCE,
        key: detailCacheKey,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  return respond({ ...cacheableBody, viewer })
}

const dealDetailQuerySchema = z.object({
  include: z.string().optional(),
})

const pipelineStageInfoSchema = z.object({
  id: z.string().uuid(),
  label: z.string(),
  order: z.number().int(),
  defaultProbability: z.number().int().nullable().optional(),
  color: z.string().nullable(),
  icon: z.string().nullable(),
})

const stageTransitionInfoSchema = z.object({
  stageId: z.string().uuid(),
  stageLabel: z.string(),
  stageOrder: z.number().int(),
  transitionedAt: z.string(),
})

const dealDetailResponseSchema = z.object({
  deal: z.object({
    id: z.string().uuid(),
    lastContactedAt: lastContactedAtSchema,
    title: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
    status: z.string().nullable().optional(),
    pipelineStage: z.string().nullable().optional(),
    pipelineId: z.string().uuid().nullable().optional(),
    pipelineStageId: z.string().uuid().nullable().optional(),
    valueAmount: z.string().nullable().optional(),
    valueCurrency: z.string().nullable().optional(),
    valueMode: dealValueModeSchema,
    calculatedValue: z.object({ amount: z.string(), currencyCode: z.string() }).nullable(),
    probability: z.number().nullable().optional(),
    expectedCloseAt: z.string().nullable().optional(),
    closedAt: z.string().datetime({ offset: true }).nullable().optional(),
    ownerUserId: z.string().uuid().nullable().optional(),
    createdByUserId: z
      .string()
      .uuid()
      .nullable()
      .describe('Read-only server-assigned creator attribution.'),
    createdByName: z
      .string()
      .nullable()
      .optional()
      .describe('Read-only server-resolved display name of the creator.'),
    source: z.string().nullable().optional(),
    dealType: z.string().nullable().optional(),
    closureOutcome: z.enum(['won', 'lost']).nullable().optional(),
    lossReasonId: z.string().uuid().nullable().optional(),
    lossNotes: z.string().nullable().optional(),
    organizationId: z.string().uuid().nullable().optional(),
    tenantId: z.string().uuid().nullable().optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
  people: z.array(
    z.object({
      id: z.string().uuid(),
      label: z.string(),
      subtitle: z.string().nullable().optional(),
      kind: z.literal('person'),
      isPrimary: z.boolean().optional(),
    }),
  ),
  companies: z.array(
    z.object({
      id: z.string().uuid(),
      label: z.string(),
      subtitle: z.string().nullable().optional(),
      kind: z.literal('company'),
    }),
  ),
  customFields: z.record(z.string(), z.unknown()),
  viewer: z.object({
    userId: z.string().uuid().nullable(),
    name: z.string().nullable(),
    email: z.string().nullable(),
    canReopenDeal: z.boolean().optional(),
  }),
  pipelineStages: z.array(pipelineStageInfoSchema),
  pipelineStageProbabilitiesEnabled: z.boolean(),
  stageTransitions: z.array(stageTransitionInfoSchema),
  owner: z.object({
    id: z.string().uuid(),
    name: z.string(),
    email: z.string(),
  }).nullable(),
})

const dealDetailErrorSchema = z.object({
  error: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  summary: 'Fetch deal detail',
  methods: {
    GET: {
      summary: 'Fetch deal with associations and pipeline context',
      description: 'Returns a deal with linked IDs and counts, closure fields, custom fields, and viewer context. People and company previews, pipeline metadata, and stage history require their corresponding view permissions.',
      query: dealDetailQuerySchema,
      responses: [
        { status: 200, description: 'Deal detail payload', schema: dealDetailResponseSchema },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: dealDetailErrorSchema },
        { status: 403, description: 'Forbidden — caller lacks the required feature', schema: dealDetailErrorSchema },
        { status: 404, description: 'Deal not found, or its organization is not in the caller’s scope', schema: dealDetailErrorSchema },
        lastContactedDetailUnavailableError,
      ],
    },
  },
}
