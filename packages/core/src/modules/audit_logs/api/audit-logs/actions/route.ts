import { NextResponse } from 'next/server'
import type { AwilixContainer } from 'awilix'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/shared/lib/auth/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveReadScope } from '@open-mercato/core/modules/directory/utils/readScope'
import type { FeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import type { EntityManager } from '@mikro-orm/postgresql'
import { loadAuditLogDisplayMaps } from '../display'
import { canViewTenantAuditLogs, requireResolvedTenantScope, validateAuditLogOrganizationIdBeforeNormalization } from '../readScope'
import { listActionLogsWithReadScope } from '@open-mercato/core/modules/audit_logs/lib/readScopeBridge'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { parseIdsParam } from '@open-mercato/shared/lib/crud/ids'
import { crudFormSectionSinkSnapshotProtocol } from '@open-mercato/shared/lib/crud/form-sections/protocol'
import { isRecord } from '@open-mercato/shared/lib/utils'
import { ACTION_LOG_FILTER_TYPES } from '@open-mercato/core/modules/audit_logs/lib/projections'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  actionLogBelongsToAuth,
  resolveActionLogActorSubject,
  resolveCanonicalAuthSubject,
  type CanonicalActorSubject,
} from '@open-mercato/shared/lib/commands/actor-subject'
import {
  commandRegistry,
  evaluateCommandReplayAuthorization,
  resolveEffectiveReplayScope,
  type CommandHandler,
  type CommandReplayOperation,
  type CommandRuntimeContext,
  type CommandUndoLogEntry,
  type ReplayAclSnapshot,
  type ReplayFeatureOrganizationAccess,
  type ReplayRbacService,
} from '@open-mercato/shared/lib/commands'
import { isAuditReplayScopeAuthorized } from '@open-mercato/core/modules/audit_logs/lib/replayAuthorization'
import { redactActionLogEntries } from '@open-mercato/core/modules/audit_logs/lib/actionLogRedaction'
import { createActionLabelLocalizer } from '@open-mercato/core/modules/audit_logs/lib/actionLabel'
import { applyResponseEnrichers } from '@open-mercato/shared/lib/crud/enricher-runner'
import { getEnrichersForEntity } from '@open-mercato/shared/lib/crud/enricher-registry'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const AUDIT_ACTION_LOG_ENRICHER_ENTITY = 'audit_logs.action_log'
const logger = createLogger('audit_logs').child({ component: 'actions-list' })

function publicActionLogContext(context: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!isRecord(context?.extensions)) return context
  const extensions = { ...context.extensions }
  let removedSnapshot = false
  for (const [ownerId, owner] of Object.entries(extensions)) {
    if (!isRecord(owner)) continue
    const entries = Object.entries(owner)
    const publicEntries = entries.filter(([, entry]) =>
      !isRecord(entry) || entry.protocol !== crudFormSectionSinkSnapshotProtocol)
    if (publicEntries.length === entries.length) continue
    removedSnapshot = true
    if (publicEntries.length) extensions[ownerId] = Object.fromEntries(publicEntries)
    else delete extensions[ownerId]
  }
  if (!removedSnapshot) return context
  const { extensions: _privateExtensions, ...otherContext } = context
  return Object.keys(extensions).length ? { ...otherContext, extensions } : otherContext
}

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['audit_logs.view_self'] },
}

const ACTION_TYPE_TOKENS = ACTION_LOG_FILTER_TYPES
const SORT_FIELDS = ['createdAt', 'user', 'action', 'field', 'source'] as const
const SORT_DIRECTIONS = ['asc', 'desc'] as const

const auditActionQuerySchema = z.object({
  organizationId: z.string().uuid().describe('Limit results to a specific organization').optional(),
  actorUserId: z
    .string()
    .describe('Filter logs created by specific actor IDs (honored only for callers holding `audit_logs.view_tenant` for the organization being read). Accepts a single UUID or a comma-separated UUID list.')
    .optional(),
  ids: z
    .string()
    .describe('Restrict results to these action log IDs (comma-separated UUIDs, at most 100). Actor and organization scoping still apply.')
    .optional(),
  resourceKind: z.string().describe('Filter by resource kind (e.g., "order", "product")').optional(),
  resourceId: z.string().describe('Filter by resource ID (UUID of the specific record)').optional(),
  actionType: z
    .string()
    .describe('Filter by action type (`create`, `edit`, `delete`, `assign`). Accepts a single value or a comma-separated list.')
    .optional(),
  fieldName: z
    .string()
    .describe('Filter to entries where the given field changed. Accepts a single field name or a comma-separated list.')
    .optional(),
  includeRelated: z
    .enum(['true', 'false'])
    .default('false')
    .describe('When `true`, also returns changes to child entities linked via parentResourceKind/parentResourceId')
    .optional(),
  includeTotal: z
    .enum(['true', 'false'])
    .default('false')
    .describe('When `true`, the response includes the filtered total count.')
    .optional(),
  undoableOnly: z
    .enum(['true', 'false'])
    .default('false')
    .describe('When `true`, only undoable actions are returned')
    .optional(),
  limit: z
    .string()
    .describe('Maximum number of records to return (default 50, max 1000). Ignored when `pageSize` is sent.')
    .optional(),
  offset: z
    .string()
    .describe('Zero-based record offset for pagination (legacy — prefer page/pageSize). Takes precedence over `page` when both are sent.')
    .optional(),
  page: z.string().describe('Page number (default 1). Ignored when `offset` is sent.').optional(),
  pageSize: z.string().describe('Page size (default 50, max 200). Takes precedence over `limit` when both are sent.').optional(),
  sortField: z
    .enum(SORT_FIELDS)
    .describe('Sort field: `createdAt`, `user`, `action`, `field`, or `source`.')
    .optional(),
  sortDir: z
    .enum(SORT_DIRECTIONS)
    .describe('Sort direction: `asc` or `desc`.')
    .optional(),
  before: z.string().describe('Return actions created before this ISO-8601 timestamp').optional(),
  after: z.string().describe('Return actions created after this ISO-8601 timestamp').optional(),
})

const auditActionItemSchema = z.object({
  id: z.string(),
  commandId: z.string(),
  actionLabel: z.string().nullable(),
  executionState: z.enum(['done', 'undone', 'failed', 'redone']),
  actorUserId: z.string().uuid().nullable(),
  actorUserName: z.string().nullable(),
  tenantId: z.string().uuid().nullable(),
  tenantName: z.string().nullable(),
  organizationId: z.string().uuid().nullable(),
  organizationName: z.string().nullable(),
  resourceKind: z.string().nullable(),
  resourceId: z.string().nullable(),
  parentResourceKind: z.string().nullable().optional(),
  parentResourceId: z.string().nullable().optional(),
  undoToken: z.string().nullable(),
  strippedAt: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  snapshotBefore: z.unknown().nullable(),
  snapshotAfter: z.unknown().nullable(),
  changes: z.record(z.string(), z.unknown()).nullable(),
  context: z.record(z.string(), z.unknown()).nullable(),
  canUndo: z.boolean().optional(),
  canRedo: z.boolean().optional(),
})

const auditActionResponseSchema = z.object({
  items: z.array(auditActionItemSchema),
  canViewTenant: z.boolean().describe('Whether the caller holds `audit_logs.view_tenant` for the organization this request read'),
  page: z.number().int(),
  pageSize: z.number().int(),
  total: z.number().int(),
  totalPages: z.number().int(),
})

const errorSchema = z.object({
  error: z.string(),
})

function parseDate(value: string | null): Date | undefined {
  if (!value) return undefined
  const ts = Date.parse(value)
  if (Number.isNaN(ts)) return undefined
  return new Date(ts)
}

function parseOptionalInteger(param: string | null, { min, max }: { min: number; max: number }): number | undefined {
  if (param === null || param.trim() === '') return undefined
  const value = Number(param)
  if (!Number.isFinite(value)) return undefined
  return Math.min(Math.max(Math.trunc(value), min), max)
}

function splitCsv(value: string | null): string[] {
  if (!value) return []
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
}

function parseActionTypes(param: string | null) {
  return splitCsv(param).filter((value): value is (typeof ACTION_TYPE_TOKENS)[number] =>
    ACTION_TYPE_TOKENS.includes(value as (typeof ACTION_TYPE_TOKENS)[number]),
  )
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const canonicalAuthSubject = resolveCanonicalAuthSubject(auth)
  if (!canonicalAuthSubject) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const tenantScopeGuard = requireResolvedTenantScope(auth)
  if (tenantScopeGuard) return tenantScopeGuard

  const container = await createRequestContainer()
  const url = new URL(req.url)
  const queryOrgId = url.searchParams.get('organizationId')
  const { scope: readScope, organizationId, featureContext } = await resolveReadScope({
    container,
    auth,
    request: req,
    requestedOrganizationId: queryOrgId,
  })
  try {
    // The read predicate already intersects visibility. Do not select a home organization for a list.
    resolveSingleOrganizationIdOrDeny(featureContext.scope, null)
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    throw err
  }

  const rbac = (container.resolve('rbacService') as RbacService)
  const actionLogs = (container.resolve('actionLogService') as ActionLogService)
  const em = (container.resolve('em') as EntityManager)

  const actorQuery = url.searchParams.get('actorUserId')
  const ids = parseIdsParam(url.searchParams.get('ids'), 100)
  const resourceKind = url.searchParams.get('resourceKind') ?? undefined
  const resourceId = url.searchParams.get('resourceId') ?? undefined
  const actionTypes = parseActionTypes(url.searchParams.get('actionType'))
  const fieldNames = splitCsv(url.searchParams.get('fieldName'))
  const includeRelated = parseBooleanToken(url.searchParams.get('includeRelated')) === true
  const includeTotal = parseBooleanToken(url.searchParams.get('includeTotal')) === true
  const undoableOnly = parseBooleanToken(url.searchParams.get('undoableOnly')) === true
  const limit = parseOptionalInteger(url.searchParams.get('limit'), { min: 1, max: 1000 })
  const offset = parseOptionalInteger(url.searchParams.get('offset'), { min: 0, max: Number.MAX_SAFE_INTEGER })
  const page = parseOptionalInteger(url.searchParams.get('page'), { min: 1, max: 1000000 })
  const pageSize = parseOptionalInteger(url.searchParams.get('pageSize'), { min: 1, max: 200 })
  const sortField = SORT_FIELDS.find((value) => value === url.searchParams.get('sortField')) ?? 'createdAt'
  const sortDir = SORT_DIRECTIONS.find((value) => value === url.searchParams.get('sortDir')) ?? 'desc'
  const before = parseDate(url.searchParams.get('before'))
  const after = parseDate(url.searchParams.get('after'))

  const canViewTenant = await canViewTenantAuditLogs({ rbac, auth, organizationId, requestedOrganizationId: queryOrgId })

  const actorSubject = canViewTenant ? undefined : canonicalAuthSubject.subject
  let actorUserId: string | undefined
  let actorUserIds: string[] | undefined
  if (canViewTenant && actorQuery) {
    const parsedActorUserIds = splitCsv(actorQuery)
    if (parsedActorUserIds.length === 1) {
      actorUserId = parsedActorUserIds[0]
    } else if (parsedActorUserIds.length > 1) {
      actorUserId = undefined
      actorUserIds = parsedActorUserIds
    }
  }

  const listFilters = {
    actorSubject,
    actorUserId,
    actorUserIds,
    ids: ids.length > 0 ? ids : undefined,
    resourceKind,
    resourceId,
    actionTypes,
    fieldNames,
    includeRelated,
    undoableOnly,
    sortField,
    sortDir,
    limit,
    offset,
    page,
    pageSize,
    before,
    after,
  }

  // includeTotal flag is retained for backward compatibility but page-based pagination
  // always returns total/totalPages from the list query's findAndCount.
  void includeTotal
  let list: Awaited<ReturnType<ActionLogService['listScoped']>>
  try {
    validateAuditLogOrganizationIdBeforeNormalization(organizationId)
    list = await listActionLogsWithReadScope(actionLogs, readScope, listFilters)
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: 'Validation failed', details: err.issues }, { status: 400 })
    }
    throw err
  }

  const { locale, dict, translate } = await resolveTranslations()

  // Redaction is a generic extension point an optional module (e.g. `customers`)
  // registers into (#8887, #8978) — this route never statically imports or names
  // that module (see `packages/core/AGENTS.md` § Cross-Module Coupling and
  // `audit_logs/lib/actionLogRedaction.ts`).
  let redactedItems: Awaited<ReturnType<typeof redactActionLogEntries>>
  try {
    redactedItems = await redactActionLogEntries(
      container,
      em,
      { tenantId: auth.tenantId ?? '', organizationId: organizationId ?? null },
      auth.sub,
      list.items,
    )
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    throw err
  }

  const displayMaps = await loadAuditLogDisplayMaps(em, redactedItems, { translate })
  const localizeActionLabel = redactedItems.length > 0
    ? await createActionLabelLocalizer({ viewerLocale: locale, viewerDict: dict })
    : (entry: { commandId: string; actionLabel: string | null }) => entry.actionLabel

  const { canUndoById, canRedoById } = await computeReplayEligibility({
    rawItems: list.items,
    redactedItems,
    auth,
    canonicalAuthSubject,
    featureContext,
    rbac,
    em,
    container,
    request: req,
  })

  const items = redactedItems.map((entry) => ({
    id: entry.id,
    commandId: entry.commandId,
    actionLabel: localizeActionLabel({ commandId: entry.commandId, actionLabel: entry.actionLabel }),
    executionState: entry.executionState === 'redoing' ? 'redone' : entry.executionState,
    actorUserId: entry.actorUserId,
    actorUserName: entry.actorUserId ? displayMaps.actors[entry.id] ?? null : null,
    tenantId: entry.tenantId,
    tenantName: entry.tenantId ? displayMaps.tenants[entry.tenantId] ?? null : null,
    organizationId: entry.organizationId,
    organizationName: entry.organizationId ? displayMaps.organizations[entry.organizationId] ?? null : null,
    resourceKind: entry.resourceKind,
    resourceId: entry.resourceId,
    parentResourceKind: entry.parentResourceKind,
    parentResourceId: entry.parentResourceId,
    undoToken: entry.undoToken,
    strippedAt: entry.strippedAt ? (entry.strippedAt.toISOString?.() ?? String(entry.strippedAt)) : null,
    createdAt: entry.createdAt?.toISOString?.() ?? entry.createdAt,
    updatedAt: entry.updatedAt?.toISOString?.() ?? entry.updatedAt,
    snapshotBefore: entry.snapshotBefore,
    snapshotAfter: entry.snapshotAfter,
    changes: entry.changesJson,
    context: publicActionLogContext(entry.contextJson),
    canUndo: canUndoById.get(entry.id) ?? false,
    canRedo: canRedoById.get(entry.id) ?? false,
  }))

  const enrichedItems = await enrichActionItems(items, {
    rbac,
    em,
    container,
    userId: auth.sub,
    tenantId: auth.tenantId ?? null,
    organizationId: organizationId ?? null,
  })

  return NextResponse.json({
    items: enrichedItems,
    canViewTenant,
    page: list.page,
    pageSize: list.pageSize,
    total: list.total,
    totalPages: list.totalPages,
  })
}

type ActionLogRowLike = CommandUndoLogEntry & {
  id: string
  executionState: string
  undoToken?: string | null
  strippedAt?: Date | string | null
  updatedAt?: Date | string | null
}

function buildActionResourceKey(entry: { resourceKind?: string | null; resourceId?: string | null }): string | null {
  const kind = typeof entry.resourceKind === 'string' ? entry.resourceKind.trim() : ''
  const id = typeof entry.resourceId === 'string' ? entry.resourceId.trim() : ''
  if (!kind && !id) return null
  return `${kind}::${id}`
}

function toTimestampMs(value: Date | string | null | undefined): number {
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? ms : 0
  }
  if (typeof value === 'string') {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : 0
  }
  return 0
}

function buildFeatureSetCacheKey(required: readonly string[]): string {
  return [...new Set(required)].sort((left, right) => left.localeCompare(right)).join('\0')
}

function createMemoizedReplayRbac(rbac: RbacService): ReplayRbacService {
  const aclCache = new Map<string, Promise<ReplayAclSnapshot>>()
  const featuresCache = new Map<string, Promise<boolean>>()
  const orgAccessCache = new Map<string, Promise<ReplayFeatureOrganizationAccess>>()

  const memoizedLoadAcl = (
    invoke: () => Promise<ReplayAclSnapshot>,
    userId: string,
    scope: {
      tenantId: string | null
      organizationId: string | null
      tenantWide?: boolean
      includeDeletedOrganization?: boolean
    },
  ): Promise<ReplayAclSnapshot> => {
    const key = `${userId}\0${scope.tenantId ?? ''}\0${scope.organizationId ?? ''}\0${scope.tenantWide ? '1' : '0'}\0${scope.includeDeletedOrganization ? '1' : '0'}`
    const cached = aclCache.get(key)
    if (cached) return cached
    const pending = invoke().catch((err) => {
      aclCache.delete(key)
      throw err
    })
    aclCache.set(key, pending)
    return pending
  }

  const memoizedHasAllFeatures = (
    invoke: () => Promise<boolean>,
    userId: string,
    required: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ): Promise<boolean> => {
    const key = `${userId}\0${scope.tenantId ?? ''}\0${scope.organizationId ?? ''}\0${buildFeatureSetCacheKey(required)}`
    const cached = featuresCache.get(key)
    if (cached) return cached
    const pending = invoke().catch((err) => {
      featuresCache.delete(key)
      throw err
    })
    featuresCache.set(key, pending)
    return pending
  }

  const memoizedOrgAccess = (
    invoke: () => Promise<ReplayFeatureOrganizationAccess>,
    userId: string,
    required: readonly string[],
    input: { tenantId: string | null },
  ): Promise<ReplayFeatureOrganizationAccess> => {
    const key = `${userId}\0${input.tenantId ?? ''}\0${buildFeatureSetCacheKey(required)}`
    const cached = orgAccessCache.get(key)
    if (cached) return cached
    const pending = invoke().catch((err) => {
      orgAccessCache.delete(key)
      throw err
    })
    orgAccessCache.set(key, pending)
    return pending
  }

  return new Proxy(rbac as unknown as Record<string | symbol, unknown>, {
    get(target, prop) {
      if (prop === 'loadAcl' && typeof target.loadAcl === 'function') {
        const fn = target.loadAcl as NonNullable<ReplayRbacService['loadAcl']>
        return (
          userId: string,
          scope: {
            tenantId: string | null
            organizationId: string | null
            tenantWide?: boolean
            includeDeletedOrganization?: boolean
          },
        ) => memoizedLoadAcl(() => fn.call(target, userId, scope), userId, scope)
      }
      if (prop === 'loadAclWithEntityManager' && typeof target.loadAclWithEntityManager === 'function') {
        const fn = target.loadAclWithEntityManager as NonNullable<ReplayRbacService['loadAclWithEntityManager']>
        return (
          emArg: unknown,
          userId: string,
          scope: {
            tenantId: string | null
            organizationId: string | null
            tenantWide?: boolean
            includeDeletedOrganization?: boolean
          },
        ) => memoizedLoadAcl(() => fn.call(target, emArg, userId, scope), userId, scope)
      }
      if (prop === 'userHasAllFeatures' && typeof target.userHasAllFeatures === 'function') {
        const fn = target.userHasAllFeatures as NonNullable<ReplayRbacService['userHasAllFeatures']>
        return (
          userId: string,
          required: string[],
          scope: { tenantId: string | null; organizationId: string | null },
        ) => memoizedHasAllFeatures(() => fn.call(target, userId, required, scope), userId, required, scope)
      }
      if (prop === 'userHasAllFeaturesWithEntityManager' && typeof target.userHasAllFeaturesWithEntityManager === 'function') {
        const fn = target.userHasAllFeaturesWithEntityManager as NonNullable<ReplayRbacService['userHasAllFeaturesWithEntityManager']>
        return (
          emArg: unknown,
          userId: string,
          required: string[],
          scope: { tenantId: string | null; organizationId: string | null },
        ) => memoizedHasAllFeatures(() => fn.call(target, emArg, userId, required, scope), userId, required, scope)
      }
      if (prop === 'resolveFeatureOrganizationAccess' && typeof target.resolveFeatureOrganizationAccess === 'function') {
        const fn = target.resolveFeatureOrganizationAccess as NonNullable<ReplayRbacService['resolveFeatureOrganizationAccess']>
        return (
          userId: string,
          required: readonly string[],
          input: { tenantId: string | null },
        ) => memoizedOrgAccess(() => fn.call(target, userId, required, input), userId, required, input)
      }
      if (prop === 'resolveFeatureOrganizationAccessWithEntityManager' && typeof target.resolveFeatureOrganizationAccessWithEntityManager === 'function') {
        const fn = target.resolveFeatureOrganizationAccessWithEntityManager as NonNullable<ReplayRbacService['resolveFeatureOrganizationAccessWithEntityManager']>
        return (
          emArg: unknown,
          userId: string,
          required: readonly string[],
          input: { tenantId: string | null },
        ) => memoizedOrgAccess(() => fn.call(target, emArg, userId, required, input), userId, required, input)
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as unknown as ReplayRbacService
}

async function checkMemoizedAuditFeature(
  rbac: ReplayRbacService,
  em: EntityManager,
  userId: string,
  feature: string,
  scope: { tenantId: string | null; organizationId: string | null },
): Promise<boolean> {
  if (typeof rbac.userHasAllFeatures === 'function') {
    return rbac.userHasAllFeatures(userId, [feature], scope)
  }
  if (typeof rbac.userHasAllFeaturesWithEntityManager === 'function') {
    return rbac.userHasAllFeaturesWithEntityManager(em, userId, [feature], scope)
  }
  return false
}

async function computeReplayEligibility(args: {
  rawItems: readonly ActionLogRowLike[]
  redactedItems: readonly ActionLogRowLike[]
  auth: NonNullable<AuthContext>
  canonicalAuthSubject: CanonicalActorSubject
  featureContext: FeatureCheckContext
  rbac: RbacService
  em: EntityManager
  container: AwilixContainer
  request: Request
}): Promise<{
  canUndoById: Map<string, boolean>
  canRedoById: Map<string, boolean>
}> {
  const canUndoById = new Map<string, boolean>()
  const canRedoById = new Map<string, boolean>()

  const latestUndoableByResource = new Map<string, { id: string; ts: number }>()
  let fallbackLatestUndoable: { id: string; ts: number } | null = null
  const latestUndoneByResource = new Map<string, { id: string; ts: number }>()
  let fallbackLatestUndone: { id: string; ts: number } | null = null

  for (const entry of args.redactedItems) {
    const key = buildActionResourceKey(entry)
    if (entry.executionState === 'done' && entry.undoToken && !entry.strippedAt) {
      const ts = toTimestampMs(entry.createdAt)
      if (key) {
        const existing = latestUndoableByResource.get(key)
        if (!existing || ts > existing.ts) {
          latestUndoableByResource.set(key, { id: entry.id, ts })
        }
      } else if (!fallbackLatestUndoable || ts > fallbackLatestUndoable.ts) {
        fallbackLatestUndoable = { id: entry.id, ts }
      }
    } else if (entry.executionState === 'undone' && !entry.strippedAt) {
      const ts = toTimestampMs(entry.updatedAt)
      if (key) {
        const existing = latestUndoneByResource.get(key)
        if (!existing || ts > existing.ts) {
          latestUndoneByResource.set(key, { id: entry.id, ts })
        }
      } else if (!fallbackLatestUndone || ts > fallbackLatestUndone.ts) {
        fallbackLatestUndone = { id: entry.id, ts }
      }
    }
  }

  const undoCandidateIds = new Set<string>(
    Array.from(latestUndoableByResource.values(), (entry) => entry.id),
  )
  if (fallbackLatestUndoable) undoCandidateIds.add(fallbackLatestUndoable.id)

  const redoCandidateIds = new Set<string>(
    Array.from(latestUndoneByResource.values(), (entry) => entry.id),
  )
  if (fallbackLatestUndone) redoCandidateIds.add(fallbackLatestUndone.id)

  if (undoCandidateIds.size === 0 && redoCandidateIds.size === 0) {
    return { canUndoById, canRedoById }
  }

  const rawById = new Map<string, ActionLogRowLike>()
  for (const raw of args.rawItems) {
    rawById.set(raw.id, raw)
  }

  const memoizedRbac = createMemoizedReplayRbac(args.rbac)
  const previewContainer = new Proxy(args.container as unknown as Record<string | symbol, unknown>, {
    get(target, prop) {
      if (prop === 'resolve') {
        const resolveFn = target.resolve as (token: string, opts?: unknown) => unknown
        return (token: string, opts?: unknown) => {
          if (token === 'rbacService') return memoizedRbac
          return resolveFn.call(target, token, opts)
        }
      }
      if (prop === 'hasRegistration' && typeof target.hasRegistration === 'function') {
        const hasFn = target.hasRegistration as (token: string) => boolean
        return (token: string) => token === 'rbacService' || hasFn.call(target, token)
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as unknown as AwilixContainer

  const previewCtx: CommandRuntimeContext = {
    container: previewContainer,
    auth: args.auth,
    organizationScope: args.featureContext.scope,
    selectedOrganizationId: args.featureContext.scope.selectedId ?? args.featureContext.organizationId ?? null,
    organizationIds: args.featureContext.scope.filterIds ?? null,
    request: args.request,
  }

  let singleOrganizationId: string | null = args.featureContext.organizationId ?? null
  let singleOrgAllowed = true
  if (singleOrganizationId === null) {
    try {
      singleOrganizationId = resolveSingleOrganizationIdOrDeny(args.featureContext.scope, args.auth)
    } catch {
      singleOrganizationId = null
      singleOrgAllowed = false
    }
  }

  const handlerCache = new Map<string, Promise<CommandHandler<unknown, unknown> | null>>()
  const loadHandlerCached = (commandId: string): Promise<CommandHandler<unknown, unknown> | null> => {
    const cached = handlerCache.get(commandId)
    if (cached) return cached
    const pending = commandRegistry.load(commandId).catch((err) => {
      handlerCache.delete(commandId)
      throw err
    })
    handlerCache.set(commandId, pending)
    return pending
  }

  const evaluateCandidate = async (
    rawLog: ActionLogRowLike | undefined,
    operation: CommandReplayOperation,
  ): Promise<boolean> => {
    if (!rawLog) return false
    try {
      const selfFeature = operation === 'undo' ? 'audit_logs.undo_self' : 'audit_logs.redo_self'
      const tenantFeature = operation === 'undo' ? 'audit_logs.undo_tenant' : 'audit_logs.redo_tenant'
      const auditFeatureScope = {
        tenantId: args.auth.tenantId ?? null,
        organizationId: args.featureContext.organizationId ?? null,
      }

      const canSelf = await checkMemoizedAuditFeature(
        memoizedRbac,
        args.em,
        args.auth.sub,
        selfFeature,
        auditFeatureScope,
      )
      if (!canSelf) return false

      const targetActorSubject = resolveActionLogActorSubject(rawLog)
      const isLegacyApiKeyOwner = rawLog.actorUserId === args.canonicalAuthSubject.storageId
        && args.canonicalAuthSubject.kind === 'api_key'
        && rawLog.contextJson?.actorSubject === undefined
      if (rawLog.actorUserId && !targetActorSubject && !isLegacyApiKeyOwner) {
        return false
      }

      const canTenant = await checkMemoizedAuditFeature(
        memoizedRbac,
        args.em,
        args.auth.sub,
        tenantFeature,
        auditFeatureScope,
      )
      if (rawLog.actorUserId && !actionLogBelongsToAuth(rawLog, args.auth) && !canTenant) {
        return false
      }
      if (rawLog.tenantId && rawLog.tenantId !== (args.auth.tenantId ?? null)) {
        return false
      }
      if (!canTenant && !singleOrgAllowed) {
        return false
      }

      const commandId = typeof rawLog.commandId === 'string' ? rawLog.commandId.trim() : ''
      if (!commandId) return false
      const handler = await loadHandlerCached(commandId)
      if (!handler) return false

      const resolvedScope = await resolveEffectiveReplayScope({
        policy: handler.replayAuthorization,
        operation,
        ctx: previewCtx,
        logEntry: rawLog,
        em: args.em,
      })

      const scopedOrgId = canTenant ? (args.featureContext.organizationId ?? null) : singleOrganizationId
      const auditScopeOk = await isAuditReplayScopeAuthorized({
        em: args.em,
        rbac: memoizedRbac,
        auth: args.auth,
        log: rawLog,
        scope: args.featureContext.scope,
        organizationId: scopedOrgId,
        canReplayTenant: canTenant,
        selfFeature,
        tenantFeature,
        targetOrganizationId: resolvedScope.organizationId,
        isTenantWide: resolvedScope.isTenantWide,
        personalNullOrgSelfReplay: resolvedScope.personalNullOrgSelfReplay,
        includeDeletedOrganization: resolvedScope.includeDeletedOrganization,
        recordedParentOrganizationId: resolvedScope.recordedParentOrganizationId,
        useEntityManager: false,
      })
      if (!auditScopeOk) return false

      const evaluation = await evaluateCommandReplayAuthorization({
        handler,
        operation,
        logEntry: rawLog,
        ctx: previewCtx,
        em: args.em,
        rbacService: memoizedRbac,
        mode: 'preview',
        preResolvedScope: resolvedScope,
      })
      return evaluation.allowed
    } catch (err) {
      if (!isCrudHttpError(err)) {
        logger.warn('Failed to evaluate action replay eligibility', {
          err,
          logId: rawLog.id,
          commandId: rawLog.commandId,
          operation,
        })
        reportTelemetryError(err, {
          module: 'audit_logs',
          code: 'audit_logs.replay_preview_evaluation_failed',
          attributes: { operation, commandId: rawLog.commandId },
        })
      }
      return false
    }
  }

  for (const id of undoCandidateIds) {
    canUndoById.set(id, await evaluateCandidate(rawById.get(id), 'undo'))
  }
  for (const id of redoCandidateIds) {
    canRedoById.set(id, await evaluateCandidate(rawById.get(id), 'redo'))
  }

  return { canUndoById, canRedoById }
}

/**
 * Runs only the enrichers registered for `audit_logs.action_log` itself; wildcard
 * enrichers are excluded so the audit list does not inherit unrelated per-entity work.
 */
async function enrichActionItems<T extends Record<string, unknown>>(
  items: T[],
  ctx: {
    rbac: RbacService
    em: EntityManager
    container: unknown
    userId: string
    tenantId: string | null
    organizationId: string | null
  },
): Promise<T[]> {
  if (items.length === 0) return items
  const entries = getEnrichersForEntity(AUDIT_ACTION_LOG_ENRICHER_ENTITY).filter(
    (entry) => entry.enricher.targetEntity === AUDIT_ACTION_LOG_ENRICHER_ENTITY,
  )
  if (entries.length === 0) return items
  let grantedFeatures: string[] | undefined
  try {
    grantedFeatures = await ctx.rbac.getGrantedFeatures(ctx.userId, {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
    })
  } catch {
    grantedFeatures = undefined
  }
  const enriched = await applyResponseEnrichers(items, AUDIT_ACTION_LOG_ENRICHER_ENTITY, {
    tenantId: ctx.tenantId ?? '',
    organizationId: ctx.organizationId ?? '',
    userId: ctx.userId,
    em: ctx.em,
    container: ctx.container,
    userFeatures: grantedFeatures,
  }, entries)
  return enriched.items
}

export const openApi: OpenApiRouteDoc = {
  summary: 'List action audit logs',
  description: 'Retrieve recent state-changing actions with undo/redo metadata for the current tenant.',
  methods: {
    GET: {
      summary: 'Fetch action logs',
      description:
        'Returns recent action audit log entries. Tenant administrators can widen the scope to other actors or organizations, and callers can optionally restrict results to undoable actions. Items may carry `_`-prefixed fields added by response enrichers that explicitly target `audit_logs.action_log` (wildcard enrichers do not run here).',
      query: auditActionQuerySchema,
      responses: [
        { status: 200, description: 'Action logs retrieved successfully', schema: auditActionResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid filter values', schema: errorSchema },
        { status: 401, description: 'Authentication required', schema: errorSchema },
        { status: 403, description: 'Caller has no resolved tenant scope and is not a superadmin, or its organization scope is explicitly empty', schema: errorSchema },
        { status: 500, description: 'A registered action-log redactor failed; no entries are returned (code ACTION_LOG_REDACTION_FAILED)', schema: errorSchema },
      ],
    },
  },
}
