import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveCustomerDetailView } from '../../../lib/detailViewAccess'
import { composeCustomerDetailResponse } from '../../../lib/interactionRecencyHttp'
import { lastContactedAtSchema, lastContactedDetailUnavailableError } from '../../openapi'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  CustomerEntity,
  CustomerPersonProfile,
  CustomerAddress,
  CustomerComment,
  CustomerActivity,
  CustomerTagAssignment,
  CustomerTag,
  CustomerLabelAssignment,
  CustomerLabel,
  CustomerDealPersonLink,
  CustomerDeal,
  CustomerTodoLink,
  CustomerInteraction,
} from '../../../data/entities'
import { interactionBodyFormatSchema } from '../../../data/validators'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { loadCustomFieldValues } from '@open-mercato/shared/lib/crud/custom-fields'
import { E } from '#generated/entities.ids.generated'
import { mergePersonCustomFieldValues, resolvePersonCustomFieldRouting } from '../../../lib/customFieldRouting'
import { isOpenInteractionStatus, TERMINAL_INTERACTION_STATUS_LIST } from '../../../lib/interactionStatus'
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
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { findWithDecryption, findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { parseBooleanFromUnknown, parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { countReadableInteractions, countReadablePersonDeals } from '../../../lib/readableCounts'
import { denyCustomerDetailReadAsNotFound } from '../../../lib/detailReadAccess'
import { loadPersonCompanyLinks, summarizePersonCompanies } from '../../../lib/personCompanies'
import { normalizeCustomerDetailCustomFields } from '../../detailCustomFields'
import { buildEmailVisibilityMikroFilter } from '../../../lib/visibilityFilter'
import { listGrantsForViewerOnPerson, listSharedChannelIds } from '../../../lib/conversationShares'
import { resolveCustomerDetailTenantScope } from '../../../lib/detailTenantScope'
import { runWithCacheTenant } from '@open-mercato/cache'
import { isCrudCacheEnabled, resolveCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { buildPersonDetailCacheTags } from '../../../lib/personDetailCacheTags'
import { normalizeCreatorDisplayName } from '../../../lib/creatorName'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import type { AccessSubject } from '@open-mercato/shared/lib/access/types'

const logger = createLogger('customers')

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.people.view'] },
}

const paramsSchema = z.object({
  id: z.string().uuid(),
})

// Person detail is one of the heaviest custom GETs (decryption sweeps across
// addresses, tags, labels, interactions, custom fields, plus per-link query
// engine enrichment). Mirror the gated get-then-set cache from the roles list
// (#3143) so a hit skips every sweep below. Writes flow through the customers
// command bus, which already flushes the matching crud:<resourceKind> collection
// tags post-commit — these set tags reuse the exact same shapes (see
// invalidateCrudCache), so no new invalidation wiring is needed (#3663).
// The resource ids below are canonicalized with canonicalizeResourceTag (just
// like invalidateCrudCache does via expandResourceAliases) before building the
// collection tags, so camelCase ids (tagAssignment, labelAssignment,
// personCompanyLink) produce the SAME tag the command bus deletes on
// write/undo/redo — otherwise the cache would never be invalidated for them.
const PERSON_DETAIL_TTL_MS = 60_000

function buildPersonDetailCacheKey(params: {
  personId: string
  tenantId: string | null
  organizationId: string | null
  callerId: string | null
  selectedOrganizationId: string | null
  scopedOrganizationIds: string[]
  interactionMode: 'canonical' | 'legacy'
  includeTokens: string[]
  cacheAccess: string
  canViewCompanies: boolean
}): string {
  const include = [...params.includeTokens].sort((a, b) => a.localeCompare(b)).join('|') || 'none'
  const scoped = [...params.scopedOrganizationIds].sort((a, b) => a.localeCompare(b)).join('|') || 'null'
  return [
    'customers:person-detail:v2',
    params.personId,
    `tenant=${params.tenantId ?? 'null'}`,
    `org=${params.organizationId ?? 'null'}`,
    `caller=${params.callerId ?? 'null'}`,
    `selOrg=${params.selectedOrganizationId ?? 'null'}`,
    `scope=${scoped}`,
    `mode=${params.interactionMode}`,
    `include=${include}`,
    `view=${params.cacheAccess}`,
    `companies=${params.canViewCompanies}`,
  ].join(':')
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
    .filter(
      (tag: { id: string; label: string; color: string | null } | null): tag is {
        id: string
        label: string
        color: string | null
      } => tag !== null,
    )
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

type RouteProfilerMark = { label: string; time: bigint; extra?: Record<string, unknown> }
type RouteProfiler = { enabled: boolean; mark: (label: string, extra?: Record<string, unknown>) => void; end: (extra?: Record<string, unknown>) => void }

function normalizeProfilerTokens(input: string | null | undefined): string[] {
  if (!input) return []
  return input
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token.length > 0)
}

function profilerMatches(scope: string, tokens: string[]): boolean {
  if (!tokens.length) return false
  const lower = scope.toLowerCase()
  return tokens.some((token) => {
    if (token === '*' || token === 'all' || parseBooleanToken(token) === true) return true
    if (token.endsWith('*')) {
      const prefix = token.slice(0, -1)
      return prefix.length === 0 ? true : lower.startsWith(prefix)
    }
    return token === lower
  })
}

function isRouteProfilingEnabled(scope: string): boolean {
  const candidates = [
    process.env.OM_CRUD_PROFILE,
    process.env.NEXT_PUBLIC_OM_CRUD_PROFILE,
    process.env.OM_ROUTE_PROFILE,
    process.env.NEXT_PUBLIC_OM_ROUTE_PROFILE,
  ]
  for (const raw of candidates) {
    if (!raw) continue
    const tokens = normalizeProfilerTokens(raw)
    if (profilerMatches(scope, tokens)) return true
  }
  return false
}

function createRouteProfiler(scope: string): RouteProfiler {
  if (!isRouteProfilingEnabled(scope)) {
    return { enabled: false, mark: () => {}, end: () => {} }
  }
  const marks: RouteProfilerMark[] = [{ label: 'start', time: process.hrtime.bigint() }]
  const round = (value: number) => Math.round(value * 1000) / 1000
  return {
    enabled: true,
    mark(label, extra) {
      marks.push({ label, time: process.hrtime.bigint(), extra })
    },
    end(extra) {
      marks.push({ label: 'end', time: process.hrtime.bigint(), extra })
      const segments: Array<{ step: string; durationMs: number; extra?: Record<string, unknown> }> = []
      for (let idx = 1; idx < marks.length; idx += 1) {
        const current = marks[idx]
        const previous = marks[idx - 1]
        if (current.label === 'end') continue
        const durationMs = Number(current.time - previous.time) / 1_000_000
        segments.push({
          step: current.label,
          durationMs: round(durationMs),
          ...(current.extra ? { extra: current.extra } : {}),
        })
      }
      const totalNs = marks[marks.length - 1].time - marks[0].time
      const payload: Record<string, unknown> = {
        scope,
        totalMs: round(Number(totalNs) / 1_000_000),
        steps: segments,
      }
      const tail = marks[marks.length - 1]
      if (tail.extra && Object.keys(tail.extra).length > 0) payload.meta = tail.extra
      else if (extra && Object.keys(extra).length > 0) payload.meta = extra
      try {
        logger.info('route:profile', { payload })
      } catch {
        // ignore logging failures
      }
    },
  }
}

async function resolveTodoDetails(
  queryEngine: QueryEngine,
  links: CustomerTodoLink[],
  tenantId: string | null,
  organizationIds: Array<string | null>,
  profiler?: RouteProfiler,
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

  profiler?.mark('todo_links_grouped', { sourceCount: idsBySource.size, linkCount: links.length })

  for (const [source, idSet] of idsBySource.entries()) {
    const ids = Array.from(idSet)
    if (!ids.length) continue
    profiler?.mark('todo_query_start', { source, count: ids.length })
    try {
      const result = await queryEngine.query<Record<string, unknown>>(source as EntityId, {
        tenantId,
        organizationIds: scopedOrgIds.length > 0 ? scopedOrgIds : undefined,
        filters: { id: { $in: ids } },
        includeCustomFields: ['priority', 'due_at', 'severity', 'description'],
        page: { page: 1, pageSize: Math.max(ids.length, 1) },
        ...(accessSubject ? { accessSubject } : {}),
      })
      const itemCount = Array.isArray(result.items) ? result.items.length : 0
      profiler?.mark('todo_query_complete', { source, itemCount })
      let enriched = 0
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
            readCustomField(record, 'severity'),
          ]
          for (const candidate of candidates) {
            if (typeof candidate === 'string') {
              const trimmed = candidate.trim()
              if (trimmed.length) return trimmed
            }
          }
          return null
        })()
        const descriptionValue = (() => {
          const candidates = [
            record.description,
            record['cf:description'],
            record['cf_description'],
            readCustomField(record, 'description'),
          ]
          for (const candidate of candidates) {
            if (typeof candidate === 'string') {
              const trimmed = candidate.trim()
              if (trimmed.length) return trimmed
            }
          }
          return null
        })()
        const dueAt = (() => {
          const candidates = [
            record.due_at,
            record.dueAt,
            record['cf:due_at'],
            record['cf_due_at'],
            readCustomField(record, 'due_at'),
            readCustomField(record, 'dueAt'),
          ]
          for (const candidate of candidates) {
            const parsed = parseDateValue(candidate)
            if (parsed) return parsed
          }
          return null
        })()
        const organizationId = typeof record.organization_id === 'string' && record.organization_id.trim().length > 0
          ? record.organization_id
          : (typeof record.organizationId === 'string' && record.organizationId.trim().length > 0 ? record.organizationId : null)
        const customValues: Record<string, unknown> = {}
        const assignCustomValue = (key: unknown, value: unknown) => {
          if (typeof key !== 'string') return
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
        enriched += 1
      }
      profiler?.mark('todo_items_processed', { source, enriched })
    } catch (err) {
      profiler?.mark('todo_query_failed', { source, error: err instanceof Error ? err.message : String(err) })
      logger.warn('customers.people.detail: failed to resolve todos', { source, err })
    }
  }

  profiler?.mark('todo_details_ready', { enrichedCount: details.size })
  return details
}

export async function GET(_req: Request, ctx: { params?: { id?: string } }) {
  const profiler = createRouteProfiler('customers.people.detail')
  profiler.mark('request_received')

  let statusCode = 500
  let profileMeta: Record<string, unknown> | undefined
  let addresses: CustomerAddress[] = []
  let comments: CustomerComment[] = []
  let activities: CustomerActivity[] = []
  let todoLinks: CustomerTodoLink[] = []
  let todoDetails = new Map<string, TodoDetail>()
  let deals: CustomerDeal[] = []
  let tagAssignments: CustomerTagAssignment[] = []
  let userMap = new Map<string, { name: string | null; email: string | null; deletedAt: Date | string | null }>()
  let customFields: Record<string, unknown> = {}
  let viewerUserId: string | null = null
  let profile: CustomerPersonProfile | null = null
  let companies: Array<{ linkId: string | null; companyId: string; displayName: string; isPrimary: boolean; synthetic?: boolean }> = []

  try {
    const parse = paramsSchema.safeParse({ id: ctx.params?.id })
    if (!parse.success) {
      statusCode = 400
      profileMeta = { reason: 'invalid_person_id' }
      return NextResponse.json({ error: 'Invalid person id' }, { status: 400 })
    }
    profiler.mark('params_resolved', { id: parse.data.id })

    const auth = await getAuthFromRequest(_req)
    if (!auth) {
      profiler.mark('auth_missing')
      statusCode = 401
      profileMeta = { reason: 'unauthorized' }
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    profiler.mark('auth_resolved', {
      tenantId: auth.tenantId ?? null,
      organizationId: auth.orgId ?? null,
      userId: auth.sub ?? null,
      isApiKey: !!auth.isApiKey,
    })
    viewerUserId = auth.isApiKey ? null : auth.sub ?? null

    const container = await createRequestContainer()
    profiler.mark('container_resolved')

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: _req })
    const interactionFlags = await resolveCustomerInteractionFeatureFlags(container, scope?.tenantId ?? auth.tenantId)
    const interactionMode = interactionFlags.unified ? 'canonical' : 'legacy'
    profiler.mark('scope_resolved', {
      scopedOrganizations: Array.isArray(scope?.filterIds) ? scope.filterIds.length : 0,
    })
    const em = (container.resolve('em') as EntityManager)

    const tenantScope = resolveCustomerDetailTenantScope(parse.data.id, 'person', auth)
    if (!tenantScope.allowed) {
      statusCode = 404
      profileMeta = { reason: 'person_tenant_mismatch' }
      return notFound('Person not found')
    }

    // An explicitly empty organization scope is deny-all: the caller can see no
    // organization, so every person is not-found. Answering here keeps the #5504
    // existence-oracle collapse intact (a foreign-org id and a non-existent id
    // stay indistinguishable) and keeps the deny from escaping as an unhandled
    // throw — this handler re-raises, so a thrown 403 would surface as a 500.
    if (isExplicitlyEmptyOrganizationScope(scope)) {
      statusCode = 404
      profileMeta = { reason: 'organization_scope_empty' }
      return notFound('Person not found')
    }

    const person = await findOneWithDecryption(
      em,
      CustomerEntity,
      tenantScope.where,
      {},
      {
        tenantId: scope?.tenantId ?? auth.tenantId ?? null,
        organizationId: (scope?.selectedId ?? auth.orgId) ?? null,
      },
    )
    profiler.mark('person_loaded', { found: !!person })
    if (!person) {
      statusCode = 404
      profileMeta = { reason: 'person_not_found' }
      return notFound('Person not found')
    }

    // Existence oracle (issue #5504): a caller who holds customers.people.view
    // but whose scope excludes the record's organization must get the SAME
    // response as for a non-existent id, so 403-when-present / 404-when-absent
    // collapses to a uniform 404 not-found. The dispatcher already returns a
    // uniform 403 for callers who lack the feature entirely.
    const organizationReadDenied = denyCustomerDetailReadAsNotFound(
      { scope, auth, organizationId: person.organizationId },
      'Person not found',
    )
    if (organizationReadDenied) {
      statusCode = 404
      profileMeta = { reason: 'organization_not_in_scope' }
      return organizationReadDenied
    }

    const recordAccess = resolveRouteRecordReadGuard(container, { request: _req, auth })
    if (!(await recordAccess.canRead(E.customers.customer_entity, person.id))) {
      statusCode = 404
      profileMeta = { reason: 'record_access_denied' }
      return notFound('Person not found')
    }

    // Gated get-then-set cache. Key on the resolved person plus the effective
    // RBAC scope (caller identity, selected/visible orgs) and the payload-shaping
    // inputs (interaction mode + include set). The lookup sits before the
    // expensive sweeps below so a hit returns without touching the DB.
    const personDetailTenantId = person.tenantId ?? auth.tenantId ?? null
    const personDetailOrganizationId = person.organizationId ?? null
    const rbac = container.resolve<RbacService>('rbacService')
    const personDetailScope = { tenantId: personDetailTenantId, organizationId: personDetailOrganizationId }
    const canViewCompanies = await rbac.userHasAllFeatures(
      auth.sub,
      ['customers.companies.view'],
      personDetailScope,
    )
    const { view, include, cacheAccess } = await resolveCustomerDetailView(
      rbac, auth.sub, personDetailScope, _req,
    )
    profiler.mark('includes_parsed', { include: Array.from(include) })
    const includeActivities = include.has('activities')
    const includeAddresses = include.has('addresses')
    const includeComments = include.has('comments')
    const includeDeals = include.has('deals')
    const includeInteractions = include.has('interactions')
    const includeTodos = include.has('todos')
    const plannedPreviewLimit = 5
    const respond = (payload: Record<string, unknown>) => composeCustomerDetailResponse(payload, 'person', {
      request: _req, auth, container, em,
      record: { id: person.id, organizationId: person.organizationId, tenantId: personDetailTenantId },
      enrichment: { auth, container, em, tenantId: personDetailTenantId, organizationId: personDetailOrganizationId },
    })
    const personDetailCache = isCrudCacheEnabled() && !recordAccess.isActive ? resolveCrudCache(container) : null
    const personDetailCacheKey = personDetailCache
      ? buildPersonDetailCacheKey({
          personId: person.id,
          tenantId: personDetailTenantId,
          organizationId: personDetailOrganizationId,
          callerId: auth.sub ?? null,
          selectedOrganizationId: (scope?.selectedId ?? auth.orgId) ?? null,
          scopedOrganizationIds: Array.isArray(scope?.filterIds) ? scope.filterIds : [],
          interactionMode,
          includeTokens: Array.from(include),
          cacheAccess,
          canViewCompanies,
        })
      : null
    const personDetailCacheTags = personDetailCache
      ? buildPersonDetailCacheTags(personDetailTenantId, personDetailOrganizationId)
      : []

    if (personDetailCache && personDetailCacheKey) {
      const cached = await runWithCacheTenant(personDetailTenantId, () => personDetailCache.get(personDetailCacheKey))
      if (cached) {
        const response = await respond(cached as Record<string, unknown>)
        statusCode = response.status
        profileMeta = { cacheHit: true, include: Array.from(include), interactionMode }
        profiler.mark('cache_hit')
        return response
      }
    }

    const [profileResult, personCompanyLinks] = await Promise.all([
      findOneWithDecryption(
        em,
        CustomerPersonProfile,
        { entity: person },
        canViewCompanies ? { populate: ['company'] } : {},
        { tenantId: personDetailTenantId, organizationId: person.organizationId ?? auth.orgId ?? null },
      ),
      canViewCompanies ? loadPersonCompanyLinks(em, person) : [],
    ])
    profile = profileResult
    profiler.mark('profile_loaded', { found: !!profile })
    companies = canViewCompanies
      ? await recordAccess.filterRows(
          E.customers.customer_entity,
          summarizePersonCompanies(profile, personCompanyLinks),
          (entry) => entry.companyId,
        )
      : []

    // Per-user email privacy (CRM email integration spec, "Layer 1 — DB filter"):
    // exclude private email interactions owned by other users from every read
    // path that returns customer_interactions. Non-email rows, shared emails, and
    // legacy null-visibility rows pass through. v1 is strict owner-only: there is
    // NO admin bypass — the filter ignores caller features, and
    // `customers.email.view_private` is reserved (inert) for v2 oversight.
    // Conversation shares that widen this viewer's access to THIS person's email.
    const emailShareScope = {
      tenantId: person.tenantId ?? auth.tenantId ?? null,
      organizationId: person.organizationId ?? auth.orgId ?? null,
    } as never
    const [sharedConversations, sharedChannelIds] = await Promise.all([
      listGrantsForViewerOnPerson(em, emailShareScope, viewerUserId, person.id),
      listSharedChannelIds(em, emailShareScope, viewerUserId),
    ])

    const emailVisibilityFilter = buildEmailVisibilityMikroFilter({
      currentUserId: viewerUserId,
      userFeatures: undefined,
      sharedConversations,
      sharedChannelIds,
    })

    const personScope = { tenantId: person.tenantId ?? auth.tenantId ?? null, organizationId: person.organizationId ?? auth.orgId ?? null }
    const shouldLoadCanonicalInteractions = includeInteractions || includeActivities || includeTodos

    // Audited for #3386 rollout (P3): every findWithDecryption call in this
    // block and in the activities/todoLinks fetches below sorts only on
    // non-encrypted system columns (isPrimary, createdAt, occurredAt,
    // scheduledAt). Each fetch is bounded by entity scope (one person) plus
    // an explicit limit, so neither the paginated-list hazard (#3278) nor the
    // two-phase encrypted-sort migration apply here.
    //
    // These reads only depend on the resolved person + scope + email visibility
    // filter, so dispatch them together to avoid a server-side request waterfall
    // before the detail surface can render (issue #3203).
    const [
      addressesResult,
      tagAssignmentsResult,
      labelAssignments,
      commentsResult,
      loadedInteractionRows,
    ] = await Promise.all([
      includeAddresses
        ? findWithDecryption(em, CustomerAddress, { entity: person.id }, { orderBy: { isPrimary: 'desc', createdAt: 'desc' } }, personScope)
        : Promise.resolve<CustomerAddress[]>([]),
      findWithDecryption(em, CustomerTagAssignment, { entity: person.id }, { populate: ['tag'] }, personScope),
      findWithDecryption(em, CustomerLabelAssignment, { entity: person.id }, { populate: ['label'] }, personScope),
      includeComments
        ? findWithDecryption(em, CustomerComment, { entity: person.id }, { orderBy: { createdAt: 'desc' }, limit: 50 }, personScope)
        : Promise.resolve<CustomerComment[]>([]),
      shouldLoadCanonicalInteractions
        ? findWithDecryption(
            em,
            CustomerInteraction,
            interactionFlags.unified
              ? { entity: person.id, deletedAt: null, ...emailVisibilityFilter }
              : { entity: person.id, ...emailVisibilityFilter },
            { orderBy: { scheduledAt: 'asc', createdAt: 'desc' }, limit: 100 },
            personScope,
          )
        : Promise.resolve<CustomerInteraction[]>([]),
    ])
    const [filteredComments, canonicalInteractionRows] = await Promise.all([
      recordAccess.filterRows(
        E.customers.customer_comment,
        commentsResult,
        (comment) => comment.id,
      ),
      recordAccess.filterRows(
        E.customers.customer_interaction,
        loadedInteractionRows,
        (interaction) => interaction.id,
      ),
    ])
    addresses = addressesResult
    tagAssignments = tagAssignmentsResult
    comments = filteredComments
    profiler.mark('addresses_loaded', { count: addresses.length })
    profiler.mark('tags_loaded', { count: tagAssignments.length })
    profiler.mark('labels_loaded', { count: labelAssignments.length })
    profiler.mark('comments_loaded', { count: comments.length })
    profiler.mark('canonical_interactions_loaded', { count: canonicalInteractionRows.length })
    const canonicalActiveInteractions = canonicalInteractionRows.filter((interaction) => !interaction.deletedAt)
    const canonicalInteractions = shouldLoadCanonicalInteractions
      ? await hydrateCanonicalInteractions({
          em,
          container,
          auth,
          selectedOrganizationId: (scope?.selectedId ?? auth.orgId) ?? null,
          interactions: canonicalActiveInteractions,
          enrich: includeInteractions,
        })
      : []
    profiler.mark('canonical_interactions_hydrated', { count: canonicalInteractions.length })

    const plannedPreviewInteractions = !view.interactions
      ? []
      : shouldLoadCanonicalInteractions
        ? (() => {
            const sorted = [...canonicalInteractions]
              .filter((interaction) => isOpenInteractionStatus(interaction.status) && interaction.interactionType !== 'task')
              .sort((left, right) => {
                const leftTime = new Date(left.scheduledAt ?? left.createdAt).getTime()
                const rightTime = new Date(right.scheduledAt ?? right.createdAt).getTime()
                if (leftTime === rightTime) return left.id.localeCompare(right.id)
                return leftTime - rightTime
              })
            return sorted.slice(0, plannedPreviewLimit)
          })()
        : await hydrateCanonicalInteractions({
            em,
            container,
            auth,
            selectedOrganizationId: (scope?.selectedId ?? auth.orgId) ?? null,
            interactions: await recordAccess.filterRows(E.customers.customer_interaction, await findWithDecryption(
              em,
              CustomerInteraction,
              {
                entity: person.id,
                organizationId: person.organizationId,
                tenantId: person.tenantId,
                deletedAt: null,
                status: { $nin: [...TERMINAL_INTERACTION_STATUS_LIST] },
                interactionType: { $ne: 'task' },
                ...emailVisibilityFilter,
              },
              { orderBy: { scheduledAt: 'ASC', createdAt: 'ASC' }, limit: plannedPreviewLimit },
              { tenantId: person.tenantId ?? auth.tenantId ?? null, organizationId: person.organizationId ?? auth.orgId ?? null },
            ), (interaction) => interaction.id),
            enrich: true,
          })

    if (includeActivities && !interactionFlags.unified) {
      activities = await recordAccess.filterRows(
        E.customers.customer_activity,
        await findWithDecryption(em, CustomerActivity, { entity: person.id }, { orderBy: { occurredAt: 'desc', createdAt: 'desc' }, limit: 50 }, { tenantId: person.tenantId ?? auth.tenantId ?? null, organizationId: person.organizationId ?? auth.orgId ?? null }),
        (activity) => activity.id,
      )
      profiler.mark('activities_loaded', { count: activities.length })
    }

    if (includeInteractions) {
      profiler.mark('interactions_loaded', { count: canonicalInteractions.length })
    }

    if (includeTodos && !interactionFlags.unified) {
      todoLinks = await findWithDecryption(em, CustomerTodoLink, { entity: person.id }, { orderBy: { createdAt: 'desc' }, limit: 50 }, { tenantId: person.tenantId ?? auth.tenantId ?? null, organizationId: person.organizationId ?? auth.orgId ?? null })
      profiler.mark('todo_links_loaded', { count: todoLinks.length })
      if (todoLinks.length) {
        const queryEngine = (container.resolve('queryEngine') as QueryEngine)
        try {
          todoDetails = await resolveTodoDetails(
            queryEngine,
            todoLinks,
            person.tenantId ?? auth.tenantId ?? null,
            [person.organizationId ?? null, ...(scope?.filterIds ?? [])],
            profiler,
            recordAccess.subject,
          )
        } catch (err) {
          logger.warn('customers.people.detail: failed to enrich todo links', { err })
        }
        profiler.mark('todo_details_enriched', { count: todoDetails.size, links: todoLinks.length })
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
    if (person.createdByUserId) authorIds.add(person.createdByUserId)

    if (authorIds.size) {
      const users = await findWithDecryption(em, User, {
        id: { $in: Array.from(authorIds) },
        tenantId: person.tenantId,
      }, {}, { tenantId: person.tenantId, organizationId: person.organizationId })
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
      profiler.mark('authors_loaded', { count: userMap.size })
    }

    if (includeDeals) {
      const dealLinks = await findWithDecryption(
        em,
        CustomerDealPersonLink,
        { person: person.id },
        { populate: ['deal'] },
        { tenantId: person.tenantId ?? auth.tenantId ?? null, organizationId: person.organizationId ?? auth.orgId ?? null },
      )
      deals = await recordAccess.filterRows(
        E.customers.customer_deal,
        dealLinks
          .map((link) => (link.deal as CustomerDeal | string | null) ?? null)
          .filter((deal): deal is CustomerDeal => !!deal && typeof deal !== 'string' && !deal.deletedAt),
        (deal) => deal.id,
      )
      profiler.mark('deals_loaded', { count: deals.length })
    }

    // Entity custom fields, profile custom fields, and the routing lookup do not
    // depend on each other (profileId is already resolved above), so load them in
    // parallel instead of three sequential awaits (issue #3203).
    const profileId = profile?.id ?? null
    const [entityCustomFieldValues, profileCustomFieldValues, routing] = await Promise.all([
      loadCustomFieldValues({
        em,
        entityId: E.customers.customer_entity,
        recordIds: [person.id],
        tenantIdByRecord: { [person.id]: person.tenantId ?? null },
        organizationIdByRecord: { [person.id]: person.organizationId ?? null },
        tenantFallbacks: [
          person.tenantId ?? auth.tenantId ?? null,
        ].filter((v): v is string => !!v),
      }),
      profileId
        ? loadCustomFieldValues({
            em,
            entityId: E.customers.customer_person_profile,
            recordIds: [profileId],
            tenantIdByRecord: { [profileId]: profile?.tenantId ?? null },
            organizationIdByRecord: { [profileId]: profile?.organizationId ?? null },
            tenantFallbacks: [
              profile?.tenantId ?? person.tenantId ?? auth.tenantId ?? null,
            ].filter((v): v is string => !!v),
          })
        : Promise.resolve<Record<string, Record<string, unknown>>>({}),
      resolvePersonCustomFieldRouting(em, person.tenantId ?? null, person.organizationId ?? null),
    ])
    profiler.mark('entity_custom_fields_loaded', { keys: Object.keys(entityCustomFieldValues?.[person.id] ?? {}).length })
    if (profileId) {
      profiler.mark('profile_custom_fields_loaded', { keys: Object.keys(profileCustomFieldValues?.[profileId] ?? {}).length })
    }
    profiler.mark('custom_field_routing_resolved', { keys: routing.size })
    customFields = normalizeCustomerDetailCustomFields(
      mergePersonCustomFieldValues(
        routing,
        entityCustomFieldValues?.[person.id] ?? {},
        profileId ? profileCustomFieldValues?.[profileId] ?? {} : {},
      ),
    )
    profiler.mark('custom_fields_merged', { keys: Object.keys(customFields).length })

    const viewerUserIdFinal = viewerUserId
    // The count fields are independent of each other; dispatch them together so
    // the response counts object is assembled in one round of parallel queries
    // instead of an inline await waterfall (issue #3203).
    const [
      commentsCount,
      activitiesCount,
      interactionsCount,
      todosCount,
      addressesCount,
      dealsCount,
    ] = await Promise.all([
      view.activities && !includeComments
        ? (recordAccess.isActive
            ? em.find(
                CustomerComment,
                {
                  entity: person.id,
                  organizationId: person.organizationId,
                  tenantId: person.tenantId,
                },
                { fields: ['id'] },
              ).then((rows) =>
                recordAccess.filterIds(E.customers.customer_comment, rows.map((row) => row.id)).then((ids) => ids.length),
              )
            : em.count(CustomerComment, {
                entity: person.id,
                organizationId: person.organizationId,
                tenantId: person.tenantId,
              }))
        : comments.length,
      view.activities ? countReadableInteractions(em, recordAccess, {
        entity: person.id,
        organizationId: person.organizationId,
        tenantId: person.tenantId,
        deletedAt: null,
        interactionType: { $ne: 'task' },
        ...emailVisibilityFilter,
      }) : 0,
      view.interactions ? countReadableInteractions(em, recordAccess, {
        entity: person.id,
        organizationId: person.organizationId,
        tenantId: person.tenantId,
        deletedAt: null,
        ...emailVisibilityFilter,
      }) : 0,
      view.interactions ? countCustomerTodos(em, {
        entityId: person.id,
        organizationId: person.organizationId,
        tenantId: person.tenantId,
      }, interactionFlags.unified, (where) => countReadableInteractions(em, recordAccess, where)) : 0,
      view.activities && !includeAddresses
        ? em.count(CustomerAddress, {
            entity: person.id,
            organizationId: person.organizationId,
            tenantId: person.tenantId,
          })
        : addresses.length,
      view.deals && !includeDeals
        ? countReadablePersonDeals(em, recordAccess, person.id)
        : deals.length,
    ])
    const counts = {
      tags: tagAssignments.length + labelAssignments.length,
      comments: commentsCount,
      activities: activitiesCount,
      interactions: interactionsCount,
      todos: todosCount,
      addresses: addressesCount,
      deals: dealsCount,
      companies: companies.length,
    }

    const payload = {
      interactionMode,
      canViewCompanies,
      person: {
        id: person.id,
        displayName: person.displayName,
        description: person.description,
        ownerUserId: person.ownerUserId,
        createdByUserId: person.createdByUserId ?? null,
        createdByName: person.createdByUserId
          ? normalizeCreatorDisplayName(userMap.get(person.createdByUserId))
          : null,
        primaryEmail: person.primaryEmail,
        primaryPhone: person.primaryPhone,
        status: person.status,
        lifecycleStage: person.lifecycleStage,
        relationshipHealth: person.relationshipHealth ?? null,
        source: person.source,
        temperature: person.temperature,
        renewalQuarter: person.renewalQuarter,
        nextInteractionAt: view.interactions && person.nextInteractionAt ? person.nextInteractionAt.toISOString() : null,
        nextInteractionName: view.interactions ? person.nextInteractionName : null,
        nextInteractionRefId: view.interactions ? person.nextInteractionRefId : null,
        nextInteractionIcon: view.interactions ? person.nextInteractionIcon : null,
        nextInteractionColor: view.interactions ? person.nextInteractionColor : null,
        organizationId: person.organizationId,
        tenantId: person.tenantId,
        isActive: person.isActive,
        createdAt: person.createdAt.toISOString(),
        updatedAt: person.updatedAt.toISOString(),
      },
      profile: profile
        ? {
            id: profile.id,
            firstName: profile.firstName,
            lastName: profile.lastName,
            preferredName: profile.preferredName,
            jobTitle: profile.jobTitle,
            department: profile.department,
            seniority: profile.seniority,
            timezone: profile.timezone,
            linkedInUrl: profile.linkedInUrl,
            twitterUrl: profile.twitterUrl,
            doNotContact: profile.doNotContact === true,
            doNotEmail: profile.doNotEmail === true,
            companyEntityId: canViewCompanies && profile.company
              ? (typeof profile.company === 'string' ? profile.company : profile.company.id)
              : null,
            updatedAt: profile.updatedAt.toISOString(),
          }
        : null,
      customFields,
      tags: [
        ...serializeTags(tagAssignments),
        ...labelAssignments
          .map((a) => {
            const label = a.label as CustomerLabel | string | null
            if (!label || typeof label === 'string') return null
            return { id: label.id, label: label.label, color: null }
          })
          .filter((t): t is { id: string; label: string; color: null } => t !== null),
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
              authorName: authorInfo?.name ?? null,
              authorEmail: authorInfo?.email ?? null,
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
      deals: includeDeals
        ? deals.map((deal) => ({
            id: deal.id,
            title: deal.title,
            status: deal.status,
            pipelineStage: deal.pipelineStage,
            pipelineId: deal.pipelineId ?? null,
            pipelineStageId: deal.pipelineStageId ?? null,
            valueAmount: deal.valueAmount,
            valueCurrency: deal.valueCurrency,
            probability: deal.probability,
            expectedCloseAt: deal.expectedCloseAt ? deal.expectedCloseAt.toISOString() : null,
            ownerUserId: deal.ownerUserId,
            source: deal.source,
            closureOutcome: deal.closureOutcome ?? null,
            lossReasonId: deal.lossReasonId ?? null,
            lossNotes: deal.lossNotes ?? null,
            createdAt: deal.createdAt.toISOString(),
            updatedAt: deal.updatedAt.toISOString(),
          }))
        : [],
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
      isPrimary: companies.some((entry) => entry.isPrimary),
      companies: companies.map((entry) => ({
        id: entry.companyId,
        displayName: entry.displayName,
        isPrimary: entry.isPrimary,
      })),
      company: (() => {
        const primaryCompany = companies.find((entry) => entry.isPrimary) ?? companies[0] ?? null
        return primaryCompany
          ? { id: primaryCompany.companyId, displayName: primaryCompany.displayName }
          : null
      })(),
      ...(view.interactions ? { plannedActivitiesPreview: plannedPreviewInteractions } : {}),
      counts,
      viewer: {
        userId: viewerUserIdFinal,
        name: viewerUserIdFinal ? userMap.get(viewerUserIdFinal)?.name ?? null : null,
        email: viewerUserIdFinal ? userMap.get(viewerUserIdFinal)?.email ?? auth.email ?? null : auth.email ?? null,
      },
    }

    payload.person = await recordAccess.projectRecord(E.customers.customer_entity, payload.person)
    if (payload.profile) {
      const { organizationId: _profileOrgId, ...projectedProfile } = await recordAccess.projectRecord(
        E.customers.customer_person_profile,
        { ...payload.profile, organizationId: profile?.organizationId ?? person.organizationId },
      )
      payload.profile = projectedProfile
    }
    const dealOrganizationById = new Map(deals.map((deal) => [deal.id, deal.organizationId]))
    payload.deals = (await recordAccess.projectRows(
      E.customers.customer_deal,
      payload.deals.map((deal) => ({ ...deal, organizationId: dealOrganizationById.get(deal.id) ?? person.organizationId })),
    )).map(({ organizationId: _dealOrgId, ...deal }) => deal)
    payload.interactions = await recordAccess.projectRows(E.customers.customer_interaction, payload.interactions)

    if (personDetailCache && personDetailCacheKey) {
      try {
        await runWithCacheTenant(personDetailTenantId, () =>
          personDetailCache.set(personDetailCacheKey, payload, {
            ttl: PERSON_DETAIL_TTL_MS,
            tags: personDetailCacheTags,
          }),
        )
      } catch {}
    }

    const response = await respond(payload)
    statusCode = response.status
    profileMeta = {
      include: Array.from(include),
      interactionMode,
      counts,
    }
    profiler.mark('response_ready', { status: statusCode })
    return response
  } catch (err) {
    if (statusCode < 400) statusCode = 500
    const message = err instanceof Error ? err.message : String(err)
    profileMeta = { ...(profileMeta ?? {}), error: message }
    throw err
  } finally {
    profiler.end({ status: statusCode, ...(profileMeta ?? {}) })
  }
}
const personDetailQuerySchema = z.object({
  include: z
    .string()
    .optional()
    .describe('Comma-separated list of relations to include (addresses, comments, activities, interactions, deals, todos).'),
}).passthrough()

const personDetailResponseSchema = z.object({
  interactionMode: z.enum(['canonical', 'legacy']),
  person: z.object({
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
    source: z.string().nullable().optional(),
    nextInteractionAt: z.string().nullable().optional(),
    nextInteractionName: z.string().nullable().optional(),
    nextInteractionRefId: z.string().nullable().optional(),
    nextInteractionIcon: z.string().nullable().optional(),
    nextInteractionColor: z.string().nullable().optional(),
    organizationId: z.string().uuid().nullable().optional(),
    tenantId: z.string().uuid().nullable().optional(),
    isActive: z.boolean().optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
  profile: z
    .object({
      id: z.string().uuid(),
      firstName: z.string().nullable().optional(),
      lastName: z.string().nullable().optional(),
      preferredName: z.string().nullable().optional(),
      jobTitle: z.string().nullable().optional(),
      department: z.string().nullable().optional(),
      seniority: z.string().nullable().optional(),
      timezone: z.string().nullable().optional(),
      linkedInUrl: z.string().nullable().optional(),
      twitterUrl: z.string().nullable().optional(),
      doNotContact: z.boolean().optional(),
      doNotEmail: z.boolean().optional(),
      companyEntityId: z.string().uuid().nullable().optional(),
      updatedAt: z.string(),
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
      pipelineStage: z.string().nullable().optional(),
      valueAmount: z.number().nullable().optional(),
      valueCurrency: z.string().nullable().optional(),
      probability: z.number().nullable().optional(),
      expectedCloseAt: z.string().nullable().optional(),
      ownerUserId: z.string().uuid().nullable().optional(),
      source: z.string().nullable().optional(),
      closureOutcome: z.string().nullable().optional(),
      lossReasonId: z.string().uuid().nullable().optional(),
      lossNotes: z.string().nullable().optional(),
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
  isPrimary: z.boolean(),
  canViewCompanies: z.boolean().optional(),
  companies: z.array(
    z.object({
      id: z.string().uuid(),
      displayName: z.string(),
      isPrimary: z.boolean(),
    }),
  ),
  viewer: z.object({
    userId: z.string().uuid().nullable(),
    name: z.string().nullable(),
    email: z.string().nullable(),
  }),
})

const personDetailErrorSchema = z.object({
  error: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  summary: 'Fetch person detail',
  methods: {
    GET: {
      summary: 'Fetch person with related data',
      description: 'Returns a person customer record with optional related resources such as addresses, comments, activities, interactions, deals, and todos. Related data, including linked company fields, is subject to the caller’s view permissions in the person’s organization.',
      query: personDetailQuerySchema,
      responses: [
        { status: 200, description: 'Person detail payload', schema: personDetailResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid identifier', schema: personDetailErrorSchema },
        { status: 401, description: 'Unauthorized', schema: personDetailErrorSchema },
        { status: 403, description: 'Forbidden — caller lacks the required feature', schema: personDetailErrorSchema },
        { status: 404, description: 'Person not found, or its organization is not in the caller’s scope', schema: personDetailErrorSchema },
        lastContactedDetailUnavailableError,
      ],
    },
  },
}
