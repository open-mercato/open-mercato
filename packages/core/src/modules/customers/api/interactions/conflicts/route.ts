import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { CustomerInteraction } from '../../../data/entities'
import { TERMINAL_INTERACTION_STATUS_LIST } from '../../../lib/interactionStatus'
import { applyEmailVisibilityFilter } from '../../../lib/visibilityFilter'
import { listGrantsForViewer, listSharedChannelIds } from '../../../lib/conversationShares'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { formatConflictClock } from '../../../lib/interactionConflictClock'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { CUSTOMER_INTERACTION_ENTITY_ID } from '../../../lib/interactionCompatibility'

const logger = createLogger('customers')

const querySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  startTime: z.string().regex(/^\d{2}:\d{2}$/),
  duration: z.coerce.number().int().min(1).max(1440),
  excludeId: z.string().uuid().optional(),
  userId: z.string().uuid().optional(),
  timezoneOffsetMinutes: z.coerce.number().int().min(-900).max(900).optional(),
})

const conflictItemSchema = z.object({
  id: z.string(),
  title: z.string().nullable(),
  startTime: z.string().describe('Legacy `HH:mm` in the caller `timezoneOffsetMinutes` (UTC when omitted). Prefer `startsAt`.'),
  endTime: z.string().describe('Legacy `HH:mm` in the caller `timezoneOffsetMinutes` (UTC when omitted). Prefer `endsAt`.'),
  startsAt: z.string().describe('Conflict start as an ISO 8601 instant.'),
  endsAt: z.string().describe('Conflict end as an ISO 8601 instant.'),
  type: z.string(),
})

const responseSchema = z.object({
  ok: z.literal(true),
  result: z.object({
    hasConflicts: z.boolean(),
    conflicts: z.array(conflictItemSchema),
  }),
})

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.interactions.view'] },
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  methods: {
    GET: {
      summary: 'Detect scheduling conflicts',
      description: 'Checks for overlapping planned interactions within the requested time window.',
      query: querySchema,
      responses: [
        {
          status: 400,
          description: 'Query parameters are missing or invalid',
          schema: z.object({ error: z.string(), details: z.array(z.unknown()) }),
        },
        {
          status: 200,
          description: 'Conflict detection result',
          schema: responseSchema,
        },
      ],
    },
  },
}

export async function GET(req: Request) {
  const { translate } = await resolveTranslations()
  try {
    const queryUrl = new URL(req.url)
    const query = querySchema.parse(Object.fromEntries(queryUrl.searchParams))
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(req)

    if (!auth || !auth.tenantId) {
      throw new CrudHttpError(401, {
        error: translate('customers.errors.unauthorized', 'Unauthorized'),
      })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const { organizationIds, rbacOrganizationId } = resolveOrganizationScopeFilter(scope, auth)

    const offsetMinutes = query.timezoneOffsetMinutes ?? 0
    const offsetSign = offsetMinutes >= 0 ? '+' : '-'
    const absMinutes = Math.abs(offsetMinutes)
    const offsetHours = String(Math.floor(absMinutes / 60)).padStart(2, '0')
    const offsetMins = String(absMinutes % 60).padStart(2, '0')
    const offsetSuffix = `${offsetSign}${offsetHours}:${offsetMins}`
    const windowStart = new Date(`${query.date}T${query.startTime}:00${offsetSuffix}`)
    const windowEnd = new Date(windowStart.getTime() + query.duration * 60_000)

    if (Number.isNaN(windowStart.getTime()) || Number.isNaN(windowEnd.getTime())) {
      throw new CrudHttpError(400, { error: translate('customers.errors.invalid_date_time', 'Invalid date/time') })
    }
    if (organizationIds?.length === 0) {
      return NextResponse.json({ ok: true, result: { hasConflicts: false, conflicts: [] } })
    }

    const viewerUserId = auth.isApiKey ? null : (auth.sub ?? null)
    const checkUserId = query.userId ?? (auth.isApiKey ? auth.userId : viewerUserId)
    const recordAccess = resolveRouteRecordReadGuard(container, { request: req, auth })
    const accessPredicate = await recordAccess.rowPredicate(CUSTOMER_INTERACTION_ENTITY_ID, 'customer_interactions')
    const em = (container.resolve('em') as EntityManager).fork()
    const kysely = em.getKysely<any>()
    const emailShareScope = { tenantId: auth.tenantId, organizationId: rbacOrganizationId }
    const [sharedConversations, sharedChannelIds] = await Promise.all([
      listGrantsForViewer(em, emailShareScope, viewerUserId),
      listSharedChannelIds(em, emailShareScope, viewerUserId),
    ])

    let baseQuery = (kysely as any)
      .selectFrom('customer_interactions')
      .select(['id', 'scheduled_at', 'duration_minutes', 'interaction_type'])
      .where('tenant_id', '=', auth.tenantId)
      .where('status', 'not in', [...TERMINAL_INTERACTION_STATUS_LIST])
      .where('scheduled_at', 'is not', null)
      .where('deleted_at', 'is', null)

    if (accessPredicate) {
      baseQuery = baseQuery.where(accessPredicate)
    }

    if (organizationIds?.length === 1) {
      baseQuery = baseQuery.where('organization_id', '=', organizationIds[0])
    } else if (organizationIds && organizationIds.length > 1) {
      baseQuery = baseQuery.where('organization_id', 'in', organizationIds)
    }

    baseQuery = applyEmailVisibilityFilter(baseQuery, {
      currentUserId: viewerUserId,
      userFeatures: undefined,
      sharedConversations,
      sharedChannelIds,
    })

    if (checkUserId) {
      baseQuery = baseQuery.where((eb: any) =>
        eb.or([
          eb('author_user_id', '=', checkUserId),
          eb('owner_user_id', '=', checkUserId),
        ])
      )
    }

    if (query.excludeId) {
      baseQuery = baseQuery.where('id', '!=', query.excludeId)
    }

    // Overlap condition: existing.start < windowEnd AND existing.end > windowStart
    // end = scheduled_at + duration_minutes (default 30 if null)
    baseQuery = baseQuery.where((eb: any) =>
      eb.and([
        eb('scheduled_at', '<', windowEnd.toISOString()),
        eb(sql`(scheduled_at + make_interval(mins => COALESCE(duration_minutes, 30)))`, '>', windowStart.toISOString()),
      ])
    )

    // Raw SELECT: reads only unencrypted columns (id, scheduled_at, duration_minutes, interaction_type); title is excluded to avoid ciphertext leakage and is resolved below via findWithDecryption.
    const rows = await baseQuery
      .orderBy('scheduled_at', 'asc')
      .limit(10)
      .execute() as Array<{
        id: string
        scheduled_at: string | Date
        duration_minutes: number | null
        interaction_type: string
      }>

    const decryptionScope = {
      tenantId: auth.tenantId ?? null,
      organizationId: rbacOrganizationId,
    }
    const conflictIds = rows.map((row) => row.id)
    const interactionFilter: Record<string, unknown> = {
      id: { $in: conflictIds },
      tenantId: auth.tenantId,
      deletedAt: null,
    }
    if (organizationIds?.length === 1) {
      interactionFilter.organizationId = organizationIds[0]
    } else if (organizationIds && organizationIds.length > 1) {
      interactionFilter.organizationId = { $in: organizationIds }
    }
    const decryptedInteractions = conflictIds.length > 0
      ? await findWithDecryption(
          em,
          CustomerInteraction,
          interactionFilter as any,
          undefined,
          decryptionScope,
        )
      : []
    const titleById = new Map<string, string | null>()
    for (const record of decryptedInteractions) {
      titleById.set((record as any).id, ((record as any).title ?? null) as string | null)
    }

    const conflicts = rows.map((row) => {
      const start = new Date(row.scheduled_at)
      const durationMin = row.duration_minutes ?? 30
      const end = new Date(start.getTime() + durationMin * 60_000)
      return {
        id: row.id,
        title: titleById.has(row.id) ? titleById.get(row.id) ?? null : null,
        startTime: formatConflictClock(start, query.timezoneOffsetMinutes),
        endTime: formatConflictClock(end, query.timezoneOffsetMinutes),
        startsAt: start.toISOString(),
        endsAt: end.toISOString(),
        type: row.interaction_type,
      }
    })

    return NextResponse.json({
      ok: true,
      result: { hasConflicts: conflicts.length > 0, conflicts },
    })
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json({
        error: translate('customers.errors.validationFailed', 'Validation failed'),
        details: err.issues,
      }, { status: 400 })
    }
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    logger.error('GET failed', { component: 'interactions/conflicts', err })
    return NextResponse.json({ error: translate('customers.errors.internal', 'Internal server error') }, { status: 500 })
  }
}
