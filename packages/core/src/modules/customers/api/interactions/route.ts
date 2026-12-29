import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { sql, type RawBuilder, type SqlBool } from 'kysely'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { CrudHttpError, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { loadCustomFieldValues } from '@open-mercato/shared/lib/crud/custom-fields'
import { normalizeCustomFieldResponse } from '@open-mercato/shared/lib/custom-fields/normalize'
import { applyResponseEnrichers } from '@open-mercato/shared/lib/crud/enricher-runner'
import type { EnricherContext } from '@open-mercato/shared/lib/crud/response-enricher'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { resolveEncryptedFieldNames, resolveEncryptedSortMaxRows } from '@open-mercato/shared/lib/query/encrypted-sort'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { parseCommaSeparatedList } from '@open-mercato/shared/lib/string'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CustomerDeal, CustomerEntity, CustomerInteraction, type CustomerInteractionMeetingDetails } from '../../data/entities'
import { interactionUserKey, loadInteractionAuthors } from '../../lib/interactionUsers'
import { calendarTimezoneSchema, interactionBodyFormatSchema, interactionCreateSchema, interactionMeetingDetailsSchema, interactionUpdateSchema, type InteractionBodyFormat } from '../../data/validators'
import { parseScopedCommandInput } from '../utils'
import {
  createCustomersCrudOpenApi,
  defaultOkResponseSchema,
} from '../openapi'
import { CUSTOMER_INTERACTION_ENTITY_ID } from '../../lib/interactionCompatibility'
import { applyEmailVisibilityFilter } from '../../lib/visibilityFilter'
import { listGrantsForViewer, listSharedChannelIds } from '../../lib/conversationShares'
import { mapWithConcurrency } from '@open-mercato/shared/lib/query/bounded-decrypt'
import { type EncryptedSortCandidate, matchesDecryptedActor, matchesDecryptedSearch, resolveEncryptedSearchMaxRows, resolveEncryptedSortPage } from './encryptedSortPage'
import { createDecryptedFieldsOverlay } from './decryptedFields'
import { resolveEncryptedFieldsAcrossOrganizations } from './encryptedScopeFields'
import { resolveInteractionCreateOrganization } from './createOrganization'
import { resolveCanonicalActivityTargetId } from '../../lib/legacyActivityBridge'
import { callerCanViewDealTitles } from '../../lib/detailViewAccess'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'

const logger = createLogger('customers')

const rawBodySchema = z.object({}).passthrough()

const interactionSortFieldSchema = z.enum([
  'scheduledAt',
  'occurredAt',
  'createdAt',
  'updatedAt',
  'status',
  'priority',
  'interactionType',
  'title',
  'activityDate',
])

export const listSchema = z
  .object({
    limit: z.coerce.number().min(1).max(100).default(25),
    cursor: z.string().optional(),
    entityId: z.string().uuid().optional(),
    includeLinked: z.enum(['true', 'false']).optional().describe('When true alongside entityId, also returns interactions referencing the person in linked_entities.'),
    dealId: z.string().uuid().optional(),
    organizationId: z.string().uuid().toLowerCase().optional().describe('Restricts results to one organization in the current read scope.'),
    actorUserId: z.string().uuid().optional().describe('Matches the interaction owner or an internal participant.'),
    status: z.string().optional(),
    excludeStatus: z.string().optional(),
    interactionType: z.string().optional(),
    type: z.string().optional(),
    excludeInteractionType: z.string().optional(),
    search: z.string().trim().min(1).optional(),
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
    overlap: z.enum(['true', 'false']).optional().describe('Uses half-open appointment overlap. Requires an increasing from/to range.'),
    overlapTimezone: calendarTimezoneSchema.optional().describe('IANA time zone used for all-day appointments without a recognized stored zone. Defaults to UTC.'),
    recurrenceMasters: z.enum(['true', 'false']).optional(),
    pinned: z.enum(['true', 'false']).optional(),
    sortField: interactionSortFieldSchema.optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .passthrough()
  .refine(({ overlap, from, to }) => overlap !== 'true' || (from !== undefined && to !== undefined && from < to), {
    path: ['to'],
    message: 'customers.errors.invalid_date_time',
  })

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.interactions.view'] },
  POST: { requireAuth: true, requireFeatures: ['customers.interactions.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['customers.interactions.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['customers.interactions.manage'] },
}

export const metadata = routeMetadata

const crud = makeCrudRoute({
  metadata: routeMetadata,
  orm: {
    entity: CustomerInteraction,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  enrichers: { entityId: 'customers.interaction' },
  indexer: {
    entityType: 'customers:customer_interaction',
  },
  actions: {
    create: {
      commandId: 'customers.interactions.create',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const normalizedRaw =
          raw && typeof raw === 'object'
            ? await resolveInteractionCreateOrganization(raw as Record<string, unknown>, ctx)
            : {}
        return parseScopedCommandInput(interactionCreateSchema, normalizedRaw, ctx, translate)
      },
      response: ({ result }) => ({ id: result?.interactionId ?? result?.id ?? null }),
      status: 201,
    },
    update: {
      commandId: 'customers.interactions.update',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const parsed = parseScopedCommandInput(interactionUpdateSchema, raw ?? {}, ctx, translate, {
          organizationForbiddenError: () => notFound(translate('customers.errors.interaction_not_found', 'Interaction not found')),
        })
        // Bridge legacy `customer_activities` rows into `customer_interactions`
        // before the canonical update runs so historical activities (#1807)
        // remain editable through the new dialog. No-op when the canonical
        // record already exists.
        const tenantId = ctx.auth?.tenantId ?? null
        if (typeof parsed.id === 'string' && tenantId) {
          try {
            const em = ctx.container.resolve('em') as EntityManager
            const commandBus = ctx.container.resolve('commandBus') as CommandBus
            const commandContext: CommandRuntimeContext = {
              container: ctx.container,
              auth: ctx.auth ?? null,
              organizationScope: ctx.organizationScope ?? null,
              selectedOrganizationId: ctx.selectedOrganizationId ?? null,
              organizationIds: ctx.organizationIds ?? null,
              request: ctx.request,
            }
            await resolveCanonicalActivityTargetId(em, commandBus, commandContext, parsed.id, tenantId)
          } catch (err) {
            // Bridging is best-effort; downstream lookup will surface a 404
            // when neither canonical nor legacy rows exist.
            logger.warn('Legacy interaction bridge failed', { component: 'interactions.put', id: parsed.id, err })
          }
        }
        return parsed
      },
      response: () => ({ ok: true }),
    },
    delete: {
      commandId: 'customers.interactions.delete',
      schema: rawBodySchema,
      mapInput: async ({ parsed, ctx }) => {
        const { translate } = await resolveTranslations()
        const id =
          parsed?.body?.id ??
          parsed?.id ??
          parsed?.query?.id ??
          (ctx.request ? new URL(ctx.request.url).searchParams.get('id') : null)
        if (!id) {
          throw new CrudHttpError(400, {
            error: translate('customers.errors.interaction_required', 'Interaction id is required'),
          })
        }
        return { id }
      },
      response: () => ({ ok: true }),
    },
  },
})

const { POST, PUT, DELETE } = crud

export { POST, PUT, DELETE }

type InteractionListRow = {
  id: string
  entity_id: string | null
  deal_id: string | null
  interaction_type: string
  title: string | null
  body: string | null
  body_format: InteractionBodyFormat | null
  status: string
  scheduled_at: Date | null
  occurred_at: Date | null
  priority: number | null
  author_user_id: string | null
  owner_user_id: string | null
  external_message_id: string | null
  appearance_icon: string | null
  appearance_color: string | null
  source: string | null
  timezone: string | null
  duration_minutes: number | null
  location: string | null
  meeting_url: string | null
  meeting_provider: string | null
  meeting_details: CustomerInteractionMeetingDetails | null
  all_day: boolean | null
  recurrence_rule: string | null
  recurrence_end: Date | null
  participants: Array<{ userId?: string; name?: string; email?: string; status?: string; role?: string; rsvpStatus?: string }> | null
  reminder_minutes: number | null
  visibility: string | null
  /** Denormalized channel — the shared-team-mailbox arm keys on this, not on the author. */
  channel_id: string | null
  linked_entities: Array<{ id: string; type: string; label: string }> | null
  guest_permissions: { canInviteOthers?: boolean; canModify?: boolean; canSeeList?: boolean } | null
  pinned: boolean
  organization_id: string
  tenant_id: string
  created_at: Date
  updated_at: Date
  __sort_value: string | number | Date | null
}

type CursorPayload = {
  id: string
  sortValue: string | number | null
}

type RbacServiceLike = {
  getGrantedFeatures?: (userId: string, input: { tenantId: string | null; organizationId: string | null }) => Promise<string[]>
}

const cursorSchema = z.object({
  id: z.string().uuid(),
  sortValue: z.union([z.string(), z.number(), z.null()]),
})

const interactionSortConfig = {
  scheduledAt: { column: 'scheduled_at', type: 'date' as const, defaultDir: 'asc' as const },
  occurredAt: { column: 'occurred_at', type: 'date' as const, defaultDir: 'desc' as const },
  createdAt: { column: 'created_at', type: 'date' as const, defaultDir: 'desc' as const },
  updatedAt: { column: 'updated_at', type: 'date' as const, defaultDir: 'desc' as const },
  status: { column: 'status', type: 'text' as const, defaultDir: 'asc' as const },
  priority: { column: 'priority', type: 'number' as const, defaultDir: 'desc' as const },
  interactionType: { column: 'interaction_type', type: 'text' as const, defaultDir: 'asc' as const },
  title: { column: 'title', type: 'text' as const, defaultDir: 'asc' as const },
  // The date a timeline shows for a row: when it happened, or when it is planned for.
  // Sorting on `occurred_at` alone put every open activity (no `occurred_at` yet) after
  // all completed ones, so a history list only met them on its last page.
  activityDate: {
    column: 'occurred_at',
    expression: 'coalesce(occurred_at, scheduled_at)',
    type: 'date' as const,
    defaultDir: 'desc' as const,
  },
} as const

function toIsoString(value: unknown): string | null {
  if (value == null) return null
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString()
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed.length) return null
    const parsed = new Date(trimmed)
    return Number.isNaN(parsed.getTime()) ? trimmed : parsed.toISOString()
  }
  return null
}

function normalizeCursorValue(
  value: string | number | Date | null,
  type: 'date' | 'number' | 'text',
): string | number | null {
  if (value == null) return null
  if (type === 'number') {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string') {
      const parsed = Number(value)
      return Number.isNaN(parsed) ? null : parsed
    }
    return null
  }
  if (type === 'date') {
    return toIsoString(value)
  }
  if (typeof value === 'string') return value
  if (value instanceof Date) return value.toISOString()
  return String(value)
}

function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
}

function decodeCursor(token: string | undefined, type: 'date' | 'number' | 'text'): CursorPayload | null {
  if (!token) return null
  try {
    const decoded = Buffer.from(token, 'base64').toString('utf8')
    const parsed = cursorSchema.parse(JSON.parse(decoded))
    return {
      id: parsed.id,
      sortValue: type === 'date' && typeof parsed.sortValue === 'string'
        ? parsed.sortValue
        : normalizeCursorValue(parsed.sortValue, type),
    }
  } catch {
    return null
  }
}

function buildSortSql(
  sortField: keyof typeof interactionSortConfig,
  sortDir: 'asc' | 'desc',
): string {
  const config = interactionSortConfig[sortField]
  if (config.type === 'date') {
    const sentinel =
      sortDir === 'asc'
        ? "timestamp with time zone '9999-12-31T23:59:59.999Z'"
        : "timestamp with time zone '0001-01-01T00:00:00.000Z'"
    const dateSql = 'expression' in config ? config.expression : config.column
    return `coalesce(${dateSql}, ${sentinel})`
  }
  if (config.type === 'number') {
    const sentinel = sortDir === 'asc' ? '2147483647' : '-2147483648'
    return `coalesce(${config.column}, ${sentinel})`
  }
  const sentinel = sortDir === 'asc' ? "'~~~~~~~~~~'" : "''"
  return `coalesce(${config.column}, ${sentinel})`
}

const INTERACTION_LIST_COLUMNS = [
  'id',
  'entity_id',
  'deal_id',
  'interaction_type',
  'title',
  'body',
  'body_format',
  'status',
  'scheduled_at',
  'occurred_at',
  'priority',
  'author_user_id',
  'owner_user_id',
  'external_message_id',
  'appearance_icon',
  'appearance_color',
  'source',
  'timezone',
  'duration_minutes',
  'location',
  'meeting_url',
  'meeting_provider',
  'meeting_details',
  'all_day',
  'recurrence_rule',
  'recurrence_end',
  'participants',
  'reminder_minutes',
  'visibility',
  // Required by `interactionEmailCardEnricher`: without `channel_id` the
  // shared-team-mailbox arm of `isEmailHiddenFrom` can never match, so a teammate
  // silently loses the email-card actions on a mailbox they may legitimately read.
  'channel_id',
  'linked_entities',
  'guest_permissions',
  'pinned',
  'organization_id',
  'tenant_id',
  'created_at',
  'updated_at',
] as const

const appointmentStart = sql<Date>`coalesce(occurred_at, scheduled_at)`
const appointmentDuration = sql`make_interval(mins => coalesce(duration_minutes, 30))`
const allDaySpan = sql`make_interval(days => greatest(1, round(duration_minutes / 1440.0)::integer))`

function appointmentOverlap(from: Date, to: Date, fallbackTimezone: string) {
  return sql<boolean>`case when all_day then (
    select least(default_start, case when (alternate_start at time zone event_zone) = local_day then alternate_start end) < ${to}
      and least(default_end, case when (alternate_end at time zone event_zone) = local_end then alternate_end end) > ${from}
    from (values (array(select lower(name) from pg_catalog.pg_timezone_names))) as known(zone_names)
    cross join lateral (values (
      case
        when lower(timezone) = any (zone_names) then timezone
        when lower(${fallbackTimezone}::text) = any (zone_names) then ${fallbackTimezone}::text
        else 'UTC'
      end
    )) as resolved(event_zone)
    cross join lateral (values (
      date_trunc('day', ${appointmentStart} at time zone event_zone)
    )) as boundary(local_day)
    cross join lateral (values (local_day + ${allDaySpan})) as span(local_end)
    cross join lateral (values (
      local_day at time zone event_zone,
      ((local_day - interval '1 day') at time zone event_zone) + interval '24 hours',
      local_end at time zone event_zone,
      ((local_end - interval '1 day') at time zone event_zone) + interval '24 hours'
    )) as candidates(default_start, alternate_start, default_end, alternate_end)
  ) else (
    coalesce(duration_minutes, 30) > 0 and ${appointmentStart} < ${to} and ${appointmentStart} + ${appointmentDuration} > ${from}
  ) end`
}

// Shared by both the SQL keyset path and the encrypted-sort candidate scan
// so the two paths never drift on which rows are in scope.
function applyInteractionListFilters(
  baseQuery: any,
  params: {
    tenantId: string
    organizationIds: string[] | undefined
    query: z.infer<typeof listSchema>
    accessPredicate?: RawBuilder<SqlBool> | null
  },
): any {
  let q = baseQuery.where('deleted_at', 'is', null).where('tenant_id', '=', params.tenantId)
  if (params.accessPredicate) q = q.where(params.accessPredicate)
  if (params.organizationIds !== undefined) q = q.where('organization_id', 'in', params.organizationIds)
  const { query } = params
  if (query.entityId) {
    if (query.includeLinked === 'true') {
      const linkedFilter = JSON.stringify([{ type: 'person', id: query.entityId }])
      q = q.where(sql<boolean>`(entity_id = ${query.entityId} or linked_entities @> ${linkedFilter}::jsonb)`)
    } else {
      q = q.where('entity_id', '=', query.entityId)
    }
  }
  if (query.dealId) q = q.where('deal_id', '=', query.dealId)
  if (query.actorUserId) {
    const actorUserId = query.actorUserId.toLowerCase()
    q = q.where(sql<boolean>`(owner_user_id = ${actorUserId} or exists (
      select 1
      from jsonb_array_elements(case when jsonb_typeof(participants) = 'array' then participants else '[]'::jsonb end) as attendee
      where lower(attendee ->> 'userId') = ${actorUserId}
    ))`)
  }
  if (query.status) q = q.where('status', '=', query.status)
  if (query.excludeStatus) {
    const excludedStatuses = parseCommaSeparatedList(query.excludeStatus)
    if (excludedStatuses.length > 0) q = q.where('status', 'not in', excludedStatuses)
  }
  if (query.interactionType) q = q.where('interaction_type', '=', query.interactionType)
  if (query.type) {
    const types = query.type.split(',').map((t) => t.trim()).filter(Boolean)
    if (types.length > 0) q = q.where('interaction_type', 'in', types)
  }
  if (query.pinned === 'true') {
    q = q.where('pinned', '=', true)
  } else if (query.pinned === 'false') {
    q = q.where('pinned', '=', false)
  }
  if (query.excludeInteractionType) q = q.where('interaction_type', '!=', query.excludeInteractionType)
  if (query.search) {
    // Plaintext columns only. When `title`/`body` are ciphertext at rest (see
    // encryption.ts) GET leaves `search` out of these filters and matches the
    // decrypted candidates of a bounded scan instead.
    const searchTerm = `%${escapeLikePattern(query.search)}%`
    q = q.where(sql<boolean>`(coalesce(title, '') ilike ${searchTerm} or coalesce(body, '') ilike ${searchTerm})`)
  }
  if (query.overlap === 'true' && query.from && query.to) {
    if (query.recurrenceMasters === 'true') {
      const recurrenceTail = sql`(case when all_day then ${allDaySpan} else ${appointmentDuration} end) + interval '1 day'`
      return q.where('recurrence_rule', 'is not', null)
        .where(sql<boolean>`${appointmentStart} < ${query.to}`)
        .where(sql<boolean>`(recurrence_end is null or recurrence_end + ${recurrenceTail} > ${query.from})`)
    }
    const latestStoredStart = sql`(${query.to}::timestamptz + interval '2 days')`
    return q.where(sql<boolean>`(occurred_at < ${latestStoredStart} or (occurred_at is null and scheduled_at < ${latestStoredStart}))`)
      .where(appointmentOverlap(query.from, query.to, query.overlapTimezone ?? 'UTC'))
  }
  if (query.recurrenceMasters === 'true') {
    q = q.where('recurrence_rule', 'is not', null)
    if (query.from) {
      q = q.where(sql<boolean>`(recurrence_end is null or recurrence_end >= ${query.from})`)
    }
    if (query.to) {
      q = q.where(sql<boolean>`coalesce(occurred_at, scheduled_at, created_at) <= ${query.to}`)
    }
  } else {
    if (query.from) {
      q = q.where(sql<boolean>`coalesce(occurred_at, scheduled_at, created_at) >= ${query.from}`)
    }
    if (query.to) {
      q = q.where(sql<boolean>`coalesce(occurred_at, scheduled_at, created_at) <= ${query.to}`)
    }
  }
  return q
}

async function resolveUserFeatures(
  container: { resolve: (name: string) => unknown },
  userId: string,
  tenantId: string | null,
  organizationId: string | null,
): Promise<string[] | undefined> {
  try {
    const rbac = container.resolve('rbacService') as RbacServiceLike | undefined
    if (!rbac?.getGrantedFeatures) return undefined
    return await rbac.getGrantedFeatures(userId, { tenantId, organizationId })
  } catch {
    return undefined
  }
}

async function buildEnricherContext(
  container: { resolve: (name: string) => unknown },
  auth: NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>,
  organizationId: string | null,
  precomputedUserFeatures?: { userId: string; features: string[] | undefined },
): Promise<EnricherContext> {
  const userId =
    (typeof auth.sub === 'string' && auth.sub.trim().length > 0
      ? auth.sub
      : typeof auth.userId === 'string' && auth.userId.trim().length > 0
        ? auth.userId
        : typeof auth.keyId === 'string' && auth.keyId.trim().length > 0
          ? auth.keyId
          : 'system')

  // Reuse features already resolved for this same user (the GET handler resolves
  // them once for the visibility filter) to avoid a second RBAC lookup per request.
  const userFeatures =
    precomputedUserFeatures && precomputedUserFeatures.userId === userId
      ? precomputedUserFeatures.features
      : await resolveUserFeatures(container, userId, auth.tenantId ?? null, organizationId)

  return {
    organizationId: organizationId ?? '',
    tenantId: auth.tenantId ?? '',
    userId,
    em: container.resolve('em'),
    container,
    userFeatures,
  }
}

export async function GET(req: Request, context?: { auth: AuthContext }) {
  try {
    const queryUrl = new URL(req.url)
    const query = listSchema.parse(Object.fromEntries(queryUrl.searchParams))
    const container = await createRequestContainer()
    const auth = context ? context.auth : await getAuthFromRequest(req)
    const { translate } = await resolveTranslations()

    if (!auth || !auth.tenantId) {
      throw new CrudHttpError(401, {
        error: translate('customers.errors.unauthorized', 'Unauthorized'),
      })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const { organizationIds: scopedOrganizationIds, rbacOrganizationId } = resolveOrganizationScopeFilter(scope, auth)
    // Preserve descendant organizations in `scope.filterIds` when a parent org is
    // selected (while keeping empty `filterIds: []` as an explicit deny-all scope).
    const readableOrganizationIds = Array.isArray(scope?.filterIds)
      ? scope.filterIds
      : scopedOrganizationIds
    if (query.organizationId) {
      const withinReadScope = (scope.filterIds ?? readableOrganizationIds)?.includes(query.organizationId) ?? true
      const canView = withinReadScope && await container.resolve<RbacService>('rbacService').userHasAllFeatures(
        auth.sub,
        routeMetadata.GET.requireFeatures,
        { tenantId: auth.tenantId, organizationId: query.organizationId },
      )
      if (!canView) {
        throw new CrudHttpError(403, {
          error: translate('customers.errors.organization_forbidden', 'Organization not accessible'),
        })
      }
    }
    const organizationIds = query.organizationId ? [query.organizationId] : readableOrganizationIds
    const selectedOrganizationId = query.organizationId ?? rbacOrganizationId

    const requestedSortField = query.sortField ?? 'scheduledAt'
    const sortConfig = interactionSortConfig[requestedSortField]
    const sortDir = query.sortDir ?? sortConfig.defaultDir
    const sortSql = buildSortSql(requestedSortField, sortDir)
    const cursor = decodeCursor(query.cursor, sortConfig.type)
    if (query.cursor && !cursor) {
      throw new CrudHttpError(400, {
        error: translate('customers.interactions.cursor.invalid', 'Invalid cursor'),
      })
    }
    if (organizationIds?.length === 0) {
      return NextResponse.json({ items: [] })
    }

    const recordAccess = resolveRouteRecordReadGuard(container, { request: req, auth })
    const accessPredicate = await recordAccess.rowPredicate(CUSTOMER_INTERACTION_ENTITY_ID, 'customer_interactions')
    const em = (container.resolve('em') as EntityManager).fork()
    const db = em.getKysely<any>() as any

    // ── Email visibility filter (2026-05-27) ──────────────────────────────
    // Non-email interactions pass through; email rows with visibility='private'
    // are filtered out unless the caller is the author or has admin bypass.
    // API-key callers have no user identity (`auth.sub` undefined): resolve the
    // viewer to null so they never gain the author bypass and only see shared
    // emails (fail-closed). Mirrors counts/people/activities routes.
    const viewerUserId = auth.isApiKey ? null : (auth.sub ?? null)
    // Conversation shares that widen this caller's email access. Unscoped surface,
    // so this is the capped variant (see SHARE_ARM_MAX).
    const emailShareScope = {
      tenantId: auth.tenantId as string,
      organizationId: selectedOrganizationId,
    }
    const [emailShareGrants, emailSharedChannelIds] = await Promise.all([
      listGrantsForViewer(em, emailShareScope, viewerUserId),
      listSharedChannelIds(em, emailShareScope, viewerUserId),
    ])
    const encryptionService = resolveTenantEncryptionService(em)
    // Encrypted sort columns can't use SQL keyset ordering on ciphertext, so an
    // encrypted sort field takes a bounded candidate-scan + in-memory-sort path
    // instead of the SQL path below. Resolved alongside the independent
    // visibility-feature lookup rather than after it. The list can span every
    // organization in `organizationIds`, each with its own encryption map, so the
    // decision is taken across that whole scope: reading only the selected
    // organization's map ran SQL search and ordering against the ciphertext of an
    // organization that encrypts a column the selected one keeps in plaintext.
    // An unrestricted scope asks for the tenant-wide policy (`null`), which the
    // encryption service already resolves as the union of every organization's
    // map, so no organization has to be discovered from the rows first.
    const [callerUserFeatures, encryptedFields] = await Promise.all([
      viewerUserId
        ? resolveUserFeatures(container, viewerUserId, auth.tenantId ?? null, selectedOrganizationId)
        : Promise.resolve(undefined),
      resolveEncryptedFieldsAcrossOrganizations({
        service: encryptionService,
        entityId: CUSTOMER_INTERACTION_ENTITY_ID,
        fields: [sortConfig.column, 'title', 'body', 'participants'],
        tenantId: auth.tenantId,
        organizationIds: organizationIds ?? [null],
      }),
    ])
    const sortFieldIsEncrypted = encryptedFields.has(sortConfig.column)
    const searchTerm = query.search
    const searchNeedsDecryption = Boolean(searchTerm) && (encryptedFields.has('title') || encryptedFields.has('body'))
    const actorUserIdLower = query.actorUserId ? query.actorUserId.toLowerCase() : null
    const actorNeedsDecryption = Boolean(actorUserIdLower) && encryptedFields.has('participants')
    const filterQuery = {
      ...query,
      ...(searchNeedsDecryption ? { search: undefined } : {}),
      ...(actorNeedsDecryption ? { actorUserId: undefined } : {}),
    }

    let pageRows: InteractionListRow[]
    let hasMore: boolean
    let nextCursor: string | undefined

    if (sortFieldIsEncrypted || searchNeedsDecryption || actorNeedsDecryption) {
      // Every candidate carries its own organization: the scan can span organizations
      // with different encryption maps, and `decryptRow` resolves the map per row.
      // Without the column a sort-only scan decrypted every row under the selected
      // organization's map and left another organization's ciphertext in the sort.
      const candidateColumns = Array.from(new Set([
        'id',
        'organization_id',
        sortConfig.column,
        ...(searchNeedsDecryption ? ['title', 'body'] : []),
        ...(actorNeedsDecryption ? ['owner_user_id', 'participants'] : []),
      ]))
      let candidateQuery = applyInteractionListFilters(
        db.selectFrom('customer_interactions').select(candidateColumns),
        { tenantId: auth.tenantId, organizationIds, query: filterQuery, accessPredicate },
      )
      candidateQuery = applyEmailVisibilityFilter(candidateQuery as any, {
        currentUserId: viewerUserId,
        userFeatures: callerUserFeatures,
        sharedConversations: emailShareGrants,
        sharedChannelIds: emailSharedChannelIds,
      })
      const decryptPayload = encryptionService?.decryptEntityPayload?.bind(encryptionService)
      const decryptCandidate = async (row: EncryptedSortCandidate) => {
        if (!decryptPayload) return row
        try {
          const rowOrganizationId = typeof row.organization_id === 'string' ? row.organization_id : selectedOrganizationId
          const decrypted = await decryptPayload(CUSTOMER_INTERACTION_ENTITY_ID, row, auth.tenantId, rowOrganizationId)
          return { ...row, ...decrypted }
        } catch (err) {
          if (isEncryptionUnavailableError(err)) throw err
          logger.error('error decrypting list candidate', { component: 'interactions.GET', err })
          return row
        }
      }
      const matchesSearch = (row: EncryptedSortCandidate) => !searchNeedsDecryption || matchesDecryptedSearch(row, searchTerm as string)
      let candidateRows: EncryptedSortCandidate[]
      if (actorNeedsDecryption) {
        const searchBudget = resolveEncryptedSearchMaxRows()
        const budget = sortFieldIsEncrypted
          ? Math.min(resolveEncryptedSortMaxRows() ?? searchBudget, searchBudget)
          : searchBudget
        const batchOrder = sortFieldIsEncrypted ? sql.raw('id') : sql.raw(sortSql)
        const direction = sortFieldIsEncrypted ? 'asc' : sortDir
        const comparison = sql.raw(direction === 'asc' ? '>' : '<')
        const batchQuery = candidateQuery
          .where(sql<boolean>`(owner_user_id = ${actorUserIdLower} or (participants is not null and participants not in ('[]'::jsonb, 'null'::jsonb)))`)
          .select((sortConfig.type === 'date' && !sortFieldIsEncrypted
            ? sql`${batchOrder}::text`
            : sql`${batchOrder}`
          ).as('__batch_sort'))
          .orderBy(sql`${batchOrder} ${sql.raw(direction)}`)
          .orderBy('id', direction)
        let after = sortFieldIsEncrypted ? null : cursor
        candidateRows = []
        for (let remaining = budget; remaining > 0; remaining -= 100) {
          const batchSize = Math.min(100, remaining)
          const finalBatch = remaining === batchSize
          const rows = await (after
            ? batchQuery.where(sql<boolean>`(${batchOrder}, id) ${comparison} (${after.sortValue}, ${after.id})`)
            : batchQuery
          ).limit(finalBatch ? batchSize + 1 : batchSize).execute() as EncryptedSortCandidate[]
          const batch = rows.slice(0, batchSize)
          const decrypted = await mapWithConcurrency(batch, 8, async row => {
            if (!sortFieldIsEncrypted && !searchNeedsDecryption && row.owner_user_id === actorUserIdLower) return row
            return decryptCandidate(row)
          })
          candidateRows.push(...decrypted.filter(row => matchesDecryptedActor(row, actorUserIdLower) && matchesSearch(row)))
          if (batch.length < batchSize || (!sortFieldIsEncrypted && candidateRows.length > query.limit)) break
          const last = batch[batch.length - 1]
          after = { id: last.id, sortValue: String(last.__batch_sort) }
          if (rows.length > batchSize) {
            if (sortFieldIsEncrypted) {
              logger.warn('Encrypted actor sort hit its row cap; results may be incomplete', {
                component: 'interactions.GET', cap: budget, sortField: sortConfig.column, tenantId: auth.tenantId,
              })
            } else {
              nextCursor = encodeCursor(after)
            }
          }
        }
      } else {
        const cap = searchNeedsDecryption ? resolveEncryptedSearchMaxRows() : resolveEncryptedSortMaxRows()
        if (!sortFieldIsEncrypted) {
          // Ordered in SQL so the bound keeps the rows the requested sort puts first.
          candidateQuery = candidateQuery
            .orderBy(sql`${sql.raw(sortSql)} ${sql.raw(sortDir)}`)
            .orderBy('id', sortDir)
            .limit(cap as number)
        } else if (cap !== null) {
          candidateQuery = candidateQuery.limit(cap).orderBy('id', 'asc')
        }
        candidateRows = await candidateQuery.execute() as EncryptedSortCandidate[]
        if (cap !== null && candidateRows.length >= cap) {
          logger.warn('Encrypted candidate scan hit its row cap; results may be incomplete', {
            component: 'interactions.GET',
            cap,
            search: searchNeedsDecryption,
            sortField: sortConfig.column,
            tenantId: auth.tenantId,
          })
        }
      }
      const { pageIds, hasMore: encryptedHasMore } = await resolveEncryptedSortPage({
        candidates: candidateRows,
        decryptRow: actorNeedsDecryption ? async row => row : decryptCandidate,
        sortField: sortFieldIsEncrypted ? sortConfig.column : null,
        sortDir,
        cursorId: actorNeedsDecryption && !sortFieldIsEncrypted ? null : cursor?.id ?? null,
        limit: query.limit,
        matches: searchNeedsDecryption && !actorNeedsDecryption ? matchesSearch : undefined,
      })
      hasMore = encryptedHasMore

      if (pageIds.length === 0) {
        pageRows = []
      } else {
        let pageQuery = applyInteractionListFilters(
          db.selectFrom('customer_interactions').select([...INTERACTION_LIST_COLUMNS, sql`${sql.raw(sortSql)}`.as('__sort_value')]),
          { tenantId: auth.tenantId, organizationIds, query: filterQuery, accessPredicate },
        )
        pageQuery = applyEmailVisibilityFilter(pageQuery as any, {
          currentUserId: viewerUserId,
          userFeatures: callerUserFeatures,
          sharedConversations: emailShareGrants,
          sharedChannelIds: emailSharedChannelIds,
        })
        pageQuery = pageQuery.where('id', 'in', pageIds)
        const rawPageRows = await pageQuery.execute() as InteractionListRow[]
        const byId = new Map(rawPageRows.map((row) => [row.id, row]))
        pageRows = pageIds
          .map((id) => byId.get(id))
          .filter((row): row is InteractionListRow => row != null)
      }
    } else {
      let rowsQuery = applyInteractionListFilters(
        db
          .selectFrom('customer_interactions')
          .select([...INTERACTION_LIST_COLUMNS, sql`${sql.raw(sortSql)}`.as('__sort_value')])
          .limit(query.limit + 1),
        { tenantId: auth.tenantId, organizationIds, query, accessPredicate },
      )

      if (cursor) {
        const op = sortDir === 'asc' ? '>' : '<'
        const opRaw = sql.raw(op)
        const sortRaw = sql.raw(sortSql)
        rowsQuery = rowsQuery.where((eb: any) => eb.or([
          sql<boolean>`${sortRaw} ${opRaw} ${cursor.sortValue}`,
          eb.and([
            sql<boolean>`${sortRaw} = ${cursor.sortValue}`,
            eb('id', op, cursor.id),
          ]),
        ]))
      }

      rowsQuery = applyEmailVisibilityFilter(rowsQuery as any, {
        currentUserId: viewerUserId,
        userFeatures: callerUserFeatures,
        sharedConversations: emailShareGrants,
        sharedChannelIds: emailSharedChannelIds,
      })

      rowsQuery = rowsQuery.orderBy(sql`${sql.raw(sortSql)} ${sql.raw(sortDir)}`).orderBy('id', sortDir)

      const rows = await rowsQuery.execute() as InteractionListRow[]
      pageRows = rows.slice(0, query.limit)
      hasMore = rows.length > query.limit
    }

    const rawDealIds = Array.from(
      new Set(
        pageRows
          .map((row) => (typeof row.deal_id === 'string' ? row.deal_id : null))
          .filter((value): value is string => !!value),
      ),
    )
    const canViewDealTitles = rawDealIds.length > 0
      ? await callerCanViewDealTitles(
        container,
        auth,
        { tenantId: auth.tenantId ?? null, organizationId: selectedOrganizationId },
      )
      : false
    const dealIds = canViewDealTitles ? rawDealIds : []
    const interactionIds = pageRows.map((row) => row.id)
    // A page can span the selected organization plus its descendants
    // (organizationScope.ts expands a concrete selection that way), and
    // encryption maps are resolved per organization with first-match-wins —
    // an org-specific map replaces rather than merges with the tenant-wide
    // one. Resolving a single field set from `selectedOrganizationId` and
    // applying it to every row therefore missed descendant-org fields the
    // row's own map covers (#5945 follow-up). Each row's own
    // `organization_id` is resolved instead, one lookup per distinct
    // organization on the page — `getEncryptedFieldNames` memoizes per
    // (entity, tenant, organization), so this adds no query for the common
    // single-organization case.
    const pageOrganizationIds = Array.from(
      new Set(pageRows.map((row) => row.organization_id).filter((value): value is string => !!value)),
    )

    const [userMap, deals, customFieldValues, interactionRecords, encryptedFieldsByOrganization] = await Promise.all([
      loadInteractionAuthors(em, pageRows.map((row) => ({
        tenantId: row.tenant_id,
        organizationId: row.organization_id,
        authorUserId: row.author_user_id,
      }))),
      dealIds.length > 0 ? findWithDecryption(em, CustomerDeal, { id: { $in: dealIds } }, undefined, { tenantId: auth.tenantId, organizationId: selectedOrganizationId }) : Promise.resolve([]),
      interactionIds.length > 0
        ? loadCustomFieldValues({
            em,
            entityId: CUSTOMER_INTERACTION_ENTITY_ID,
            recordIds: interactionIds,
            tenantIdByRecord: Object.fromEntries(pageRows.map((row) => [row.id, row.tenant_id])),
            organizationIdByRecord: Object.fromEntries(pageRows.map((row) => [row.id, row.organization_id])),
            tenantFallbacks: [auth.tenantId].filter((value): value is string => !!value),
          })
        : Promise.resolve<Record<string, Record<string, unknown>>>({}),
      interactionIds.length > 0
        ? findWithDecryption(em, CustomerInteraction, { id: { $in: interactionIds } } as never, undefined, { tenantId: auth.tenantId, organizationId: selectedOrganizationId })
        : Promise.resolve([]),
      (async () => {
        const byOrganization = new Map<string, readonly string[]>()
        await Promise.all(pageOrganizationIds.map(async (organizationId) => {
          const fields = await resolveEncryptedFieldNames(encryptionService, CUSTOMER_INTERACTION_ENTITY_ID, auth.tenantId, organizationId)
          if (fields?.length) byOrganization.set(organizationId, fields)
        }))
        return byOrganization
      })(),
    ])

    const dealMap = new Map(
      deals.map((deal) => [deal.id, deal.title]),
    )
    // The kysely rows above carry raw column values, so every field the entity's
    // encryption map covers arrives as ciphertext. findWithDecryption already
    // returned those fields in plaintext, so the response takes them from the
    // decrypted records. The covered set is read from each row's own
    // organization's resolved map rather than hard-coded or shared across the
    // page, so extending the map — or a page spanning several organizations —
    // cannot leave a field passing through as ciphertext (#5945).
    const interactionRecordMap = new Map<string, CustomerInteraction>(
      (interactionRecords as CustomerInteraction[]).map((record) => [record.id, record]),
    )
    const applyDecryptedFields = createDecryptedFieldsOverlay(encryptedFieldsByOrganization)

    const baseItems = pageRows.map((row) => applyDecryptedFields({
      id: row.id,
      entityId: row.entity_id,
      dealId: row.deal_id ?? null,
      interactionType: row.interaction_type,
      title: row.title ?? null,
      body: row.body ?? null,
      bodyFormat: row.body_format ?? null,
      status: row.status,
      scheduledAt: toIsoString(row.scheduled_at),
      occurredAt: toIsoString(row.occurred_at),
      priority: row.priority ?? null,
      authorUserId: row.author_user_id ?? null,
      ownerUserId: row.owner_user_id ?? null,
      externalMessageId: row.external_message_id ?? null,
      appearanceIcon: row.appearance_icon ?? null,
      appearanceColor: row.appearance_color ?? null,
      source: row.source ?? null,
      // Legacy alias for durationMinutes. The integer column cannot hold ciphertext.
      duration: row.duration_minutes ?? null,
      durationMinutes: row.duration_minutes ?? null,
      timezone: row.timezone ?? null,
      location: row.location ?? null,
      meetingUrl: row.meeting_url ?? null,
      meetingProvider: row.meeting_provider ?? null,
      meetingDetails: row.meeting_details ?? null,
      allDay: row.all_day ?? null,
      recurrenceRule: row.recurrence_rule ?? null,
      recurrenceEnd: toIsoString(row.recurrence_end),
      participants: row.participants ?? null,
      reminderMinutes: row.reminder_minutes ?? null,
      visibility: row.visibility ?? null,
      channelId: row.channel_id ?? null,
      linkedEntities: row.linked_entities ?? null,
      guestPermissions: row.guest_permissions ?? null,
      pinned: row.pinned ?? false,
      organizationId: row.organization_id,
      tenantId: row.tenant_id,
      createdAt: toIsoString(row.created_at) ?? new Date().toISOString(),
      updatedAt: toIsoString(row.updated_at) ?? new Date().toISOString(),
      authorName: row.author_user_id ? userMap.get(interactionUserKey({ tenantId: row.tenant_id, organizationId: row.organization_id }, row.author_user_id))?.name ?? null : null,
      authorEmail: row.author_user_id ? userMap.get(interactionUserKey({ tenantId: row.tenant_id, organizationId: row.organization_id }, row.author_user_id))?.email ?? null : null,
      dealTitle: row.deal_id ? dealMap.get(row.deal_id) ?? null : null,
      customValues: normalizeCustomFieldResponse(customFieldValues[row.id]) ?? null,
    }, interactionRecordMap.get(row.id), row.organization_id))

    const enricherContext = await buildEnricherContext(
      container,
      auth,
      selectedOrganizationId,
      viewerUserId ? { userId: viewerUserId, features: callerUserFeatures } : undefined,
    )
    const enriched = await applyResponseEnrichers(baseItems, 'customers.interaction', enricherContext)

    if (hasMore && pageRows.length > 0) {
      const last = pageRows[pageRows.length - 1]
      nextCursor = encodeCursor({
        id: last.id,
        sortValue: normalizeCursorValue(last.__sort_value, sortConfig.type),
      })
    }

    return NextResponse.json({
      items: await recordAccess.projectRows(CUSTOMER_INTERACTION_ENTITY_ID, enriched.items),
      nextCursor,
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return crudHttpErrorResponse(err)
    }
    if (err instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Validation failed', details: err.issues },
        { status: 400 },
      )
    }
    logger.error('customers.interactions.get failed', { err })
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('customers.interactions.load.error', 'Failed to load interactions.') },
      { status: 500 },
    )
  }
}

const interactionListItemSchema = z
  .object({
    id: z.string().uuid(),
    entityId: z.string().uuid().nullable(),
    dealId: z.string().uuid().nullable(),
    interactionType: z.string(),
    title: z.string().nullable(),
    body: z.string().nullable(),
    bodyFormat: interactionBodyFormatSchema.nullish(),
    status: z.string(),
    scheduledAt: z.string().nullable(),
    occurredAt: z.string().nullable(),
    priority: z.number().nullable(),
    authorUserId: z.string().uuid().nullable(),
    ownerUserId: z.string().uuid().nullable(),
    externalMessageId: z.string().uuid().nullable().optional(),
    appearanceIcon: z.string().nullable().optional(),
    appearanceColor: z.string().nullable().optional(),
    source: z.string().nullable().optional(),
    duration: z.number().nullable().optional(),
    durationMinutes: z.number().nullable().optional(),
    timezone: z.string().nullable().optional(),
    location: z.string().nullable().optional(),
    meetingUrl: z.string().nullable().optional(),
    meetingProvider: z.string().nullable().optional(),
    meetingDetails: interactionMeetingDetailsSchema.nullable().optional(),
    allDay: z.boolean().nullable().optional(),
    recurrenceRule: z.string().nullable().optional(),
    recurrenceEnd: z.string().nullable().optional(),
    participants: z.array(
      z.object({
        userId: z
          .string()
          .uuid()
          .optional()
          .describe(
            'Absent for an external guest, who has no person/customer/staff record and is identified by email instead. Identify a participant by userId when present, otherwise by its normalized email.',
          ),
        name: z.string().optional(),
        email: z.string().optional(),
        status: z.string().optional(),
        role: z.string().optional(),
        rsvpStatus: z.string().optional(),
      }),
    ).nullable().optional(),
    reminderMinutes: z.number().nullable().optional(),
    visibility: z.string().nullable().optional(),
    linkedEntities: z.array(
      z.object({
        id: z.string().uuid(),
        type: z.string(),
        label: z.string(),
      }),
    ).nullable().optional(),
    guestPermissions: z
      .object({
        canInviteOthers: z.boolean().optional(),
        canModify: z.boolean().optional(),
        canSeeList: z.boolean().optional(),
      })
      .nullable()
      .optional(),
    organizationId: z.string().uuid().nullable().optional(),
    tenantId: z.string().uuid().nullable().optional(),
    createdAt: z.string().nullable(),
    updatedAt: z.string().nullable(),
    authorName: z.string().nullable().optional(),
    authorEmail: z.string().nullable().optional(),
    dealTitle: z.string().nullable().optional(),
    customValues: z.record(z.string(), z.unknown()).nullable().optional(),
    _integrations: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough()

const interactionListResponseSchema = z.object({
  items: z.array(interactionListItemSchema),
  nextCursor: z.string().optional(),
})

const interactionCreateResponseSchema = z.object({
  id: z.string().uuid().nullable(),
})

export const openApi = createCustomersCrudOpenApi({
  resourceName: 'Interaction',
  querySchema: listSchema,
  listResponseSchema: interactionListResponseSchema,
  create: {
    schema: interactionCreateSchema,
    responseSchema: interactionCreateResponseSchema,
    description: 'Creates a new interaction linked to a customer entity or deal.',
  },
  update: {
    schema: interactionUpdateSchema,
    responseSchema: defaultOkResponseSchema,
    description: 'Updates fields for an existing interaction.',
  },
  del: {
    schema: z.object({ id: z.string().uuid() }),
    responseSchema: defaultOkResponseSchema,
    description: 'Soft-deletes an interaction identified by `id`. Accepts id via body or query string.',
  },
})
