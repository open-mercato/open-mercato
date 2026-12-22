import { reportCalendarRouteError } from '../../lib/route-errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import {
  isExplicitlyEmptyOrganizationScope,
  resolveActiveOrganizationId,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { calendarOrganizationId } from '../../lib/organization'
import { CalendarChannelSetup, CalendarConnection } from '../../data/entities'
import { calendarSetupsQuerySchema } from '../../data/validators'
import { readChannelRowsByIds } from '../../lib/channel-reader'
import { deriveSetupState } from '../../lib/lifecycle'
import { getCalendarProviderAdapter } from '../../lib/provider'
import { isCalendarProviderAvailable } from '../../lib/provider-catalog'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['calendar_sync.connect'] },
}

const cursorSchema = z.object({
  createdAt: z.string(),
  channelId: z.string().uuid(),
})

function decodeCursor(raw?: string): { createdAt: Date; channelId: string } | null {
  if (!raw) return null
  try {
    const parsed = cursorSchema.parse(JSON.parse(Buffer.from(raw, 'base64').toString('utf8')))
    const date = new Date(parsed.createdAt)
    if (Number.isNaN(date.getTime())) return null
    return { createdAt: date, channelId: parsed.channelId }
  } catch {
    return null
  }
}

function encodeCursor(createdAt: Date, channelId: string): string {
  return Buffer.from(JSON.stringify({ createdAt: createdAt.toISOString(), channelId }), 'utf8').toString('base64')
}

export async function GET(req: Request, context?: { auth?: AuthContext }) {
  try {
    const auth = context?.auth ?? await getAuthFromRequest(req)
    if (!auth?.tenantId || !auth.sub) {
      throw new CrudHttpError(401, { error: (await resolveTranslations()).t('calendar_sync.errors.unauthorized') })
    }
    const url = new URL(req.url)
    const query = calendarSetupsQuerySchema.parse(Object.fromEntries(url.searchParams))
    const cursor = decodeCursor(query.cursor)
    if (query.cursor && !cursor) {
      throw new CrudHttpError(400, { error: (await resolveTranslations()).t('calendar_sync.errors.invalidQuery') })
    }

    const container = await createRequestContainer()
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    if (scope.selectionRejected || (scope.tenantId && scope.tenantId !== auth.tenantId)) {
      throw new CrudHttpError(400, { error: (await resolveTranslations()).t('calendar_sync.errors.organizationRequired') })
    }
    const orgFilter = resolveOrganizationScopeFilter(scope, auth)
    if (isExplicitlyEmptyOrganizationScope(scope) || (orgFilter.organizationIds !== undefined && orgFilter.organizationIds.length === 0)) {
      return NextResponse.json({ setups: [], organizationRequiredConnections: [] })
    }
    let resolvedOrgId = calendarOrganizationId(scope, auth)
    if (!resolvedOrgId) {
      const activeOrgId = resolveActiveOrganizationId(
        auth as { orgId?: string | null; actorOrgId?: unknown; tenantId?: string | null; actorTenantId?: unknown },
      )
      if (
        activeOrgId &&
        (!scope.filterIds || scope.filterIds.includes(activeOrgId)) &&
        (!scope.allowedIds || scope.allowedIds.includes(activeOrgId))
      ) {
        resolvedOrgId = activeOrgId
      }
    }
    const em = (container.resolve('em') as EntityManager).fork()

    // Deliberately cross-organization for the caller's own rows (tenant_id + user_id).
    const setupWhere: Record<string, unknown> = {
      tenantId: auth.tenantId,
      userId: auth.sub,
    }
    if (cursor) {
      setupWhere.$or = [
        { createdAt: { $gt: cursor.createdAt } },
        { createdAt: cursor.createdAt, channelId: { $gt: cursor.channelId } },
      ]
    }

    const [setupRows, orgLessConnections] = await Promise.all([
      em.find(CalendarChannelSetup, setupWhere, {
        orderBy: { createdAt: 'ASC', channelId: 'ASC' },
        limit: query.limit + 1,
      }),
      em.find(
        CalendarConnection,
        {
          tenantId: auth.tenantId,
          userId: auth.sub,
          organizationId: null,
          deletedAt: null,
        },
        { orderBy: { createdAt: 'ASC' } },
      ),
    ])

    const hasMore = setupRows.length > query.limit
    const pageSetups = setupRows.slice(0, query.limit)
    const channels = await readChannelRowsByIds(
      em,
      pageSetups.map((s) => s.channelId),
      auth.tenantId,
    )

    const availability = new Map<string, Promise<boolean>>()
    function providerAvailableFor(providerKey: string, organizationId: string | null) {
      const key = JSON.stringify([providerKey, organizationId])
      const cached = availability.get(key)
      if (cached) return cached
      const result = isCalendarProviderAvailable(container, providerKey, {
        tenantId: auth!.tenantId!, organizationId, organizationIds: orgFilter.organizationIds,
      })
      availability.set(key, result)
      return result
    }

    const pendingSetups = await Promise.all(pageSetups.map(async (setup) => {
      const channel = channels.get(setup.channelId) ?? null
      const providerKey = channel?.providerKey ?? 'unknown'
      const adapter = getCalendarProviderAdapter(providerKey)
      const providerLabelKey = adapter?.labelKey ?? `calendar_sync.providers.${providerKey}`
      const providerAvailable = await providerAvailableFor(providerKey, setup.organizationId ?? channel?.organizationId ?? resolvedOrgId)
      return {
        channelId: setup.channelId,
        providerKey,
        providerLabelKey,
        providerSuiteLabelKey: adapter?.suiteLabelKey ?? providerLabelKey,
        providerIcon: adapter?.icon ?? null,
        providerAvailable,
        accountIdentifier: channel?.externalIdentifier ?? null,
        channelUpdatedAt: channel?.updatedAt?.toISOString?.() ?? null,
        attempts: setup.attempts,
        lastAttemptAt: setup.lastAttemptAt?.toISOString() ?? null,
        lastError: setup.lastError ?? null,
        retryAfterAt: setup.retryAfterAt?.toISOString() ?? null,
        state: deriveSetupState(channel, setup),
      }
    }))

    const orgRequiredChannels = await readChannelRowsByIds(
      em,
      orgLessConnections.map((c) => c.channelId),
      auth.tenantId,
    )

    const organizationRequiredConnections = await Promise.all(orgLessConnections.map(async (conn) => {
      const adapter = getCalendarProviderAdapter(conn.providerKey)
      const channel = orgRequiredChannels.get(conn.channelId) ?? null
      const providerLabelKey = adapter?.labelKey ?? `calendar_sync.providers.${conn.providerKey}`
      const providerAvailable = await providerAvailableFor(conn.providerKey, resolvedOrgId)
      return {
        id: conn.id,
        channelId: conn.channelId,
        providerKey: conn.providerKey,
        providerLabelKey,
        providerSuiteLabelKey: adapter?.suiteLabelKey ?? providerLabelKey,
        providerIcon: adapter?.icon ?? null,
        providerAvailable,
        accountIdentifier: channel?.externalIdentifier ?? null,
        channelUpdatedAt: channel?.updatedAt?.toISOString?.() ?? null,
        externalCalendarId: conn.externalCalendarId,
        status: conn.status,
        lastError: conn.lastError ?? 'organization_required',
        guidanceCode: 'organization_required' as const,
      }
    }))

    const last = pageSetups[pageSetups.length - 1]
    const nextCursor = hasMore && last ? encodeCursor(last.createdAt, last.channelId) : undefined

    return NextResponse.json({
      setups: pendingSetups,
      organizationRequiredConnections,
      ...(nextCursor ? { nextCursor } : {}),
    })
  } catch (err) {
    if (isCrudHttpError(err)) return crudHttpErrorResponse(err)
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: (await resolveTranslations()).t('calendar_sync.errors.validation'), details: err.issues }, { status: 400 })
    }
    reportCalendarRouteError(err, 'calendar_sync.loadSetups')
    return NextResponse.json({ error: (await resolveTranslations()).t('calendar_sync.errors.loadSetups') }, { status: 500 })
  }
}

export const openApi = {
  tags: ['Calendar Sync'],
  summary: 'List caller pending calendar setups and org-less connections',
  methods: {
    GET: {
      summary: 'List caller pending setups',
      query: calendarSetupsQuerySchema,
      responses: [
        {
          status: 200,
          description: 'Pending setups and organization_required connections',
          schema: z.object({
            setups: z.array(
              z.object({
                channelId: z.string().uuid(),
                providerKey: z.string(),
                providerLabelKey: z.string(),
                providerSuiteLabelKey: z.string().optional(),
                providerIcon: z.string().nullable().optional(),
                providerAvailable: z.boolean().optional(),
                accountIdentifier: z.string().nullable().optional(),
                channelUpdatedAt: z.string().nullable().optional(),
                attempts: z.number().int(),
                lastAttemptAt: z.string().nullable(),
                lastError: z.string().nullable(),
                retryAfterAt: z.string().nullable(),
                state: z.enum(['setting_up', 'setup_failed', 'setup_blocked_reauth']),
              }),
            ),
            organizationRequiredConnections: z.array(
              z.object({
                id: z.string().uuid(),
                channelId: z.string().uuid(),
                providerKey: z.string(),
                providerLabelKey: z.string(),
                providerSuiteLabelKey: z.string().optional(),
                providerIcon: z.string().nullable().optional(),
                providerAvailable: z.boolean().optional(),
                accountIdentifier: z.string().nullable().optional(),
                channelUpdatedAt: z.string().nullable().optional(),
                externalCalendarId: z.string(),
                status: z.string(),
                lastError: z.string(),
                guidanceCode: z.literal('organization_required'),
              }),
            ),
            nextCursor: z.string().optional(),
          }),
        },
      ],
    },
  },
}
