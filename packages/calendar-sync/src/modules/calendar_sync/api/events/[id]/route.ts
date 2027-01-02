import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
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
} from '../../../lib/authorizedOrgScope'
import { CalendarConnection, CalendarExternalEvent } from '../../../data/entities'
import { resolvePersonMatcher, type ResolverLike } from '../../../lib/runtime-deps'
import { isExternalEventRedactedForViewer } from '../../../lib/redaction'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['calendar_sync.view'] },
}

const paramsSchema = z.object({
  id: z.string().uuid(),
})

function normalizeMatches(
  raw: Map<string, string> | Record<string, string> | Array<{ email: string; personId: string }> | null | undefined,
): Map<string, string> {
  const out = new Map<string, string>()
  if (!raw) return out
  if (raw instanceof Map) {
    for (const [k, v] of raw.entries()) out.set(k.toLowerCase(), v)
    return out
  }
  if (Array.isArray(raw)) {
    for (const item of raw) out.set(item.email.toLowerCase(), item.personId)
    return out
  }
  for (const [k, v] of Object.entries(raw)) out.set(k.toLowerCase(), v)
  return out
}

export async function GET(
  req: Request,
  context: { auth?: AuthContext; params: Promise<{ id: string }> | { id: string } },
) {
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

    const resolvedParams = await Promise.resolve(context.params)
    const parsedParams = paramsSchema.safeParse(resolvedParams)
    if (!parsedParams.success) {
      return NextResponse.json({ error: translate('calendar_sync.errors.invalidEvent', 'Invalid event id') }, { status: 400 })
    }

    const em = (container.resolve('em') as EntityManager).fork()
    const event = await findOneWithDecryption(em, CalendarExternalEvent, {
      id: parsedParams.data.id,
      tenantId,
      organizationId,
      deletedAt: null,
    }, undefined, { tenantId, organizationId })
    if (!event) {
      return NextResponse.json({ error: translate('calendar_sync.errors.notFound', 'Not found') }, { status: 404 })
    }

    const conn = await em.findOne(CalendarConnection, {
      id: event.connectionId,
      organizationId,
      tenantId,
    })

    const isOwner = event.ownerUserId === userId
    const redacted =
      isExternalEventRedactedForViewer(event, conn, userId) ||
      (!isOwner && (event.kind === 'focus_time' || event.kind === 'out_of_office'))

    if (redacted) {
      return NextResponse.json({ redacted: true })
    }

    // Batched lookup of attendee emails against CRM People
    const rawAttendees = Array.isArray(event.attendees) ? event.attendees : []
    const lookupEmails = [
      ...new Set(
        rawAttendees
          .filter((a) => !a.isResource && a.email)
          .map((a) => a.email.trim().toLowerCase()),
      ),
    ]

    let matchedMap = new Map<string, string>()
    if (lookupEmails.length > 0) {
      try {
        const matcher = resolvePersonMatcher(container as unknown as ResolverLike)
        if (matcher) {
          const res = await matcher.matchPeopleByEmails({
            emails: lookupEmails,
            tenantId,
            organizationId,
          })
          matchedMap = normalizeMatches(res)
        }
      } catch {
        // Optional dependency fallback
      }
    }

    const isPromotableKind = event.kind !== 'focus_time' && event.kind !== 'out_of_office'
    const attendees = rawAttendees
      .filter((a) => !a.isResource)
      .map((a) => {
        const email = a.email.trim().toLowerCase()
        const personId = matchedMap.get(email) ?? null
        return {
          email,
          name: a.name ?? null,
          status: a.status,
          isOrganizer: Boolean(a.isOrganizer),
          personId,
          canCreatePerson: !personId && Boolean(email),
        }
      })

    return NextResponse.json({
      redacted: false,
      id: event.id,
      providerKey: event.providerKey,
      kind: event.kind,
      isPrivate: isOwner ? event.isPrivate : false,
      isOwner,
      canPromote: isPromotableKind,
      requiresPrivateConfirmation: isOwner && event.isPrivate,
      startsAt: event.startsAt.toISOString(),
      endsAt: event.endsAt.toISOString(),
      allDay: event.allDay,
      timezone: event.timezone ?? null,
      title: event.title ?? null,
      description: event.description ?? null,
      location: event.location ?? null,
      meetingUrl: event.meetingUrl ?? null,
      meetingProvider: event.meetingProvider ?? null,
      meetingDetails: event.meetingDetails ?? null,
      organizerEmail: event.organizerEmail ?? null,
      htmlLink: event.htmlLink ?? null,
      attendees,
    })
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    throw err
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Calendar Sync',
  summary: 'Get external calendar event details (server-side redacted)',
  methods: {
    GET: {
      summary: 'Get details for one external calendar event',
      pathParams: paramsSchema,
      responses: [
        {
          status: 200,
          description: 'Event details or redacted marker',
          schema: z.record(z.string(), z.unknown()),
        },
        { status: 404, description: 'Calendar event not found' },
      ],
    },
  },
}
