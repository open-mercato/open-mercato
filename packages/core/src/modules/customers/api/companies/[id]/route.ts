import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveCustomerDetailView } from '../../../lib/detailViewAccess'
import { composeCustomerDetailResponse } from '../../../lib/interactionRecencyHttp'
import { lastContactedAtSchema, lastContactedDetailUnavailableError } from '../../openapi'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  CustomerEntity,
  CustomerCompanyProfile,
  CustomerAddress,
  CustomerComment,
  CustomerActivity,
  CustomerTagAssignment,
  CustomerTag,
  CustomerLabelAssignment,
  CustomerLabel,
  CustomerDealCompanyLink,
  CustomerDeal,
  CustomerTodoLink,
  CustomerInteraction,
} from '../../../data/entities'
import { interactionBodyFormatSchema } from '../../../data/validators'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { loadCustomFieldValues } from '@open-mercato/shared/lib/crud/custom-fields'
import { E } from '#generated/entities.ids.generated'
import {
  resolveCompanyCustomFieldRouting,
  mergeCompanyCustomFieldValues,
} from '../../../lib/customFieldRouting'
import { isOpenInteractionStatus, TERMINAL_INTERACTION_STATUS_LIST } from '../../../lib/interactionStatus'
import { moneyInputSchema } from '@open-mercato/shared/lib/money'
import { summarizeCompanyDealKpis } from '../../../lib/companyDealKpis'
import { DEAL_STATUS_VOCABULARY_RESOURCE_KIND, resolveDealStatusVocabulary } from '../../../lib/dealStatusVocabulary'
import {
  CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE,
  EXAMPLE_TODO_SOURCE,
  CUSTOMER_INTERACTION_TODO_ADAPTER_SOURCE,
  mapInteractionRecordToActivitySummary,
  mapInteractionRecordToTodoSummary,
} from '../../../lib/interactionCompatibility'
import { resolveCustomerInteractionFeatureFlags } from '../../../lib/interactionFeatureFlags'
import { countCustomerTodos } from '../../../lib/todoCompatibility'
import { hydrateCanonicalInteractions } from '../../../lib/interactionReadModel'
import { buildEmailVisibilityMikroFilter } from '../../../lib/visibilityFilter'
import { listGrantsForViewer, listSharedChannelIds } from '../../../lib/conversationShares'
import { resolveCustomerDetailTenantScope } from '../../../lib/detailTenantScope'
import { loadCompanyRelationshipTypeRows } from '../../../lib/companyRelationshipTypes'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { parseBooleanFromUnknown } from '@open-mercato/shared/lib/boolean'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  countCompanyPeopleUnion,
  loadCompanyPeopleUnion,
  type CompanyPersonUnionEntry,
} from '../../../lib/personCompanies'
import { normalizeCustomerDetailCustomFields } from '../../detailCustomFields'
import { companyRefSchema, serializeCompanyRef } from '../payload'
import { countReadableInteractions } from '../../../lib/readableCounts'
import { denyCustomerDetailReadAsNotFound } from '../../../lib/detailReadAccess'
import { resolveOptionalBaseCurrencyCode } from '../../../lib/optionalBaseCurrency'
import { normalizeCreatorDisplayName } from '../../../lib/creatorName'
import { runWithCacheTenant } from '@open-mercato/cache'
import {
  buildCollectionTags,
  canonicalizeResourceTag,
  isCrudCacheEnabled,
  resolveCrudCache,
} from '@open-mercato/shared/lib/crud/cache'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import type { AccessSubject } from '@open-mercato/shared/lib/access/types'

const logger = createLogger('customers')

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.companies.view'] },
}

const paramsSchema = z.object({
  id: z.string().uuid(),
})

const COMPANY_DETAIL_CACHE_TTL_MS = 60_000

// The customers write commands already invalidate these resource collections via
// invalidateCrudCache using these exact resourceKind strings. Reusing them as
// cache tags means the cached detail is flushed by those existing commands with
// no new wiring (#3664, mirroring #3143). Canonicalize each kind the same way
// invalidateCrudCache does (camelCase split + lowercase) so the tag shapes match.
const COMPANY_DETAIL_CACHE_RESOURCE_KINDS = [
  'customers.company',
  'customers.address',
  'customers.tagAssignment',
  'customers.labelAssignment',
  'customers.personCompanyLink',
  'customers.interaction',
  'customers.activity',
  'customers.deal',
] as const

function buildCompanyDetailCacheTags(tenantId: string | null, organizationId: string | null): string[] {
  const vocabularyResource = canonicalizeResourceTag(DEAL_STATUS_VOCABULARY_RESOURCE_KIND) ?? DEAL_STATUS_VOCABULARY_RESOURCE_KIND
  const tags = new Set<string>(buildCollectionTags(vocabularyResource, tenantId, [null]))
  for (const resourceKind of COMPANY_DETAIL_CACHE_RESOURCE_KINDS) {
    const resource = canonicalizeResourceTag(resourceKind) ?? resourceKind
    for (const tag of buildCollectionTags(resource, tenantId, [organizationId])) {
      tags.add(tag)
    }
  }
  return Array.from(tags)
}

async function applyBaseCurrencyFallback<T extends Record<string, unknown>>(
  payload: T,
  container: AppContainer,
  tenantId: string | null,
  organizationId: string | null,
): Promise<T> {
  const kpis = payload.kpis
  if (!kpis || typeof kpis !== 'object' || Array.isArray(kpis)) return payload
  const summary = kpis as { dealCurrency?: unknown; activeDealsCount?: unknown }
  if (summary.activeDealsCount !== 0 || summary.dealCurrency !== null) return payload
  if (!tenantId || !organizationId) return payload
  const baseCurrency = await resolveOptionalBaseCurrencyCode(container, tenantId, organizationId)
  if (!baseCurrency) return payload
  return {
    ...payload,
    kpis: {
      ...kpis,
      dealCurrency: baseCurrency,
    },
  }
}

function buildCompanyDetailCacheKey(parts: {
  tenantId: string | null
  organizationId: string | null
  companyId: string
  updatedAt: string
  selectedOrganizationId: string | null
  filterIds: string[] | null
  allowedIds: string[] | null
  isSuperAdmin: boolean
  viewerUserId: string | null
  interactionMode: string
  includeTokens: string[]
  cacheAccess: string
  parentCompanyId: string | null
}): string {
  const sortKeys = (values: string[]): string[] =>
    [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const filterIds = parts.filterIds ? sortKeys(parts.filterIds).join(',') : 'all'
  const allowedIds = parts.allowedIds ? sortKeys(parts.allowedIds).join(',') : 'all'
  const includeTokens = sortKeys(parts.includeTokens).join(',')
  return [
    'customers:companies:detail:v5',
    `tenant:${parts.tenantId ?? 'null'}`,
    `org:${parts.organizationId ?? 'null'}`,
    `company:${parts.companyId}`,
    `version:${parts.updatedAt}`,
    `selected:${parts.selectedOrganizationId ?? 'null'}`,
    `filter:${filterIds}`,
    `allowed:${allowedIds}`,
    `super:${parts.isSuperAdmin ? '1' : '0'}`,
    `viewer:${parts.viewerUserId ?? 'null'}`,
    `mode:${parts.interactionMode}`,
    `include:${includeTokens}`,
    `view:${parts.cacheAccess}`,
    `hierarchy:${parts.parentCompanyId ?? 'root'}`,
  ].join('|')
}

function notFound(message: string) {
  return NextResponse.json({ error: message }, { status: 404 })
}

function serializeTags(assignments: CustomerTagAssignment[]): Array<{ id: string; label: string; color: string | null }> {
  return assignments
    .map((assignment) => {
      const tag = assignment.tag as CustomerTag | string | null
      if (!tag || typeof tag === 'string') return null
      return {
        id: tag.id,
        label: tag.label,
        color: tag.color ?? null,
      }
    })
    .filter((tag): tag is { id: string; label: string; color: string | null } => tag !== null)
}

type TodoDetail = {
  title: string | null
  isDone: boolean | null
  priority: number | null
  severity: string | null
  description: string | null
  dueAt: string | null
  organizationId: string | null
  customValues: Record<string, unknown> | null
}

function extractTodoTitle(record: Record<string, unknown>): string | null {
  const candidates = ['title', 'subject', 'name', 'summary', 'text', 'description']
  for (const key of candidates) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim()
    }
  }
  return null
}

function parseNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    const parsed = Number(trimmed)
    if (!Number.isNaN(parsed)) return parsed
  }
  return null
}

function parseDateValue(value: unknown): string | null {
  if (value instanceof Date) {
    const ts = value.getTime()
    return Number.isNaN(ts) ? null : value.toISOString()
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    const candidate = new Date(trimmed)
    if (!Number.isNaN(candidate.getTime())) return candidate.toISOString()
  }
  return null
}

function readCustomField(record: Record<string, unknown>, key: string): unknown {
  const custom = record.custom ?? record.customFields ?? record.cf
  if (custom && typeof custom === 'object') {
    const bucket = custom as Record<string, unknown>
    if (key in bucket) return bucket[key]
  }
  return undefined
}

type CompanyDetailKpiSummary = ReturnType<typeof summarizeCompanyDealKpis> & {
  activityCount: number
  activityTrend: { value: number; direction: 'up' | 'down' | 'unchanged' } | null
  clientTenureYears: number | null
}

function computeActivityTrend(
  timestamps: string[],
): { value: number; direction: 'up' | 'down' | 'unchanged' } | null {
  if (!timestamps.length) return null
  const now = Date.now()
  const weekMs = 7 * 86_400_000
  let thisWeek = 0
  let lastWeek = 0
  timestamps.forEach((value) => {
    const time = new Date(value).getTime()
    if (Number.isNaN(time)) return
    const diff = now - time
    if (diff < 0 || diff >= weekMs * 2) return
    if (diff < weekMs) {
      thisWeek += 1
      return
    }
    lastWeek += 1
  })
  if (lastWeek === 0 && thisWeek === 0) return null
  if (lastWeek === 0) return { value: 100, direction: 'up' }
  const pct = ((thisWeek - lastWeek) / lastWeek) * 100
  if (Math.abs(pct) < 0.5) return { value: 0, direction: 'unchanged' }
  return { value: Math.round(Math.abs(pct) * 100) / 100, direction: pct > 0 ? 'up' : 'down' }
}

async function resolveTodoDetails(
  queryEngine: QueryEngine,
  links: CustomerTodoLink[],
  tenantId: string | null,
  organizationIds: Array<string | null>,
  accessSubject?: AccessSubject | null,
): Promise<Map<string, TodoDetail>> {
  const details = new Map<string, TodoDetail>()
  if (!links.length || !tenantId) return details

  const scopedOrgIds = organizationIds
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)

  const idsBySource = new Map<string, Set<string>>()
  for (const link of links) {
    const source = typeof link.todoSource === 'string' && link.todoSource.trim().length > 0 ? link.todoSource : EXAMPLE_TODO_SOURCE
    const id = typeof link.todoId === 'string' && link.todoId.trim().length > 0 ? link.todoId : String(link.todoId ?? '')
    if (!id) continue
    if (!idsBySource.has(source)) idsBySource.set(source, new Set<string>())
    idsBySource.get(source)!.add(id)
  }

  for (const [source, idSet] of idsBySource.entries()) {
    const ids = Array.from(idSet)
    if (!ids.length) continue
    try {
      const result = await queryEngine.query<Record<string, unknown>>(source as EntityId, {
        tenantId,
        organizationIds: scopedOrgIds.length > 0 ? scopedOrgIds : undefined,
        filters: { id: { $in: ids } },
        includeCustomFields: ['priority', 'due_at', 'severity', 'description'],
        page: { page: 1, pageSize: Math.max(ids.length, 1) },
        ...(accessSubject ? { accessSubject } : {}),
      })
      for (const item of result.items ?? []) {
        if (!item || typeof item !== 'object') continue
        const record = item as Record<string, unknown>
        const rawId = typeof record.id === 'string' && record.id.trim().length > 0 ? record.id : String(record.id ?? '')
        if (!rawId) continue
        const title = extractTodoTitle(record)
        const isDone = (() => {
          const direct = parseBooleanFromUnknown(record.is_done)
          if (direct !== null) return direct
          const custom = parseBooleanFromUnknown(readCustomField(record, 'is_done'))
          if (custom !== null) return custom
          const generic = parseBooleanFromUnknown(record.isDone)
          if (generic !== null) return generic
          return parseBooleanFromUnknown(readCustomField(record, 'isDone'))
        })()
        const priority = (() => {
          const candidates = [
            record['cf:priority'],
            record['cf_priority'],
            record.priority,
            readCustomField(record, 'priority'),
          ]
          for (const candidate of candidates) {
            const parsed = parseNumber(candidate)
            if (parsed !== null) return parsed
          }
          return null
        })()
        const severity = (() => {
          const candidates = [
            record['cf:severity'],
            record['cf_severity'],
            record.severity,
            readCustomField(record, 'severity'),
          ]
          for (const candidate of candidates) {
            if (typeof candidate === 'string' && candidate.trim().length > 0) {
              return candidate.trim()
            }
          }
          return null
        })()
        const dueAt = (() => {
          const candidates = [
            record['cf:due_at'],
            record['cf_due_at'],
            record.due_at,
            readCustomField(record, 'due_at'),
            record.dueAt,
            readCustomField(record, 'dueAt'),
          ]
          for (const candidate of candidates) {
            const parsed = parseDateValue(candidate)
            if (parsed) return parsed
          }
          return null
        })()
        const organizationId = (() => {
          const candidates = [
            record.organization_id,
            record['cf:organization_id'],
            record['cf_organization_id'],
            record.organizationId,
            readCustomField(record, 'organization_id'),
            readCustomField(record, 'organizationId'),
          ]
          for (const candidate of candidates) {
            if (typeof candidate === 'string' && candidate.trim().length > 0) {
              return candidate.trim()
            }
          }
          return null
        })()
        const descriptionValue = (() => {
          const direct = typeof record.description === 'string' ? record.description : null
          if (direct) return direct
          const customDescription = readCustomField(record, 'description')
          if (typeof customDescription === 'string' && customDescription.trim().length > 0) {
            return customDescription.trim()
          }
          return null
        })()

        const customValues: Record<string, unknown> = {}
        const assignCustomValue = (key: string, value: unknown) => {
          const trimmedKey = key.trim()
          if (!trimmedKey.length) return
          customValues[trimmedKey] = value === undefined ? null : value
        }
        for (const [rawKey, rawValue] of Object.entries(record)) {
          if (rawKey.startsWith('cf:')) {
            assignCustomValue(rawKey.slice(3), rawValue)
          } else if (rawKey.startsWith('cf_')) {
            assignCustomValue(rawKey.slice(3), rawValue)
          }
        }
        const nestedCustom = record.custom ?? record.customFields ?? record.cf
        if (nestedCustom && typeof nestedCustom === 'object') {
          for (const [nestedKey, nestedValue] of Object.entries(nestedCustom as Record<string, unknown>)) {
            assignCustomValue(nestedKey, nestedValue)
          }
        }

        details.set(`${source}:${rawId}`, {
          title,
          isDone,
          priority,
          severity,
          description: descriptionValue,
          dueAt,
          organizationId,
          customValues: Object.keys(customValues).length ? customValues : null,
        })
      }
    } catch (err) {
      logger.warn('customers.companies.detail: failed to resolve todos', { source, err })
    }
  }

  return details
}

export async function GET(_req: Request, ctx: { params?: { id?: string } }) {
  const auth = await getAuthFromRequest(_req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const parse = paramsSchema.safeParse({ id: ctx.params?.id })
  if (!parse.success) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('customers.errors.invalid_company_id', 'Invalid company id') }, { status: 400 })
  }

  const container = await createRequestContainer()
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: _req })
  const em = (container.resolve('em') as EntityManager)
  const interactionFlags = await resolveCustomerInteractionFeatureFlags(container, scope?.tenantId ?? auth.tenantId)
  const interactionMode = interactionFlags.unified ? 'canonical' : 'legacy'

  const tenantScope = resolveCustomerDetailTenantScope(parse.data.id, 'company', auth)
  if (!tenantScope.allowed || scope?.selectionRejected || isExplicitlyEmptyOrganizationScope(scope)) return notFound('Company not found')

  // Multi-organization readers may see this company without access to their
  // home organization. Use the record scope once the read is authorized.
  const selectedOrganizationId = scope?.selectedId ?? null
  const company = await findOneWithDecryption(
    em,
    CustomerEntity,
    tenantScope.where,
    { populate: ['companyProfile'] },
    {
      tenantId: auth.tenantId ?? null,
      organizationId: selectedOrganizationId,
    },
  )
  if (!company) return notFound('Company not found')

  // Existence oracle (issue #5504): a caller who holds customers.companies.view
  // but whose scope excludes the record's organization must get the SAME
  // response as for a non-existent id, so 403-when-present / 404-when-absent
  // collapses to a uniform 404 not-found. The dispatcher already returns a
  // uniform 403 for callers who lack the feature entirely.
  const organizationReadDenied = denyCustomerDetailReadAsNotFound(
    { scope, auth, organizationId: company.organizationId },
    'Company not found',
  )
  if (organizationReadDenied) return organizationReadDenied

  const recordAccess = resolveRouteRecordReadGuard(container, { request: _req, auth })
  if (!(await recordAccess.canRead(E.customers.customer_entity, company.id))) return notFound('Company not found')

  const companyScope = {
    tenantId: company.tenantId ?? auth.tenantId ?? null,
    organizationId: company.organizationId ?? selectedOrganizationId,
  }

  const { view, include, cacheAccess } = await resolveCustomerDetailView(
    container.resolve<RbacService>('rbacService'), auth.sub, companyScope, _req,
  )
  const includeActivities = include.has('activities')
  const includeAddresses = include.has('addresses')
  const includeComments = include.has('comments')
  const includeDeals = include.has('deals')
  const includeInteractions = include.has('interactions')
  const includeTodos = include.has('todos')
  const includePeople = include.has('people')
  const plannedPreviewLimit = 5

  // Per-user email privacy (CRM email integration): exclude private email
  // interactions owned by other users from every read path that returns
  // customer_interactions. Non-email rows, shared emails, and legacy
  // null-visibility rows pass through. v1 is strict owner-only: there is NO
  // admin bypass — the filter ignores caller features, and
  // `customers.email.view_private` is reserved (inert) for v2 oversight.
  // Mirrors the people detail route. API-key callers resolve to null
  // (no author match — shared/non-email rows only).
  const viewerUserId = auth.isApiKey ? null : (auth.sub ?? null)
  // Company detail spans many Persons, so it uses the capped tenant-wide grant
  // list rather than a per-Person lookup.
  const companyEmailScope = {
    tenantId: companyScope.tenantId,
    organizationId: companyScope.organizationId,
  }
  const hierarchyScope = { tenantId: company.tenantId, organizationId: company.organizationId }
  const parentCompanyId = company.companyProfile?.parentCompanyId ?? null
  const [companyShareGrants, companySharedChannelIds, [parent]] = await Promise.all([
    listGrantsForViewer(em, companyEmailScope, viewerUserId),
    listSharedChannelIds(em, companyEmailScope, viewerUserId),
    parentCompanyId
      ? findWithDecryption(
          em,
          CustomerEntity,
          { ...hierarchyScope, id: { $in: [parentCompanyId] }, kind: 'company', deletedAt: null },
          { fields: ['id', 'displayName', 'isActive', 'updatedAt', 'tenantId', 'organizationId'] },
          hierarchyScope,
        )
      : [],
  ])
  const parentCompany = parent && (await recordAccess.canRead(E.customers.customer_entity, parent.id))
    ? serializeCompanyRef(parent)
    : null
  const respond = async (basePayload: Record<string, unknown>) => {
    const served = await applyBaseCurrencyFallback(basePayload, container, companyScope.tenantId, companyScope.organizationId)
    const detail = parentCompany ? { ...served, parentCompany } : served
    return composeCustomerDetailResponse(detail, 'company', {
      request: _req, auth, container, em,
      record: { id: company.id, organizationId: company.organizationId, tenantId: companyScope.tenantId },
      enrichment: { auth, container, em, ...companyScope },
    })
  }
  const emailVisibilityFilter = buildEmailVisibilityMikroFilter({
    currentUserId: viewerUserId,
    userFeatures: undefined,
    sharedConversations: companyShareGrants,
    sharedChannelIds: companySharedChannelIds,
  })

  // Opt-in cache (#3664): the company existence + org read-access checks above
  // always run, so authorization is never served from cache. Only the expensive
  // detail sweeps below are cached. Key on tenant/org/company + the RBAC scope,
  // viewer (email privacy), interaction mode, and the requested include set.
  const cacheTenantId = companyScope.tenantId
  const cache = isCrudCacheEnabled() && !recordAccess.isActive ? resolveCrudCache(container) : null
  const cacheKey = cache
    ? buildCompanyDetailCacheKey({
        tenantId: cacheTenantId,
        organizationId: companyScope.organizationId,
        companyId: company.id,
        updatedAt: company.updatedAt.toISOString(),
        selectedOrganizationId,
        filterIds: scope?.filterIds ?? null,
        allowedIds: scope?.allowedIds ?? null,
        isSuperAdmin: auth.isSuperAdmin === true,
        viewerUserId,
        interactionMode,
        includeTokens: Array.from(include),
        cacheAccess,
        parentCompanyId,
      })
    : null
  if (cache && cacheKey) {
    const cached = await runWithCacheTenant(cacheTenantId, () => cache.get(cacheKey))
    if (cached && typeof cached === 'object' && 'profile' in cached && cached.profile === null && !company.companyProfile) {
      return respond(cached)
    }
    if (cached && typeof cached === 'object' && 'profile' in cached && cached.profile && typeof cached.profile === 'object' &&
        'id' in cached.profile && company.companyProfile && cached.profile.id === company.companyProfile.id &&
        company.companyProfile.tenantId === company.tenantId && company.companyProfile.organizationId === company.organizationId) {
      return respond({ ...cached, profile: { ...cached.profile, taxId: company.companyProfile.taxId ?? null } })
    }
  }

  const shouldLoadCanonicalInteractions = includeInteractions || includeActivities || includeTodos

  // These reads only depend on the resolved company + scope + email visibility
  // filter, so dispatch them together to avoid a server-side request waterfall
  // before the detail surface can render (issue #3203).
  const [profile, addresses, tagAssignments, labelAssignments, loadedComments, loadedInteractionRows, relationshipTypes] = await Promise.all([
    company.companyProfile
      ? findOneWithDecryption(
          em,
          CustomerCompanyProfile,
          {
            id: company.companyProfile.id,
            tenantId: company.tenantId,
            organizationId: company.organizationId,
          },
          {},
          companyScope,
        )
      : findOneWithDecryption(
          em,
          CustomerCompanyProfile,
          {
            entity: company,
            tenantId: company.tenantId,
            organizationId: company.organizationId,
          },
          {},
          companyScope,
        ),
    includeAddresses
      ? findWithDecryption(
          em,
          CustomerAddress,
          {
            entity: company.id,
            tenantId: company.tenantId,
            organizationId: company.organizationId,
          },
          { orderBy: { isPrimary: 'desc', createdAt: 'desc' } },
          companyScope,
        )
      : Promise.resolve<CustomerAddress[]>([]),
    findWithDecryption(
      em,
      CustomerTagAssignment,
      {
        entity: company.id,
        tenantId: company.tenantId,
        organizationId: company.organizationId,
      },
      { populate: ['tag'] },
      companyScope,
    ),
    findWithDecryption(
      em,
      CustomerLabelAssignment,
      {
        entity: company.id,
        tenantId: company.tenantId,
        organizationId: company.organizationId,
      },
      { populate: ['label'] },
      companyScope,
    ),
    includeComments
      ? findWithDecryption(
          em,
          CustomerComment,
          {
            entity: company.id,
            tenantId: company.tenantId,
            organizationId: company.organizationId,
          },
          { orderBy: { createdAt: 'desc' }, limit: 50 },
          companyScope,
        )
      : Promise.resolve<CustomerComment[]>([]),
    shouldLoadCanonicalInteractions
      ? findWithDecryption(
          em,
          CustomerInteraction,
          interactionFlags.unified
            ? {
                entity: company.id,
                tenantId: company.tenantId,
                organizationId: company.organizationId,
                deletedAt: null,
                ...emailVisibilityFilter,
              }
            : {
                entity: company.id,
                tenantId: company.tenantId,
                organizationId: company.organizationId,
                ...emailVisibilityFilter,
              },
          { orderBy: { scheduledAt: 'asc', createdAt: 'desc' }, limit: 100 },
          companyScope,
        )
      : Promise.resolve<CustomerInteraction[]>([]),
    loadCompanyRelationshipTypeRows(em, {
      companyEntityId: company.id,
      tenantId: company.tenantId,
      organizationId: company.organizationId,
    }),
  ])
  const [comments, canonicalInteractionRows] = await Promise.all([
    recordAccess.filterRows(
      E.customers.customer_comment,
      loadedComments,
      (comment) => comment.id,
    ),
    recordAccess.filterRows(
      E.customers.customer_interaction,
      loadedInteractionRows,
      (interaction) => interaction.id,
    ),
  ])
  const canonicalActiveInteractions = canonicalInteractionRows.filter((interaction) => !interaction.deletedAt)
  const canonicalInteractions = shouldLoadCanonicalInteractions
    ? await hydrateCanonicalInteractions({
        em,
        container,
        auth,
        selectedOrganizationId: companyScope.organizationId,
        interactions: canonicalActiveInteractions,
        enrich: includeInteractions,
      })
    : []

  const plannedPreviewRows = !view.interactions
    ? []
    : canonicalActiveInteractions.length > 0
      ? canonicalActiveInteractions
          .filter((interaction) => isOpenInteractionStatus(interaction.status) && interaction.interactionType !== 'task')
          .sort((left, right) => {
            const leftTime = new Date(left.scheduledAt ?? left.createdAt).getTime()
            const rightTime = new Date(right.scheduledAt ?? right.createdAt).getTime()
            if (leftTime === rightTime) return left.id.localeCompare(right.id)
            return leftTime - rightTime
          })
          .slice(0, plannedPreviewLimit)
      : await recordAccess.filterRows(E.customers.customer_interaction, await findWithDecryption(
          em,
          CustomerInteraction,
          {
            entity: company.id,
            organizationId: company.organizationId,
            tenantId: company.tenantId,
            deletedAt: null,
            status: { $nin: [...TERMINAL_INTERACTION_STATUS_LIST] },
            interactionType: { $ne: 'task' },
            ...emailVisibilityFilter,
          },
          { orderBy: { scheduledAt: 'ASC', createdAt: 'ASC' }, limit: plannedPreviewLimit },
          companyScope,
        ), (interaction) => interaction.id)
  const plannedActivitiesPreview = plannedPreviewRows.length
    ? await hydrateCanonicalInteractions({
        em,
        container,
        auth,
        selectedOrganizationId: companyScope.organizationId,
        interactions: plannedPreviewRows,
        enrich: true,
      })
    : []

  const activities = includeActivities && !interactionFlags.unified
    ? await recordAccess.filterRows(E.customers.customer_activity, await findWithDecryption(
        em,
        CustomerActivity,
        {
          entity: company.id,
          tenantId: company.tenantId,
          organizationId: company.organizationId,
        },
        { orderBy: { occurredAt: 'desc', createdAt: 'desc' }, limit: 50 },
        companyScope,
      ), (activity) => activity.id)
    : []
  const todoLinks = includeTodos && !interactionFlags.unified
    ? await findWithDecryption(
        em,
        CustomerTodoLink,
        {
          entity: company.id,
          tenantId: company.tenantId,
          organizationId: company.organizationId,
        },
        { orderBy: { createdAt: 'desc' }, limit: 50 },
        companyScope,
      )
    : []

  let todoDetails = new Map<string, TodoDetail>()
  if (includeTodos && !interactionFlags.unified && todoLinks.length) {
    const queryEngine = (container.resolve('queryEngine') as QueryEngine)
    try {
      todoDetails = await resolveTodoDetails(
        queryEngine,
        todoLinks,
        company.tenantId ?? auth.tenantId ?? null,
        [company.organizationId ?? null, ...(scope?.filterIds ?? [])],
        recordAccess.subject,
      )
    } catch (err) {
      logger.warn('customers.companies.detail: failed to enrich todo links', { err })
    }
  }

  const canonicalActivityBridgeIds = new Set(
    canonicalInteractionRows
      .filter((interaction) => interaction.source === CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE)
      .map((interaction) => interaction.id),
  )
  const canonicalTodoBridgeIds = new Set(
    canonicalInteractionRows
      .filter((interaction) => interaction.source === CUSTOMER_INTERACTION_TODO_ADAPTER_SOURCE)
      .map((interaction) => interaction.id),
  )

  const canonicalActivityItems = canonicalInteractions
    .filter((interaction) => interaction.interactionType !== 'task')
    .map((interaction) => mapInteractionRecordToActivitySummary(interaction))
  const canonicalTodoItems = canonicalInteractions
    .filter((interaction) => interaction.interactionType === 'task')
    .map((interaction) => mapInteractionRecordToTodoSummary(interaction))

  const authorIds = new Set<string>()
  if (includeActivities) {
    for (const activity of activities) {
      if (activity.authorUserId) authorIds.add(activity.authorUserId)
    }
  }
  if (includeComments) {
    for (const comment of comments) {
      if (comment.authorUserId) authorIds.add(comment.authorUserId)
    }
  }
  if (viewerUserId) authorIds.add(viewerUserId)
  if (company.createdByUserId) authorIds.add(company.createdByUserId)

  let userMap = new Map<string, { name: string | null; email: string | null; deletedAt: Date | string | null }>()
  if (authorIds.size) {
    const authorIdList = Array.from(authorIds)
    const users = await findWithDecryption(
      em,
      User,
      {
        id: { $in: authorIdList },
        tenantId: company.tenantId,
      },
      {},
      companyScope,
    )
    userMap = new Map(
      users.map((user) => [
        user.id,
        {
          name: user.name ?? null,
          email: user.email ?? null,
          deletedAt: user.deletedAt ?? null,
        },
      ])
    )
  }

  let deals: CustomerDeal[] = []
  if (view.deals) {
    const dealLinks = await findWithDecryption(
      em,
      CustomerDealCompanyLink,
      {
        company: company.id,
      },
      { populate: ['deal'] },
      companyScope,
    )
    deals = await recordAccess.filterRows(
      E.customers.customer_deal,
      dealLinks
        .map((link) => (link.deal as CustomerDeal | string | null) ?? null)
        .filter(
          (deal): deal is CustomerDeal =>
            !!deal &&
            typeof deal !== 'string' &&
            !deal.deletedAt &&
            deal.tenantId === company.tenantId &&
            deal.organizationId === company.organizationId,
        ),
      (deal) => deal.id,
    )
  }

  const peopleUnionScope = companyScope
  let relatedPeople: CompanyPersonUnionEntry[] = []
  if (includePeople) {
    relatedPeople = await recordAccess.filterRows(
      E.customers.customer_entity,
      await loadCompanyPeopleUnion(em, company, peopleUnionScope),
      (entry) => entry.entity.id,
    )
  }

  // Entity custom fields, profile custom fields, and the routing lookup do not
  // depend on each other (profileId is already resolved above), so load them in
  // parallel instead of three sequential awaits (issue #3203).
  const profileId = profile?.id ?? null
  const [entityCustomFieldValues, profileCustomFieldValues, routing] = await Promise.all([
    loadCustomFieldValues({
      em,
      entityId: E.customers.customer_entity,
      recordIds: [company.id],
      tenantIdByRecord: { [company.id]: company.tenantId ?? null },
      organizationIdByRecord: { [company.id]: company.organizationId ?? null },
      tenantFallbacks: [
        company.tenantId ?? auth.tenantId ?? null,
      ].filter((v): v is string => !!v),
    }),
    profileId
      ? loadCustomFieldValues({
          em,
          entityId: E.customers.customer_company_profile,
          recordIds: [profileId],
          tenantIdByRecord: { [profileId]: profile?.tenantId ?? null },
          organizationIdByRecord: { [profileId]: profile?.organizationId ?? null },
          tenantFallbacks: [
            profile?.tenantId ?? company.tenantId ?? auth.tenantId ?? null,
          ].filter((v): v is string => !!v),
        })
      : Promise.resolve<Record<string, Record<string, unknown>>>({}),
    resolveCompanyCustomFieldRouting(em, company.tenantId ?? null, company.organizationId ?? null),
  ])
  const customFields = normalizeCustomerDetailCustomFields(
    mergeCompanyCustomFieldValues(
      routing,
      entityCustomFieldValues?.[company.id] ?? {},
      profileId ? profileCustomFieldValues?.[profileId] ?? {} : {},
    ),
  )

  // The count queries, related-people fallback, and KPI interaction fallback are
  // all independent of each other; dispatch them together rather than awaiting
  // each inline so the response counts/KPIs are assembled in one parallel round
  // instead of a waterfall (issue #3203).
  const peopleCountQuery = view.people && !includePeople
    ? countCompanyPeopleUnion(em, company)
    : relatedPeople.length
  const [
    activityCount,
    interactionCount,
    todoCount,
    commentsCount,
    addressesCount,
    peopleCount,
    kpiInteractionRows,
  ] = await Promise.all([
    view.activities ? countReadableInteractions(em, recordAccess, {
      entity: company.id,
      organizationId: company.organizationId,
      tenantId: company.tenantId,
      deletedAt: null,
      interactionType: { $ne: 'task' },
      ...emailVisibilityFilter,
    }) : 0,
    view.interactions ? countReadableInteractions(em, recordAccess, {
      entity: company.id,
      organizationId: company.organizationId,
      tenantId: company.tenantId,
      deletedAt: null,
      ...emailVisibilityFilter,
    }) : 0,
    view.interactions ? countCustomerTodos(em, {
      entityId: company.id,
      organizationId: company.organizationId,
      tenantId: company.tenantId,
    }, interactionFlags.unified, (where) => countReadableInteractions(em, recordAccess, where)) : 0,
    view.activities && !includeComments
      ? (recordAccess.isActive
          ? em.find(
              CustomerComment,
              {
                entity: company.id,
                organizationId: company.organizationId,
                tenantId: company.tenantId,
              },
              { fields: ['id'] },
            ).then((rows) =>
              recordAccess.filterIds(E.customers.customer_comment, rows.map((row) => row.id)).then((ids) => ids.length),
            )
          : em.count(CustomerComment, {
              entity: company.id,
              organizationId: company.organizationId,
              tenantId: company.tenantId,
            }))
      : comments.length,
    view.activities && !includeAddresses
      ? em.count(CustomerAddress, {
          entity: company.id,
          organizationId: company.organizationId,
          tenantId: company.tenantId,
        })
      : addresses.length,
    peopleCountQuery,
    view.interactions && !canonicalActiveInteractions.length
      ? findWithDecryption(
          em,
          CustomerInteraction,
          {
            entity: company.id,
            organizationId: company.organizationId,
            tenantId: company.tenantId,
            deletedAt: null,
            ...emailVisibilityFilter,
          },
          {
            fields: ['id', 'occurredAt', 'scheduledAt', 'createdAt'],
            orderBy: { createdAt: 'DESC' },
          },
          companyScope,
        ).then((rows) => recordAccess.filterRows(E.customers.customer_interaction, rows, (row) => row.id))
      : canonicalActiveInteractions,
  ])
  const activityTrend = computeActivityTrend(
    kpiInteractionRows
      .map((interaction) => interaction.occurredAt ?? interaction.scheduledAt ?? interaction.createdAt)
      .map((value) => (value instanceof Date ? value.toISOString() : typeof value === 'string' ? value : ''))
      .filter((value) => value.length > 0),
  )
  const { vocabulary } = await resolveDealStatusVocabulary(container, company.tenantId)
  const visibleDeals = (await recordAccess.projectRows(E.customers.customer_deal, deals.map((deal) => ({
    id: deal.id,
    organizationId: deal.organizationId,
    status: deal.status,
    closureOutcome: deal.closureOutcome ?? null,
    valueAmount: deal.valueAmount,
    valueCurrency: deal.valueCurrency,
    ...(includeDeals ? {
      title: deal.title,
      pipelineStage: deal.pipelineStage,
      pipelineId: deal.pipelineId ?? null,
      pipelineStageId: deal.pipelineStageId ?? null,
      probability: deal.probability,
      expectedCloseAt: deal.expectedCloseAt?.toISOString() ?? null,
      closedAt: deal.closedAt?.toISOString() ?? null,
      ownerUserId: deal.ownerUserId,
      source: deal.source,
      createdAt: deal.createdAt.toISOString(),
      updatedAt: deal.updatedAt.toISOString(),
    } : {}),
  })))).map(({ organizationId: _organizationId, ...deal }) => deal)
  const earliestInteractionTime = kpiInteractionRows.reduce<number | null>((earliest, interaction) => {
    const candidate = interaction.occurredAt ?? interaction.scheduledAt ?? interaction.createdAt
    const time = candidate instanceof Date ? candidate.getTime() : new Date(candidate).getTime()
    if (Number.isNaN(time)) return earliest
    if (earliest === null) return time
    return Math.min(earliest, time)
  }, null)
  const companyKpis: Partial<CompanyDetailKpiSummary> = {
    ...(view.deals ? summarizeCompanyDealKpis(visibleDeals, vocabulary) : {}),
    ...(view.activities ? { activityCount } : {}),
    ...(view.interactions ? {
      activityTrend,
      clientTenureYears: earliestInteractionTime === null
        ? null
        : Math.floor((Date.now() - earliestInteractionTime) / (365.25 * 86_400_000)),
    } : {}),
  }
  const counts = {
    tags: tagAssignments.length + labelAssignments.length,
    comments: commentsCount,
    activities: activityCount,
    interactions: interactionCount,
    todos: todoCount,
    deals: deals.length,
    people: peopleCount,
    addresses: addressesCount,
  }

  const payload = {
    interactionMode,
    parentCompanyId,
    parentCompany: null,
    company: {
      id: company.id,
      displayName: company.displayName,
      description: company.description,
      ownerUserId: company.ownerUserId,
      createdByUserId: company.createdByUserId ?? null,
      createdByName: company.createdByUserId
        ? normalizeCreatorDisplayName(userMap.get(company.createdByUserId))
        : null,
      primaryEmail: company.primaryEmail,
      primaryPhone: company.primaryPhone,
      status: company.status,
      lifecycleStage: company.lifecycleStage,
      relationshipHealth: company.relationshipHealth ?? null,
      relationshipType: relationshipTypes.map(({ value }) => value),
      source: company.source,
      nextInteractionAt: view.interactions && company.nextInteractionAt ? company.nextInteractionAt.toISOString() : null,
      nextInteractionName: view.interactions ? company.nextInteractionName : null,
      nextInteractionRefId: view.interactions ? company.nextInteractionRefId : null,
      nextInteractionIcon: view.interactions ? company.nextInteractionIcon : null,
      nextInteractionColor: view.interactions ? company.nextInteractionColor : null,
      organizationId: company.organizationId,
      tenantId: company.tenantId,
      isActive: company.isActive,
      temperature: company.temperature ?? null,
      renewalQuarter: company.renewalQuarter ?? null,
      createdAt: company.createdAt.toISOString(),
      updatedAt: company.updatedAt.toISOString(),
    },
    profile: profile
      ? {
          id: profile.id,
          legalName: profile.legalName,
          brandName: profile.brandName,
          domain: profile.domain,
          websiteUrl: profile.websiteUrl,
          industry: profile.industry,
          sizeBucket: profile.sizeBucket,
          annualRevenue: profile.annualRevenue,
          taxId: profile.taxId ?? null,
          parentCompanyId: profile.parentCompanyId ?? null,
        }
      : null,
    customFields,
    tags: [
      ...serializeTags(tagAssignments),
      ...labelAssignments
        .map((assignment) => {
          const label = assignment.label as CustomerLabel | string | null
          if (!label || typeof label === 'string') return null
          return { id: label.id, label: label.label, color: null }
        })
        .filter((tag): tag is { id: string; label: string; color: null } => tag !== null),
    ],
    addresses: includeAddresses
      ? addresses.map((address) => ({
          id: address.id,
          name: address.name,
          recipientName: address.recipientName ?? null,
          phone: address.phone ?? null,
          purpose: address.purpose,
          addressLine1: address.addressLine1,
          addressLine2: address.addressLine2,
          buildingNumber: address.buildingNumber,
          flatNumber: address.flatNumber,
          city: address.city,
          region: address.region,
          postalCode: address.postalCode,
          country: address.country,
          latitude: address.latitude,
          longitude: address.longitude,
          isPrimary: address.isPrimary,
          createdAt: address.createdAt.toISOString(),
        }))
      : [],
    comments: includeComments
      ? comments.map((comment) => {
          const authorInfo = comment.authorUserId ? userMap.get(comment.authorUserId) : null
          return {
            id: comment.id,
            body: comment.body,
            authorUserId: comment.authorUserId,
            authorName: comment.authorUserId ? authorInfo?.name ?? null : null,
            authorEmail: comment.authorUserId ? authorInfo?.email ?? null : null,
            dealId: comment.deal ? (typeof comment.deal === 'string' ? comment.deal : comment.deal.id) : null,
            createdAt: comment.createdAt.toISOString(),
            appearanceIcon: comment.appearanceIcon ?? null,
            appearanceColor: comment.appearanceColor ?? null,
          }
        })
      : [],
    activities: includeActivities
      ? (
          interactionFlags.unified
            ? canonicalActivityItems
            : [
                ...activities
                  .filter((activity) => !canonicalActivityBridgeIds.has(activity.id))
                  .map((activity) => ({
                    id: activity.id,
                    activityType: activity.activityType,
                    subject: activity.subject,
                    body: activity.body,
                    occurredAt: activity.occurredAt ? activity.occurredAt.toISOString() : null,
                    dealId: activity.deal ? (typeof activity.deal === 'string' ? activity.deal : activity.deal.id) : null,
                    authorUserId: activity.authorUserId,
                    authorName: activity.authorUserId ? userMap.get(activity.authorUserId)?.name ?? null : null,
                    authorEmail: activity.authorUserId ? userMap.get(activity.authorUserId)?.email ?? null : null,
                    createdAt: activity.createdAt.toISOString(),
                    updatedAt: activity.updatedAt ? activity.updatedAt.toISOString() : activity.createdAt.toISOString(),
                    appearanceIcon: activity.appearanceIcon ?? null,
                    appearanceColor: activity.appearanceColor ?? null,
                  })),
                ...canonicalActivityItems.filter(
                  (activity) =>
                    canonicalInteractions.some(
                      (interaction) =>
                        interaction.id === activity.id &&
                        interaction.source === CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE,
                    ),
                ),
              ].sort((left, right) => {
                const leftTime = new Date(left.occurredAt ?? left.createdAt).getTime()
                const rightTime = new Date(right.occurredAt ?? right.createdAt).getTime()
                if (leftTime === rightTime) return right.id.localeCompare(left.id)
                return rightTime - leftTime
              }).slice(0, 50)
        )
      : [],
    interactions: includeInteractions
      ? canonicalInteractions
      : [],
    deals: includeDeals ? visibleDeals : [],
    todos: includeTodos
      ? (
          interactionFlags.unified
            ? canonicalTodoItems
            : [
                  ...todoLinks
                    .filter((link) => !canonicalTodoBridgeIds.has(link.todoId))
                    .map((link) => {
                      const source = typeof link.todoSource === 'string' && link.todoSource.trim().length > 0 ? link.todoSource : EXAMPLE_TODO_SOURCE
                    const key = `${source}:${link.todoId}`
                    const detail = todoDetails.get(key)
                    return {
                      id: link.id,
                      todoId: link.todoId,
                      todoSource: source,
                      createdAt: link.createdAt.toISOString(),
                      createdByUserId: link.createdByUserId,
                      title: detail?.title ?? null,
                      isDone: detail?.isDone ?? null,
                      priority: detail?.priority ?? null,
                      severity: detail?.severity ?? null,
                      description: detail?.description ?? null,
                      dueAt: detail?.dueAt ?? null,
                      todoOrganizationId: detail?.organizationId ?? null,
                      customValues: detail?.customValues ?? null,
                    }
                  }),
                ...canonicalTodoItems.filter(
                  (todo) =>
                    canonicalInteractions.some(
                      (interaction) =>
                        interaction.id === todo.todoId &&
                        interaction.source === CUSTOMER_INTERACTION_TODO_ADAPTER_SOURCE,
                    ),
                ),
              ].sort((left, right) => {
                const leftTime = new Date(left.createdAt).getTime()
                const rightTime = new Date(right.createdAt).getTime()
                if (leftTime === rightTime) return right.id.localeCompare(left.id)
                return rightTime - leftTime
              }).slice(0, 50)
        )
      : [],
    people: includePeople
      ? relatedPeople.map(({ entity, profile: personProfile, linkedAt }) => ({
          id: entity.id,
          displayName: entity.displayName,
          primaryEmail: entity.primaryEmail ?? null,
          primaryPhone: entity.primaryPhone ?? null,
          status: entity.status ?? null,
          lifecycleStage: entity.lifecycleStage ?? null,
          jobTitle: personProfile?.jobTitle ?? null,
          department: personProfile?.department ?? null,
          createdAt: entity.createdAt.toISOString(),
          organizationId: entity.organizationId,
          source: entity.source ?? null,
          temperature: entity.temperature ?? null,
          linkedAt,
        }))
      : [],
    ...(view.interactions ? { plannedActivitiesPreview } : {}),
    counts,
    kpis: companyKpis,
    viewer: {
      userId: viewerUserId,
      name: viewerUserId ? userMap.get(viewerUserId)?.name ?? null : null,
      email: viewerUserId ? userMap.get(viewerUserId)?.email ?? auth.email ?? null : auth.email ?? null,
    },
  }

  payload.company = await recordAccess.projectRecord(E.customers.customer_entity, payload.company)
  if (payload.profile) {
    const { organizationId: _profileOrgId, ...projectedProfile } = await recordAccess.projectRecord(
      E.customers.customer_company_profile,
      { ...payload.profile, organizationId: profile?.organizationId ?? company.organizationId },
    )
    payload.profile = projectedProfile
  }
  payload.people = await recordAccess.projectRows(E.customers.customer_entity, payload.people)
  payload.interactions = await recordAccess.projectRows(E.customers.customer_interaction, payload.interactions)

  if (cache && cacheKey) {
    try {
      await runWithCacheTenant(cacheTenantId, () =>
        cache.set(cacheKey, { ...payload, profile: payload.profile ? { ...payload.profile, taxId: null } : null }, {
          ttl: COMPANY_DETAIL_CACHE_TTL_MS,
          tags: buildCompanyDetailCacheTags(cacheTenantId, companyScope.organizationId),
        }),
      )
    } catch (err) {
      logger.warn('Failed to set company detail cache', { component: 'companies', err })
    }
  }

  return respond(payload)
}

const companyDetailQuerySchema = z.object({
  include: z
    .string()
    .optional()
    .describe('Comma-separated list of relations to include (addresses, comments, activities, interactions, deals, todos, people).'),
}).passthrough()

const dealBreakdownSchema = z.object({
  totals: z.array(moneyInputSchema),
  missingCurrencyCount: z.number().int().nonnegative(),
})

const companyDetailResponseSchema = z.object({
  kpis: z.object({
    activeDealsCount: z.number().int().optional(),
    activeDealsValue: z.number().nullable().optional(),
    dealCurrency: z.string().nullable().optional(),
    activeDealsBreakdown: dealBreakdownSchema.optional(),
    completedDealsCount: z.number().int().optional(),
    ltvValue: z.number().nullable().optional(),
    ltvCurrency: z.string().nullable().optional(),
    ltvBreakdown: dealBreakdownSchema.optional(),
  }).passthrough().optional(),
  interactionMode: z.enum(['canonical', 'legacy']),
  parentCompanyId: z.string().uuid().nullable(),
  parentCompany: companyRefSchema.nullable(),
  company: z.object({
    id: z.string().uuid(),
    lastContactedAt: lastContactedAtSchema,
    displayName: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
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
    primaryEmail: z.string().nullable().optional(),
    primaryPhone: z.string().nullable().optional(),
    status: z.string().nullable().optional(),
    lifecycleStage: z.string().nullable().optional(),
    relationshipHealth: z.string().nullable().optional(),
    relationshipType: z.array(z.string()),
    source: z.string().nullable().optional(),
    nextInteractionAt: z.string().nullable().optional(),
    nextInteractionName: z.string().nullable().optional(),
    nextInteractionRefId: z.string().nullable().optional(),
    nextInteractionIcon: z.string().nullable().optional(),
    nextInteractionColor: z.string().nullable().optional(),
    organizationId: z.string().uuid().nullable().optional(),
    tenantId: z.string().uuid().nullable().optional(),
    isActive: z.boolean().optional(),
    temperature: z.string().nullable().optional(),
    renewalQuarter: z.string().nullable().optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
  profile: z
    .object({
      id: z.string().uuid(),
      legalName: z.string().nullable().optional(),
      brandName: z.string().nullable().optional(),
      domain: z.string().nullable().optional(),
      websiteUrl: z.string().nullable().optional(),
      industry: z.string().nullable().optional(),
      sizeBucket: z.string().nullable().optional(),
      annualRevenue: z.number().nullable().optional(),
      taxId: z.string().nullable().optional(),
      parentCompanyId: z.string().uuid().nullable().optional(),
    })
    .nullable(),
  customFields: z.record(z.string(), z.unknown()),
  tags: z.array(
    z.object({
      id: z.string().uuid(),
      label: z.string(),
      color: z.string().nullable().optional(),
    }),
  ),
  addresses: z.array(
    z.object({
      id: z.string().uuid(),
      name: z.string().nullable().optional(),
      recipientName: z.string().nullable().optional(),
      phone: z.string().nullable().optional(),
      purpose: z.string().nullable().optional(),
      addressLine1: z.string().nullable().optional(),
      addressLine2: z.string().nullable().optional(),
      buildingNumber: z.string().nullable().optional(),
      flatNumber: z.string().nullable().optional(),
      city: z.string().nullable().optional(),
      region: z.string().nullable().optional(),
      postalCode: z.string().nullable().optional(),
      country: z.string().nullable().optional(),
      latitude: z.number().nullable().optional(),
      longitude: z.number().nullable().optional(),
      isPrimary: z.boolean().nullable().optional(),
      createdAt: z.string(),
    }),
  ),
  comments: z.array(
    z.object({
      id: z.string().uuid(),
      body: z.string().nullable().optional(),
      authorUserId: z.string().uuid().nullable().optional(),
      authorName: z.string().nullable().optional(),
      authorEmail: z.string().nullable().optional(),
      dealId: z.string().uuid().nullable().optional(),
      createdAt: z.string(),
      appearanceIcon: z.string().nullable().optional(),
      appearanceColor: z.string().nullable().optional(),
    }),
  ),
  activities: z.array(
    z.object({
      id: z.string().uuid(),
      activityType: z.string(),
      subject: z.string().nullable().optional(),
      body: z.string().nullable().optional(),
      bodyFormat: interactionBodyFormatSchema.nullish(),
      occurredAt: z.string().nullable().optional(),
      dealId: z.string().uuid().nullable().optional(),
      authorUserId: z.string().uuid().nullable().optional(),
      authorName: z.string().nullable().optional(),
      authorEmail: z.string().nullable().optional(),
      createdAt: z.string(),
      updatedAt: z.string().nullable().optional(),
      appearanceIcon: z.string().nullable().optional(),
      appearanceColor: z.string().nullable().optional(),
    }),
  ),
  interactions: z.array(
    z.object({
      id: z.string().uuid(),
      entityId: z.string().uuid().nullable().optional(),
      interactionType: z.string(),
      title: z.string().nullable().optional(),
      body: z.string().nullable().optional(),
      bodyFormat: interactionBodyFormatSchema.nullish(),
      status: z.string(),
      scheduledAt: z.string().nullable().optional(),
      occurredAt: z.string().nullable().optional(),
      priority: z.number().nullable().optional(),
      authorUserId: z.string().uuid().nullable().optional(),
      ownerUserId: z.string().uuid().nullable().optional(),
      dealId: z.string().uuid().nullable().optional(),
      organizationId: z.string().uuid().nullable().optional(),
      tenantId: z.string().uuid().nullable().optional(),
      authorName: z.string().nullable().optional(),
      authorEmail: z.string().nullable().optional(),
      dealTitle: z.string().nullable().optional(),
      customValues: z.record(z.string(), z.unknown()).nullable().optional(),
      appearanceIcon: z.string().nullable().optional(),
      appearanceColor: z.string().nullable().optional(),
      source: z.string().nullable().optional(),
      _integrations: z.record(z.string(), z.unknown()).optional(),
      createdAt: z.string(),
      updatedAt: z.string(),
    }),
  ),
  deals: z.array(
    z.object({
      id: z.string().uuid(),
      title: z.string().nullable().optional(),
      status: z.string().nullable().optional(),
      closureOutcome: z.enum(['won', 'lost']).nullable().optional(),
      closedAt: z.string().datetime().nullable().optional(),
      pipelineStage: z.string().nullable().optional(),
      valueAmount: z.number().nullable().optional(),
      valueCurrency: z.string().nullable().optional(),
      probability: z.number().nullable().optional(),
      expectedCloseAt: z.string().nullable().optional(),
      ownerUserId: z.string().uuid().nullable().optional(),
      source: z.string().nullable().optional(),
      createdAt: z.string(),
      updatedAt: z.string(),
    }),
  ),
  todos: z.array(
    z.object({
      id: z.string().uuid(),
      todoId: z.string().uuid(),
      todoSource: z.string(),
      createdAt: z.string(),
      createdByUserId: z.string().uuid().nullable().optional(),
      title: z.string().nullable().optional(),
      isDone: z.boolean().nullable().optional(),
      priority: z.number().nullable().optional(),
      severity: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
      dueAt: z.string().nullable().optional(),
      todoOrganizationId: z.string().uuid().nullable().optional(),
      customValues: z.record(z.string(), z.unknown()).nullable().optional(),
    }),
  ),
  people: z.array(
    z.object({
      id: z.string().uuid(),
      displayName: z.string().nullable().optional(),
      primaryEmail: z.string().nullable().optional(),
      primaryPhone: z.string().nullable().optional(),
      status: z.string().nullable().optional(),
      lifecycleStage: z.string().nullable().optional(),
      jobTitle: z.string().nullable().optional(),
      department: z.string().nullable().optional(),
      createdAt: z.string(),
      organizationId: z.string().uuid().nullable().optional(),
      source: z.string().nullable().optional(),
      temperature: z.string().nullable().optional(),
      linkedAt: z.string().nullable().optional(),
    }),
  ),
  viewer: z.object({
    userId: z.string().uuid().nullable(),
    name: z.string().nullable(),
    email: z.string().nullable(),
  }),
})

const companyDetailErrorSchema = z.object({
  error: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  summary: 'Fetch company detail',
  methods: {
    GET: {
      summary: 'Fetch company with related data',
      description: 'Returns a company customer record with optional related resources such as addresses, comments, activities, interactions, deals, todos, and linked people. Related data is subject to the caller’s view permissions.',
      query: companyDetailQuerySchema,
      responses: [
        { status: 200, description: 'Company detail payload', schema: companyDetailResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid identifier', schema: companyDetailErrorSchema },
        { status: 401, description: 'Unauthorized', schema: companyDetailErrorSchema },
        { status: 403, description: 'Forbidden — caller lacks the required feature', schema: companyDetailErrorSchema },
        { status: 404, description: 'Company not found, or its organization is not in the caller’s scope', schema: companyDetailErrorSchema },
        lastContactedDetailUnavailableError,
      ],
    },
  },
}
