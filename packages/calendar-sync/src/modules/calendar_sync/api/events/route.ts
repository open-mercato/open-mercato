import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  buildCrudErrorResponse,
  createScopeTranslate,
  normalizeScopeId,
  resolveAuthorizedSingleOrgScope,
} from '../../lib/authorizedOrgScope'
import { CalendarConnection, CalendarExternalEvent } from '../../data/entities'
import { calendarEventsQuerySchema } from '../../data/validators'
import { serializeExternalEventListItem } from '../../lib/redaction'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['calendar_sync.view'] },
}

const cursorSchema = z.object({
  startsAt: z.string().datetime(),
  id: z.string().uuid(),
})

function decodeCursor(raw: string | undefined): { startsAt: Date; id: string } | null {
  if (!raw) return null
  try {
    const parsed = cursorSchema.parse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')))
    return { startsAt: new Date(parsed.startsAt), id: parsed.id }
  } catch {
    return null
  }
}

function encodeCursor(startsAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ startsAt: startsAt.toISOString(), id }), 'utf8').toString('base64url')
}

export async function GET(req: Request, context?: { auth?: AuthContext }) {
  const translate = createScopeTranslate(await resolveTranslations())
  try {
    const auth = context?.auth ?? await getAuthFromRequest(req)
    const userId = normalizeScopeId(auth?.sub)
    if (!auth || !userId || (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId))) {
      throw new CrudHttpError(401, { error: translate('calendar_sync.errors.unauthorized', 'Unauthorized') })
    }

    const container = await createRequestContainer()
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const { tenantId, organizationId } = await resolveAuthorizedSingleOrgScope({
      container,
      scope,
      auth,
      request: req,
      translate,
    })

    const url = new URL(req.url)
    const parsed = calendarEventsQuerySchema.safeParse(Object.fromEntries(url.searchParams))
    if (!parsed.success) {
      return NextResponse.json(
        { error: translate('calendar_sync.errors.invalidQuery', 'Invalid query parameters'), details: parsed.error.flatten() },
        { status: 400 },
      )
    }

    const { from, to, ownerUserId, cursor, limit } = parsed.data
    const fromDate = new Date(from)
    const toDate = new Date(to)
    const decodedCursor = decodeCursor(cursor)

    const em = (container.resolve('em') as EntityManager).fork()
    const where: Record<string, unknown> = {
      tenantId,
      organizationId,
      deletedAt: null,
      startsAt: { $lt: toDate },
      endsAt: { $gt: fromDate },
    }
    if (ownerUserId) {
      where.ownerUserId = ownerUserId
    }
    if (decodedCursor) {
      where.$or = [
        { startsAt: { $gt: decodedCursor.startsAt } },
        { startsAt: decodedCursor.startsAt, id: { $gt: decodedCursor.id } },
      ]
    }

    const rows = await findWithDecryption(em, CalendarExternalEvent, where, {
      orderBy: { startsAt: 'ASC', id: 'ASC' },
      limit: limit + 1,
    }, { tenantId, organizationId })

    const hasMore = rows.length > limit
    const pageRows = hasMore ? rows.slice(0, limit) : rows

    const connIds = [...new Set(pageRows.map((r) => r.connectionId))]
    const connections =
      connIds.length > 0
        ? await em.find(CalendarConnection, {
            id: { $in: connIds },
            organizationId,
            tenantId,
          })
        : []
    const connById = new Map(connections.map((c) => [c.id, c]))

    const items = pageRows.map((row) =>
      serializeExternalEventListItem(row, connById.get(row.connectionId), userId),
    )
    const last = pageRows[pageRows.length - 1]
    const nextCursor = hasMore && last ? encodeCursor(last.startsAt, last.id) : null

    return NextResponse.json({
      items,
      nextCursor,
      truncated: hasMore,
    })
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    throw err
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Calendar Sync',
  summary: 'List external calendar availability events (server-side redacted)',
  methods: {
    GET: {
      summary: 'List external calendar events in a date range',
      query: calendarEventsQuerySchema,
      responses: [
        {
          status: 200,
          description: 'Paged external calendar events',
          schema: z.object({
            items: z.array(z.record(z.string(), z.unknown())),
            nextCursor: z.string().nullable(),
            truncated: z.boolean(),
          }),
        },
      ],
    },
  },
}
