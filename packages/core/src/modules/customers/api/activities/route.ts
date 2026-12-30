/**
 * @deprecated Use /api/customers/interactions instead. This route is maintained
 * as a compatibility bridge per SPEC-046b and delegates writes to canonical
 * interaction commands.
 */
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { isUnrestrictedOrganizationScope } from '@open-mercato/shared/lib/auth/organizationAccess'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import {
  isAllOrganizationsSelection,
  parseSelectedOrganizationCookie,
  SELECTED_ORGANIZATION_COOKIE,
} from '@open-mercato/shared/lib/scope/cookies'
import {
  isSelectionRejectedByFeatureScope,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { splitCustomFieldPayload } from '@open-mercato/shared/lib/crud/custom-fields'
import { guardWriteBody, withIgnoredFieldsReport } from '@open-mercato/shared/lib/crud/write-payload'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { findAndCountWithDecryption, findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerActivity, CustomerDeal, CustomerEntity, CustomerInteraction } from '../../data/entities'
import { interactionUserKey, loadInteractionAuthors } from '../../lib/interactionUsers'
import {
  activityCreateSchema,
  activityUpdateSchema,
  interactionBodyFormatSchema,
  interactionUpdateSchema,
  type InteractionBodyFormat,
} from '../../data/validators'
import { calendarDayStartInstant, calendarWallTimeToInstant, defaultCalendarTimezone } from '../../lib/calendar/timezone'
import { createCustomersCrudOpenApi, createPagedListResponseSchema, defaultOkResponseSchema } from '../openapi'
import {
  mapInteractionRecordToActivitySummary,
  CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE,
  LEGACY_ACTIVITY_WRITE,
  CUSTOMER_INTERACTION_ENTITY_ID,
} from '../../lib/interactionCompatibility'
import { withOperationMetadata } from '../../lib/operationMetadata'
import { resolveCustomerInteractionFeatureFlags } from '../../lib/interactionFeatureFlags'
import { resolveCustomersRequestContext } from '../../lib/interactionRequestContext'
import { hydrateCanonicalInteractions } from '../../lib/interactionReadModel'
import { ensureCanonicalActivityBridge } from '../../lib/legacyActivityBridge'
import { buildEmailVisibilityMikroFilter } from '../../lib/visibilityFilter'
import { buildInteractionOccurredAtOrderBy } from '../../lib/interactionOrderBy'
import { listGrantsForViewer, listSharedChannelIds } from '../../lib/conversationShares'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveRouteRecordReadGuard, type RecordReadOrmScope } from '@open-mercato/shared/lib/access/route'
import { applyRecordReadOrmScope, filterRowsByCustomerParents, filterRowsForRecordReadOrmScope } from '../../lib/recordAccess'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

const logger = createLogger('customers')

const listSchema = z.object({
  page: z.coerce.number().min(1).default(1),
  pageSize: z.coerce.number().min(1).max(100).default(50),
  entityId: z.string().uuid().optional(),
  dealId: z.string().uuid().optional(),
  activityType: z.string().optional(),
  sortField: z.string().optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
}).passthrough()

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.activities.view'] },
  POST: { requireAuth: true, requireFeatures: ['customers.activities.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['customers.activities.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['customers.activities.manage'] },
}

export const metadata = routeMetadata

const activityCreateBodySchema = activityCreateSchema.omit({
  organizationId: true,
  tenantId: true,
}).passthrough()

const activityUpdateBodySchema = activityUpdateSchema.omit({
  organizationId: true,
  tenantId: true,
}).passthrough()

function assertActivitySchedule(
  input: { id: string; date?: string | null; time?: string | null },
  translate: (key: string, fallback?: string) => string,
): void {
  if (input.date !== undefined && input.date !== null && !calendarDayStartInstant(input.date, 'UTC')) {
    throw new CrudHttpError(400, {
      error: translate('customers.errors.validationFailed', 'Validation failed'),
      fieldErrors: {
        date: translate('customers.people.detail.activities.invalidDate', 'Enter a valid date and time'),
      },
    })
  }
  const invalidClock = Boolean(input.date && input.time && !calendarWallTimeToInstant(input.date, input.time, defaultCalendarTimezone()))
  if (input.time && (invalidClock || !interactionUpdateSchema.parse(input).scheduledAt)) {
    throw new CrudHttpError(400, {
      error: translate('customers.errors.validationFailed', 'Validation failed'),
      fieldErrors: {
        time: invalidClock
          ? translate('customers.people.detail.activities.invalidDate', 'Enter a valid date and time')
          : translate('customers.activities.errors.timeRequiresDate', 'Provide a valid date when changing the time.'),
      },
    })
  }
}

// This handler predates `makeCrudRoute`, so it does not inherit the factory's
// write guard. It applies the same one directly.
//
// `entityId` is immutable: `interactionUpdateSchema` declares no such field and
// `customers.interactions.update` reads the owning entity off the stored record,
// so there is no re-parent path. It used to be accepted and ignored, which
// reported success for a move that never happened.
const ACTIVITY_WRITE_GUARD = { immutableFields: ['entityId'] } as const

const activityDeleteBodySchema = z.object({
  id: z.string().uuid(),
})

const ADAPTER_HEADERS = {
  Deprecation: 'true',
  Sunset: 'Tue, 30 Jun 2026 00:00:00 GMT',
  Link: '</api/customers/interactions>; rel="successor-version"',
}

const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

type ActivityOrganizationScope = OrganizationScope | null | undefined

function readRequestedOrganizationFromRequest(request: Request): string | null {
  const cookieContainer = (request as { cookies?: { get?: (name: string) => { value: string } | undefined } }).cookies
  if (cookieContainer && typeof cookieContainer.get === 'function') {
    const val = cookieContainer.get(SELECTED_ORGANIZATION_COOKIE)?.value
    return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null
  }
  const cookieHeader = typeof request.headers?.get === 'function' ? request.headers.get('cookie') : null
  const parsed = parseSelectedOrganizationCookie(cookieHeader)
  return typeof parsed === 'string' && parsed.trim().length > 0 ? parsed.trim() : null
}

async function assertValidActivityOrganizationScope(input: {
  request: Request
  auth: { tenantId?: string | null; isSuperAdmin?: boolean }
  scope: ActivityOrganizationScope
  selectedOrganizationId: string | null
  clearCookieOnInvalidSelection: boolean
}): Promise<string | null> {
  const { request, auth, scope, selectedOrganizationId, clearCookieOnInvalidSelection } = input
  const authTenantId = typeof auth.tenantId === 'string' && auth.tenantId.trim().length > 0
    ? auth.tenantId.trim()
    : null
  if (!authTenantId) {
    throw forbidden()
  }
  if (scope && Object.prototype.hasOwnProperty.call(scope, 'tenantId')) {
    const scopeTenantId = typeof scope.tenantId === 'string' && scope.tenantId.trim().length > 0
      ? scope.tenantId.trim()
      : null
    if (!scopeTenantId || scopeTenantId !== authTenantId) {
      throw forbidden()
    }
  }
  if (Array.isArray(scope?.allowedIds) && scope.allowedIds.length === 0) {
    throw forbidden()
  }
  if (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(scope)) {
    throw forbidden()
  }
  const requestedOrganizationId = readRequestedOrganizationFromRequest(request)
  const requestedConcreteMismatch = Boolean(
    scope
    && requestedOrganizationId
    && !isAllOrganizationsSelection(requestedOrganizationId)
    && requestedOrganizationId !== scope.selectedId,
  )
  if (scope?.selectionRejected || requestedConcreteMismatch) {
    const { translate } = await resolveTranslations()
    const headers = clearCookieOnInvalidSelection
      ? { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE }
      : undefined
    throw new CrudHttpError(
      422,
      {
        error: translate(
          'api.errors.organizationSelectionInvalid',
          'Your selected organization is no longer available. Please re-select an organization and try again.',
        ),
        code: 'organization_selection_invalid',
      },
      headers ? { headers } : undefined,
    )
  }
  if (isExplicitlyEmptyOrganizationScope(scope)) {
    throw forbidden()
  }
  const normalizedSelected = typeof selectedOrganizationId === 'string' && selectedOrganizationId.trim().length > 0
    ? selectedOrganizationId.trim()
    : null
  if (normalizedSelected && (
    (Array.isArray(scope?.allowedIds) && !scope.allowedIds.includes(normalizedSelected))
    || (Array.isArray(scope?.filterIds) && !scope.filterIds.includes(normalizedSelected))
  )) {
    throw forbidden()
  }
  return normalizedSelected
}

async function resolveActivityCreateOrganizationId(input: {
  em: EntityManager
  container: { resolve: (name: string) => unknown }
  auth: { sub?: string | null; tenantId: string; isSuperAdmin?: boolean }
  scope: ActivityOrganizationScope
  validatedSelectedOrganizationId: string | null
  organizationIds: readonly string[] | null
  entityId: string
}): Promise<string> {
  if (input.validatedSelectedOrganizationId) return input.validatedSelectedOrganizationId

  const isUnrestricted = isUnrestrictedOrganizationScope({
    isSuperAdmin: input.auth.isSuperAdmin === true,
    allowedOrganizationIds: input.scope?.allowedIds,
  })
  const filterIds = Array.isArray(input.scope?.filterIds)
    ? input.scope.filterIds
    : Array.isArray(input.organizationIds)
      ? input.organizationIds
      : null

  if (isUnrestricted || (filterIds && filterIds.length > 0)) {
    const entity = await input.em.findOne(
      CustomerEntity,
      {
        id: input.entityId,
        tenantId: input.auth.tenantId,
        deletedAt: null,
        ...(filterIds ? { organizationId: { $in: [...filterIds] } } : {}),
      },
      { fields: ['id', 'organizationId'] },
    )
    const entityOrgId = typeof entity?.organizationId === 'string' && entity.organizationId.trim().length > 0
      ? entity.organizationId.trim()
      : null
    if (entityOrgId) {
      if (Array.isArray(input.scope?.allowedIds) && !input.scope.allowedIds.includes(entityOrgId)) {
        throw forbidden()
      }
      if (input.auth.isSuperAdmin !== true) {
        const actorSub = typeof input.auth.sub === 'string' && input.auth.sub.trim().length > 0
          ? input.auth.sub.trim()
          : null
        if (!actorSub) {
          throw forbidden()
        }
        let rbac: RbacService | null = null
        try {
          rbac = (input.container.resolve('rbacService') as RbacService | undefined) ?? null
        } catch {
          rbac = null
        }
        if (!rbac || typeof rbac.userHasAllFeatures !== 'function') {
          throw forbidden()
        }
        const allowed = await rbac.userHasAllFeatures(actorSub, ['customers.activities.manage'], {
          tenantId: input.auth.tenantId,
          organizationId: entityOrgId,
        })
        if (!allowed) {
          throw forbidden()
        }
      }
      return entityOrgId
    }
  }

  const { translate } = await resolveTranslations()
  throw new CrudHttpError(400, {
    error: translate('customers.errors.organization_required', 'Organization context is required'),
  })
}

async function resolveScopedCanonicalActivityTargetId(
  em: EntityManager,
  commandBus: CommandBus,
  commandContext: Parameters<CommandBus['execute']>[1]['ctx'],
  targetId: string,
  tenantId: string,
  organizationIds: readonly string[] | null,
  isUnrestricted: boolean,
  selectedOrganizationId: string | null,
): Promise<string> {
  if (!isUnrestricted && (!organizationIds || organizationIds.length === 0)) {
    return targetId
  }
  const orgFilter = organizationIds && organizationIds.length > 0
    ? { organizationId: { $in: [...organizationIds] } }
    : {}
  const existing = await em.findOne(CustomerInteraction, { id: targetId, tenantId, ...orgFilter })
  if (existing) return existing.id

  const legacy = await findOneWithDecryption(
    em,
    CustomerActivity,
    { id: targetId, tenantId, ...orgFilter },
    { populate: ['entity', 'deal'] },
    { tenantId, organizationId: selectedOrganizationId ?? null },
  )
  if (!legacy) return targetId

  return ensureCanonicalActivityBridge(em, commandBus, commandContext, legacy)
}

// Caps the per-source fetch window used by the deprecated merged (legacy +
// canonical bridge) read path. Keeps memory bounded on tenants with large
// activity history; deep-pagination beyond this window is not supported here —
// use /api/customers/interactions instead.
//
// Audited for the #3386 rollout (P2): this merged path sorts only on
// non-encrypted system timestamps (createdAt/occurredAt, see
// resolveActivitySortValue), so the #3278 two-phase *encrypted*-sort migration
// is intentionally not applied here. Merge-order correctness across the page
// boundary is covered by __tests__/merged-pagination.test.ts.
const MERGED_ACTIVITY_FETCH_CAP = 2000

type ActivityItem = {
  id: string
  activityType: string
  subject?: string | null
  body?: string | null
  bodyFormat?: InteractionBodyFormat | null
  occurredAt?: string | null
  createdAt: string
  updatedAt?: string | null
  appearanceIcon?: string | null
  appearanceColor?: string | null
  entityId?: string | null
  authorUserId?: string | null
  authorName?: string | null
  authorEmail?: string | null
  dealId?: string | null
  dealTitle?: string | null
  customValues?: Record<string, unknown> | null
  activityTypeLabel?: string | null
}

type CanonicalActivityListResult = {
  items: ActivityItem[]
  total: number
  bridgeIds: Set<string>
}

function resolveGuardUserId(auth: {
  sub?: string | null
  userId?: string | null
  keyId?: string | null
}): string {
  if (typeof auth.sub === 'string' && auth.sub.trim().length > 0) return auth.sub
  if (typeof auth.userId === 'string' && auth.userId.trim().length > 0) return auth.userId
  if (typeof auth.keyId === 'string' && auth.keyId.trim().length > 0) return auth.keyId
  return 'system'
}

function withAdapterHeaders(response: Response): Response {
  const headers = new Headers(response.headers)
  Object.entries(ADAPTER_HEADERS).forEach(([key, value]) => headers.set(key, value))
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

async function legacyAdaptersDisabledResponse(): Promise<Response> {
  const { translate } = await resolveTranslations()
  return withAdapterHeaders(NextResponse.json(
    {
      error: translate(
        'customers.interactions.legacyAdapters.disabled',
        'This legacy adapter has been disabled. Use /api/customers/interactions instead.',
      ),
    },
    { status: 410 },
  ))
}

function buildLegacyOrderBy(sortField: string | undefined, sortDir: 'asc' | 'desc') {
  if (sortField === 'createdAt') {
    return { createdAt: sortDir, id: sortDir }
  }
  return buildInteractionOccurredAtOrderBy(sortDir)
}

function buildCanonicalOrderBy(sortField: string | undefined, sortDir: 'asc' | 'desc') {
  if (sortField === 'createdAt') {
    return { createdAt: sortDir, id: sortDir }
  }
  return buildInteractionOccurredAtOrderBy(sortDir)
}

function resolveActivitySortValue(item: ActivityItem, sortField: string | undefined): number | null {
  const raw =
    sortField === 'createdAt'
      ? item.createdAt
      : item.occurredAt
  const timestamp = raw ? new Date(raw).getTime() : Number.NaN
  return Number.isNaN(timestamp) ? null : timestamp
}

function sortActivityItems(
  items: ActivityItem[],
  sortField: string | undefined,
  sortDir: 'asc' | 'desc',
): ActivityItem[] {
  return [...items].sort((left, right) => {
    const leftValue = resolveActivitySortValue(left, sortField)
    const rightValue = resolveActivitySortValue(right, sortField)
    if (leftValue === rightValue) {
      const leftCreatedAt = resolveActivitySortValue(left, 'createdAt')
      const rightCreatedAt = resolveActivitySortValue(right, 'createdAt')
      if (leftCreatedAt !== rightCreatedAt) {
        if (leftCreatedAt === null) return 1
        if (rightCreatedAt === null) return -1
        return sortDir === 'asc' ? leftCreatedAt - rightCreatedAt : rightCreatedAt - leftCreatedAt
      }
      return sortDir === 'asc'
        ? left.id.localeCompare(right.id)
        : right.id.localeCompare(left.id)
    }
    if (leftValue === null) return 1
    if (rightValue === null) return -1
    return sortDir === 'asc' ? leftValue - rightValue : rightValue - leftValue
  })
}

function paginateActivityItems(
  items: ActivityItem[],
  page: number,
  pageSize: number,
): { items: ActivityItem[]; total: number } {
  const start = (page - 1) * pageSize
  return {
    items: items.slice(start, start + pageSize),
    total: items.length,
  }
}

export async function decorateActivityItems(
  em: EntityManager,
  items: ActivityItem[],
  decryptionScope?: { tenantId: string; organizationId: string },
  authorScopesById?: ReadonlyMap<string, { tenantId: string; organizationId: string }>,
): Promise<ActivityItem[]> {
  if (items.length === 0) return items

  const resolveAuthorScope = (itemId: string) => authorScopesById
    ? authorScopesById.get(itemId) ?? {}
    : decryptionScope ?? {}
  const dealGroups = new Map<string, { scope: { tenantId: string; organizationId: string }; dealIds: Set<string> }>()
  for (const item of items) {
    if (typeof item.dealId !== 'string' || item.dealId.length === 0) continue
    const itemScope = decryptionScope?.tenantId && decryptionScope?.organizationId
      ? decryptionScope
      : authorScopesById?.get(item.id)
    if (!itemScope?.tenantId || !itemScope?.organizationId) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(400, {
        error: translate('customers.errors.tenant_required', 'Tenant context is required'),
      })
    }
    const groupKey = `${itemScope.tenantId}:${itemScope.organizationId}`
    let group = dealGroups.get(groupKey)
    if (!group) {
      group = { scope: itemScope, dealIds: new Set() }
      dealGroups.set(groupKey, group)
    }
    group.dealIds.add(item.dealId)
  }

  const [userMap, dealBatches] = await Promise.all([
    loadInteractionAuthors(em, items.map((item) => ({
      ...resolveAuthorScope(item.id),
      authorUserId: item.authorUserId,
    }))),
    Promise.all(
      Array.from(dealGroups.values()).map(({ scope, dealIds }) =>
        findWithDecryption(
          em,
          CustomerDeal,
          { id: { $in: Array.from(dealIds) }, tenantId: scope.tenantId, organizationId: scope.organizationId },
          undefined,
          scope,
        ),
      ),
    ),
  ])

  const deals = dealBatches.flat()
  const dealMap = new Map(deals.map((deal) => [deal.id, deal.title]))

  return items.map((item) => {
    const author = item.authorUserId
      ? userMap.get(interactionUserKey(resolveAuthorScope(item.id), item.authorUserId))
      : null
    return {
      ...item,
      activityTypeLabel: item.activityType,
      authorName: author?.name ?? null,
      authorEmail: author?.email ?? null,
      dealTitle: item.dealId ? dealMap.get(item.dealId) ?? null : null,
    }
  })
}

function mapLegacyActivity(activity: CustomerActivity): ActivityItem {
  return {
    id: activity.id,
    activityType: activity.activityType,
    subject: activity.subject ?? null,
    body: activity.body ?? null,
    occurredAt: activity.occurredAt ? activity.occurredAt.toISOString() : null,
    createdAt: activity.createdAt.toISOString(),
    updatedAt: activity.updatedAt ? activity.updatedAt.toISOString() : activity.createdAt.toISOString(),
    appearanceIcon: activity.appearanceIcon ?? null,
    appearanceColor: activity.appearanceColor ?? null,
    entityId: typeof activity.entity === 'string' ? activity.entity : activity.entity.id,
    authorUserId: activity.authorUserId ?? null,
    dealId: activity.deal ? (typeof activity.deal === 'string' ? activity.deal : activity.deal.id) : null,
    customValues: null,
  }
}

async function listCanonicalActivities(
  em: EntityManager,
  container: { resolve: (name: string) => unknown },
  auth: { tenantId: string | null; orgId: string | null; sub?: string | null; userId?: string | null; keyId?: string | null },
  selectedOrganizationId: string | null,
  tenantId: string,
  organizationIds: string[] | null,
  query: z.infer<typeof listSchema>,
  options?: { includeDeleted?: boolean; source?: string | string[] | null; paginate?: boolean; accessScope?: RecordReadOrmScope },
  isUnrestricted?: boolean,
): Promise<CanonicalActivityListResult> {
  if (organizationIds && organizationIds.length === 0 && !isUnrestricted) {
    return {
      items: [],
      total: 0,
      bridgeIds: new Set(),
    }
  }
  if (organizationIds === null && !isUnrestricted) {
    return {
      items: [],
      total: 0,
      bridgeIds: new Set(),
    }
  }
  const where: Record<string, unknown> = {
    tenantId,
    interactionType: { $ne: 'task' },
  }
  if (!options?.includeDeleted) {
    where.deletedAt = null
  }
  if (organizationIds && organizationIds.length > 0) {
    where.organizationId = { $in: organizationIds }
  }
  if (query.entityId) where.entity = query.entityId
  if (query.dealId) where.dealId = query.dealId
  if (query.activityType) where.interactionType = query.activityType
  if (options?.source) {
    where.source = Array.isArray(options.source) ? { $in: options.source } : options.source
  }
  if (options?.accessScope && !applyRecordReadOrmScope(where, options.accessScope)) {
    return {
      items: [],
      total: 0,
      bridgeIds: new Set(),
    }
  }

  // Per-user email privacy: exclude other users' private email interactions from
  // the deprecated /activities surface (mirrors the /interactions Layer-1 filter).
  // v1 strict owner-only — no admin bypass (the filter ignores caller features).
  const activitiesViewerUserId = auth.keyId ? null : (auth.sub ?? auth.userId ?? null)
  // Conversation shares widen this surface identically to /interactions, so the
  // deprecated timeline cannot disagree with the canonical one.
  const activitiesEmailScope = {
    tenantId,
    organizationId: selectedOrganizationId,
    ...(organizationIds ? { organizationIds } : {}),
  }
  const [activitiesShareGrants, activitiesSharedChannelIds] = await Promise.all([
    listGrantsForViewer(em, activitiesEmailScope, activitiesViewerUserId),
    listSharedChannelIds(em, activitiesEmailScope, activitiesViewerUserId),
  ])
  Object.assign(
    where,
    buildEmailVisibilityMikroFilter({
      currentUserId: activitiesViewerUserId,
      userFeatures: undefined,
      sharedConversations: activitiesShareGrants,
      sharedChannelIds: activitiesSharedChannelIds,
    }),
  )

  const findOptions = {
    orderBy: buildCanonicalOrderBy(query.sortField, query.sortDir ?? 'desc'),
    ...(options?.paginate === false
      ? {}
      : {
          offset: (query.page - 1) * query.pageSize,
          limit: query.pageSize,
        }),
  }

  const rows =
    options?.paginate === false
      ? await findWithDecryption(em, CustomerInteraction, where, findOptions, { tenantId, organizationId: selectedOrganizationId ?? null })
      : (await findAndCountWithDecryption(em, CustomerInteraction, where, findOptions, { tenantId, organizationId: selectedOrganizationId ?? null }))[0]
  const total =
    options?.paginate === false
      ? rows.filter((row) => !row.deletedAt).length
      : await em.count(CustomerInteraction, where)

  const activeRows = rows.filter((row) => !row.deletedAt)
  const hydrated = await hydrateCanonicalInteractions({
    em,
    container,
    auth,
    selectedOrganizationId,
    interactions: activeRows,
  })
  const items = hydrated.map((row) => ({
    ...mapInteractionRecordToActivitySummary(row),
    customValues: row.customValues ?? null,
    activityTypeLabel: row.interactionType,
  }))

  return {
    items,
    total,
    bridgeIds: new Set(rows.map((row) => row.id)),
  }
}

async function listLegacyActivities(
  em: EntityManager,
  tenantId: string,
  organizationIds: string[] | null,
  query: z.infer<typeof listSchema>,
  options?: { paginate?: boolean },
  selectedOrganizationId?: string | null,
  isUnrestricted?: boolean,
): Promise<{ items: ActivityItem[]; total: number }> {
  if (organizationIds && organizationIds.length === 0 && !isUnrestricted) {
    return { items: [], total: 0 }
  }
  if (organizationIds === null && !isUnrestricted) {
    return { items: [], total: 0 }
  }
  const where: Record<string, unknown> = { tenantId }
  if (organizationIds && organizationIds.length > 0) {
    where.organizationId = { $in: organizationIds }
  }
  if (query.entityId) where.entity = query.entityId
  if (query.dealId) where.deal = query.dealId
  if (query.activityType) where.activityType = query.activityType

  const findOptions = {
    populate: ['entity', 'deal'] as const,
    orderBy: buildLegacyOrderBy(query.sortField, query.sortDir ?? 'desc'),
    ...(options?.paginate === false
      ? {}
      : {
          offset: (query.page - 1) * query.pageSize,
          limit: query.pageSize,
        }),
  }

  const rows =
    options?.paginate === false
      ? await findWithDecryption(em, CustomerActivity, where, findOptions, { tenantId, organizationId: selectedOrganizationId ?? null })
      : (await findAndCountWithDecryption(em, CustomerActivity, where, findOptions, { tenantId, organizationId: selectedOrganizationId ?? null }))[0]
  const total =
    options?.paginate === false
      ? rows.length
      : await em.count(CustomerActivity, where)

  return {
    items: await decorateActivityItems(
      em,
      rows.map(mapLegacyActivity),
      selectedOrganizationId ? { tenantId, organizationId: selectedOrganizationId } : undefined,
      new Map(rows.map((row) => [row.id, { tenantId: row.tenantId, organizationId: row.organizationId }])),
    ),
    total,
  }
}

export async function GET(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url)
    const query = listSchema.parse(Object.fromEntries(url.searchParams))
    const {
      auth,
      em,
      organizationIds,
      container,
      selectedOrganizationId,
      scope,
    } = await resolveCustomersRequestContext(request, { preserveScopeSelection: true })
    const flags = await resolveCustomerInteractionFeatureFlags(container, auth.tenantId)
    if (!flags.legacyAdapters) {
      return await legacyAdaptersDisabledResponse()
    }
    const validatedSelectedOrganizationId = await assertValidActivityOrganizationScope({
      request,
      auth,
      scope,
      selectedOrganizationId,
      clearCookieOnInvalidSelection: true,
    })

    const isUnrestricted = isUnrestrictedOrganizationScope({
      isSuperAdmin: auth.isSuperAdmin === true,
      allowedOrganizationIds: scope?.allowedIds,
    })
    if (!isUnrestricted && (!organizationIds || organizationIds.length === 0)) {
      logger.warn('activities.list collapsed organization scope — returning empty page', {
        tenantId: auth.tenantId,
        organizationIds,
        scope,
      })
      return withAdapterHeaders(
        NextResponse.json({
          items: [],
          total: 0,
          page: query.page,
          pageSize: query.pageSize,
          totalPages: 1,
        }),
      )
    }

    const sortDir = query.sortDir ?? 'desc'
    const recordAccess = resolveRouteRecordReadGuard(container, { request, auth })
    const interactionAccessScope = await recordAccess.ormScope(CUSTOMER_INTERACTION_ENTITY_ID, em, CustomerInteraction)

    const result = flags.unified
      ? await (async () => {
        const canonical = await listCanonicalActivities(
          em,
          container,
          auth,
          validatedSelectedOrganizationId,
          auth.tenantId,
          organizationIds,
          query,
          { accessScope: interactionAccessScope },
          isUnrestricted,
        )
        const items = await filterRowsForRecordReadOrmScope(
          recordAccess,
          interactionAccessScope,
          CUSTOMER_INTERACTION_ENTITY_ID,
          canonical.items,
          (item) => item.id,
        )
        return { items, total: canonical.total - (canonical.items.length - items.length) }
      })()
      : await (async () => {
        const windowSize = Math.min(
          MERGED_ACTIVITY_FETCH_CAP,
          Math.max(query.pageSize, query.page * query.pageSize + query.pageSize),
        )
        const windowedQuery = { ...query, page: 1, pageSize: windowSize }
        const [legacy, canonical] = await Promise.all([
          listLegacyActivities(
            em,
            auth.tenantId,
            organizationIds,
            windowedQuery,
            { paginate: true },
            validatedSelectedOrganizationId,
            isUnrestricted,
          ),
          listCanonicalActivities(
            em,
            container,
            auth,
            validatedSelectedOrganizationId,
            auth.tenantId,
            organizationIds,
            windowedQuery,
            {
              includeDeleted: true,
              paginate: true,
              source: CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE,
            },
            isUnrestricted,
          ),
        ])
        const readableCanonicalItems = await recordAccess.filterRows(
          CUSTOMER_INTERACTION_ENTITY_ID,
          canonical.items,
          (item) => item.id,
        )
        const merged = sortActivityItems(
          [
            ...legacy.items.filter((item) => !canonical.bridgeIds.has(item.id)),
            ...readableCanonicalItems,
          ],
          query.sortField,
          sortDir,
        )
        const paged = paginateActivityItems(merged, query.page, query.pageSize)
        return {
          items: paged.items,
          total: paged.total,
        }
      })()

    const readableItems = await filterRowsByCustomerParents(
      recordAccess,
      result.items,
      (item) => ({ entityId: item.entityId ?? null, dealId: item.dealId ?? null }),
    )
    const total = result.total - (result.items.length - readableItems.length)

    return withAdapterHeaders(
      NextResponse.json({
        items: readableItems,
        total,
        page: query.page,
        pageSize: query.pageSize,
        totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
      }),
    )
  } catch (err) {
    if (isCrudHttpError(err)) {
      return withAdapterHeaders(
        NextResponse.json(err.body, { status: err.status, ...(err.headers ? { headers: err.headers } : {}) }),
      )
    }
    if (err instanceof z.ZodError) {
      return withAdapterHeaders(
        NextResponse.json({ error: 'Validation failed', details: err.issues }, { status: 400 }),
      )
    }
    logger.error('customers.activities.get failed', { err })
    return withAdapterHeaders(
      NextResponse.json({ error: 'Internal server error' }, { status: 500 }),
    )
  }
}

export async function POST(request: Request): Promise<Response> {
  try {
    const { commandContext, container, em, auth, selectedOrganizationId, scope, organizationIds } =
      await resolveCustomersRequestContext(request, { preserveScopeSelection: true })
    const flags = await resolveCustomerInteractionFeatureFlags(container, auth.tenantId)
    if (!flags.legacyAdapters) {
      return await legacyAdaptersDisabledResponse()
    }
    const validatedSelectedOrganizationId = await assertValidActivityOrganizationScope({
      request,
      auth,
      scope,
      selectedOrganizationId,
      clearCookieOnInvalidSelection: false,
    })
    const body = await readJsonSafe<Record<string, unknown>>(request, {})
    let parsed = activityCreateBodySchema.parse(body)
    const targetOrganizationId = await resolveActivityCreateOrganizationId({
      em,
      container,
      auth,
      scope,
      validatedSelectedOrganizationId,
      organizationIds,
      entityId: parsed.entityId,
    })
    const { translate } = await resolveTranslations()
    assertActivitySchedule({ id: parsed.entityId, date: parsed.date, time: parsed.time }, translate)
    const guardUserId = resolveGuardUserId(auth)
    const guardResult = await runRouteMutationGuards({
      container,
      req: request,
      auth: {
        tenantId: auth.tenantId,
        organizationId: targetOrganizationId,
        userId: guardUserId,
      },
      input: {
        resourceKind: 'customers.activity',
        resourceId: parsed.entityId,
        operation: 'create',
        mutationPayload: parsed,
      },
      legacyOperation: 'create',
    })
    if (!guardResult.ok) {
      return withAdapterHeaders(guardResult.response)
    }
    if (guardResult.modifiedPayload) {
      parsed = activityCreateBodySchema.parse({ ...guardResult.modifiedPayload, entityId: parsed.entityId })
      assertActivitySchedule({ id: parsed.entityId, date: parsed.date, time: parsed.time }, translate)
    }
    const commandBus = container.resolve('commandBus') as CommandBus
    const adapterContext = {
      ...commandContext,
      ...(targetOrganizationId === selectedOrganizationId ? {} : { selectedOrganizationId: targetOrganizationId }),
      [LEGACY_ACTIVITY_WRITE]: true,
    }
    const { result, logEntry } = await commandBus.execute('customers.interactions.create', {
      input: {
        tenantId: auth.tenantId,
        organizationId: targetOrganizationId,
        entityId: parsed.entityId,
        interactionType: parsed.activityType,
        title: parsed.subject ?? null,
        body: parsed.body ?? null,
        occurredAt: parsed.occurredAt ?? null,
        date: parsed.date,
        time: parsed.time,
        phoneNumber: parsed.phoneNumber,
        status: parsed.occurredAt ? 'done' : 'planned',
        dealId: parsed.dealId ?? null,
        authorUserId: parsed.authorUserId ?? null,
        appearanceIcon: parsed.appearanceIcon ?? null,
        appearanceColor: parsed.appearanceColor ?? null,
        source: CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE,
        customFields: (parsed as Record<string, unknown>).customFields,
        customValues: (parsed as Record<string, unknown>).customValues,
      },
      ctx: adapterContext,
    })
    await guardResult.runAfterSuccess()

    const createdId =
      result && typeof result === 'object' && 'interactionId' in result && typeof result.interactionId === 'string'
        ? result.interactionId
        : result && typeof result === 'object' && 'id' in result && typeof result.id === 'string'
          ? result.id
          : null

    return withAdapterHeaders(
      withOperationMetadata(
        NextResponse.json({ id: createdId }, { status: 201 }),
        logEntry,
        { resourceKind: 'customers.activity', resourceId: createdId },
      ),
    )
  } catch (err) {
    if (isCrudHttpError(err)) {
      return withAdapterHeaders(
        NextResponse.json(err.body, { status: err.status, ...(err.headers ? { headers: err.headers } : {}) }),
      )
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return withAdapterHeaders(NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status }))
    }
    if (err instanceof z.ZodError) {
      return withAdapterHeaders(
        NextResponse.json({ error: 'Validation failed', details: err.issues }, { status: 400 }),
      )
    }
    logger.error('customers.activities.post failed', { err })
    return withAdapterHeaders(
      NextResponse.json({ error: 'Internal server error' }, { status: 500 }),
    )
  }
}

export async function PUT(request: Request): Promise<Response> {
  try {
    const { commandContext, container, em, auth, selectedOrganizationId, scope, organizationIds } =
      await resolveCustomersRequestContext(request, { preserveScopeSelection: true })
    const flags = await resolveCustomerInteractionFeatureFlags(container, auth.tenantId)
    if (!flags.legacyAdapters) {
      return await legacyAdaptersDisabledResponse()
    }
    const validatedSelectedOrganizationId = await assertValidActivityOrganizationScope({
      request,
      auth,
      scope,
      selectedOrganizationId,
      clearCookieOnInvalidSelection: false,
    })
    const isUnrestricted = isUnrestrictedOrganizationScope({
      isSuperAdmin: auth.isSuperAdmin === true,
      allowedOrganizationIds: scope?.allowedIds,
    })
    const body = await readJsonSafe<Record<string, unknown>>(request, {})
    // Guard before parsing: the schema is `.passthrough()` and the command input
    // below is hand-built from a fixed field list, so a key that is neither
    // writable nor rejected would vanish behind a `200 {"ok":true}`. Custom-field
    // keys are split out first so the guard never sees them.
    const { base: guardBase } = splitCustomFieldPayload(body)
    const { translate } = await resolveTranslations()
    const guarded = guardWriteBody(activityUpdateBodySchema, guardBase, { ...ACTIVITY_WRITE_GUARD, translate })
    const ignoredFields = guarded.ignoredFields
    // Apply the renames onto the ORIGINAL body rather than parsing the guard's
    // copy: the guard never saw the custom-field keys, and `customFields` and
    // `customValues` must reach the command exactly as the caller sent them.
    const guardedBody: Record<string, unknown> = { ...body }
    for (const alias of guarded.aliased) {
      guardedBody[alias.to] = guardedBody[alias.from]
      delete guardedBody[alias.from]
    }
    let parsed = activityUpdateBodySchema.parse(guardedBody)
    assertActivitySchedule({ id: parsed.id, date: parsed.date, time: parsed.time }, translate)
    const guardUserId = resolveGuardUserId(auth)
    const guardResult = await runRouteMutationGuards({
      container,
      req: request,
      auth: {
        tenantId: auth.tenantId,
        organizationId: validatedSelectedOrganizationId,
        userId: guardUserId,
      },
      input: {
        resourceKind: 'customers.activity',
        resourceId: parsed.id,
        operation: 'update',
        mutationPayload: parsed,
      },
    })
    if (!guardResult.ok) {
      return withAdapterHeaders(guardResult.response)
    }
    if (guardResult.modifiedPayload) {
      parsed = activityUpdateBodySchema.parse({ ...guardResult.modifiedPayload, id: parsed.id })
      assertActivitySchedule({ id: parsed.id, date: parsed.date, time: parsed.time }, translate)
    }
    const commandBus = container.resolve('commandBus') as CommandBus
    const interactionId = flags.unified
      ? parsed.id
      : await resolveScopedCanonicalActivityTargetId(
          em,
          commandBus,
          commandContext,
          parsed.id,
          auth.tenantId,
          organizationIds,
          isUnrestricted,
          validatedSelectedOrganizationId,
        )

    const adapterContext = { ...commandContext, [LEGACY_ACTIVITY_WRITE]: true }
    const { logEntry } = await commandBus.execute('customers.interactions.update', {
      input: {
        id: interactionId,
        interactionType: parsed.activityType,
        title: parsed.subject ?? undefined,
        body: parsed.body ?? undefined,
        occurredAt: parsed.occurredAt,
        status: parsed.occurredAt === null ? 'planned' : parsed.occurredAt ? 'done' : undefined,
        // Forwarded because `activityUpdateSchema` declares all three and the
        // canonical interaction update accepts them, deriving `scheduledAt` from
        // `date`+`time`. They were validated here and then left out of this input.
        date: parsed.date,
        time: parsed.time ?? undefined,
        phoneNumber: parsed.phoneNumber,
        dealId: parsed.dealId ?? undefined,
        authorUserId: parsed.authorUserId ?? undefined,
        appearanceIcon: parsed.appearanceIcon,
        appearanceColor: parsed.appearanceColor,
        customFields: (parsed as Record<string, unknown>).customFields,
        customValues: (parsed as Record<string, unknown>).customValues,
      },
      ctx: adapterContext,
    })
    await guardResult.runAfterSuccess()

    return withAdapterHeaders(
      withOperationMetadata(
        NextResponse.json(withIgnoredFieldsReport({ ok: true }, { ignoredFields })),
        logEntry,
        { resourceKind: 'customers.activity', resourceId: parsed.id },
      ),
    )
  } catch (err) {
    if (isCrudHttpError(err)) {
      return withAdapterHeaders(
        NextResponse.json(err.body, { status: err.status, ...(err.headers ? { headers: err.headers } : {}) }),
      )
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return withAdapterHeaders(NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status }))
    }
    if (err instanceof z.ZodError) {
      return withAdapterHeaders(
        NextResponse.json({ error: 'Validation failed', details: err.issues }, { status: 400 }),
      )
    }
    logger.error('customers.activities.put failed', { err })
    return withAdapterHeaders(
      NextResponse.json({ error: 'Internal server error' }, { status: 500 }),
    )
  }
}

export async function DELETE(request: Request): Promise<Response> {
  try {
    const { commandContext, container, em, auth, selectedOrganizationId, scope, organizationIds } =
      await resolveCustomersRequestContext(request, { preserveScopeSelection: true })
    const flags = await resolveCustomerInteractionFeatureFlags(container, auth.tenantId)
    if (!flags.legacyAdapters) {
      return await legacyAdaptersDisabledResponse()
    }
    const validatedSelectedOrganizationId = await assertValidActivityOrganizationScope({
      request,
      auth,
      scope,
      selectedOrganizationId,
      clearCookieOnInvalidSelection: false,
    })
    const isUnrestricted = isUnrestrictedOrganizationScope({
      isSuperAdmin: auth.isSuperAdmin === true,
      allowedOrganizationIds: scope?.allowedIds,
    })
    const body = await readJsonSafe<Record<string, unknown>>(request, {})
    const parsed = activityDeleteBodySchema.parse(body)
    const guardUserId = resolveGuardUserId(auth)
    const guardResult = await runRouteMutationGuards({
      container,
      req: request,
      auth: {
        tenantId: auth.tenantId,
        organizationId: validatedSelectedOrganizationId,
        userId: guardUserId,
      },
      input: {
        resourceKind: 'customers.activity',
        resourceId: parsed.id,
        operation: 'delete',
        mutationPayload: parsed,
      },
    })
    if (!guardResult.ok) {
      return withAdapterHeaders(guardResult.response)
    }
    const commandBus = container.resolve('commandBus') as CommandBus
    const interactionId = flags.unified
      ? parsed.id
      : await resolveScopedCanonicalActivityTargetId(
          em,
          commandBus,
          commandContext,
          parsed.id,
          auth.tenantId,
          organizationIds,
          isUnrestricted,
          validatedSelectedOrganizationId,
        )
    const adapterContext = { ...commandContext, [LEGACY_ACTIVITY_WRITE]: true }
    const { logEntry } = await commandBus.execute('customers.interactions.delete', {
      input: { id: interactionId },
      ctx: adapterContext,
    })
    await guardResult.runAfterSuccess()
    return withAdapterHeaders(
      withOperationMetadata(
        NextResponse.json({ ok: true }),
        logEntry,
        { resourceKind: 'customers.activity', resourceId: parsed.id },
      ),
    )
  } catch (err) {
    if (isCrudHttpError(err)) {
      return withAdapterHeaders(
        NextResponse.json(err.body, { status: err.status, ...(err.headers ? { headers: err.headers } : {}) }),
      )
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return withAdapterHeaders(NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status }))
    }
    if (err instanceof z.ZodError) {
      return withAdapterHeaders(
        NextResponse.json({ error: 'Validation failed', details: err.issues }, { status: 400 }),
      )
    }
    logger.error('customers.activities.delete failed', { err })
    return withAdapterHeaders(
      NextResponse.json({ error: 'Internal server error' }, { status: 500 }),
    )
  }
}

const activityListItemSchema = z
  .object({
    id: z.string().uuid(),
    activityType: z.string(),
    subject: z.string().nullable().optional(),
    body: z.string().nullable().optional(),
    bodyFormat: interactionBodyFormatSchema.nullish(),
    occurredAt: z.string().nullable().optional(),
    createdAt: z.string(),
    updatedAt: z.string().nullable().optional(),
    appearanceIcon: z.string().nullable().optional(),
    appearanceColor: z.string().nullable().optional(),
    entityId: z.string().uuid().nullable().optional(),
    authorUserId: z.string().uuid().nullable().optional(),
    authorName: z.string().nullable().optional(),
    authorEmail: z.string().nullable().optional(),
    dealId: z.string().uuid().nullable().optional(),
    dealTitle: z.string().nullable().optional(),
    customValues: z.record(z.string(), z.unknown()).nullable().optional(),
    activityTypeLabel: z.string().nullable().optional(),
  })
  .passthrough()

const activityCreateResponseSchema = z.object({
  id: z.string().uuid().nullable(),
})

export const openApi: OpenApiRouteDoc = createCustomersCrudOpenApi({
  resourceName: 'Activity',
  querySchema: listSchema,
  listResponseSchema: createPagedListResponseSchema(activityListItemSchema),
  create: {
    schema: activityCreateBodySchema,
    responseSchema: activityCreateResponseSchema,
    description: 'DEPRECATED (sunset 2026-06-30): Creates a timeline activity. Use POST /api/customers/interactions instead.',
  },
  update: {
    schema: activityUpdateBodySchema,
    responseSchema: defaultOkResponseSchema,
    description: 'DEPRECATED (sunset 2026-06-30): Updates an activity. Use PUT /api/customers/interactions instead.',
  },
  del: {
    schema: activityDeleteBodySchema,
    responseSchema: defaultOkResponseSchema,
    description: 'DEPRECATED (sunset 2026-06-30): Deletes an activity. Use DELETE /api/customers/interactions instead.',
  },
})
