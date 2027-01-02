import { reportCalendarRouteError } from '../../lib/route-errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  buildCrudErrorResponse,
  createScopeTranslate,
  isUnrestrictedAllOrganizationsScope,
  normalizeScopeId,
  resolveAuthorizedMultiOrgScope,
  resolveSuperAdminHomeOrgForTenant,
} from '../../lib/authorizedOrgScope'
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

function isChannelOrganizationAllowed(
  organizationId: string | null | undefined,
  allowedOrganizationIds: readonly string[] | null,
): boolean {
  const normalized = normalizeScopeId(organizationId)
  if (normalized === null) return true
  if (allowedOrganizationIds === null) return true
  return allowedOrganizationIds.includes(normalized)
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
    const resolved = resolveAuthorizedMultiOrgScope({
      scope,
      auth,
      request: req,
      translate,
      emptyScopeBehavior: 'empty',
    })

    const url = new URL(req.url)
    const query = calendarSetupsQuerySchema.parse(Object.fromEntries(url.searchParams))
    const cursor = decodeCursor(query.cursor)
    if (query.cursor && !cursor) {
      throw new CrudHttpError(400, { error: translate('calendar_sync.errors.invalidQuery', 'Invalid query parameters') })
    }

    if (resolved.isEmpty) {
      return NextResponse.json({ setups: [], organizationRequiredConnections: [] })
    }

    const { tenantId, organizationIds } = resolved
    let resolvedOrgId = resolved.selectedOrganizationId
      ?? (organizationIds && organizationIds.length === 1 ? organizationIds[0] : null)
    if (!resolvedOrgId && isSuperAdminAuth(auth) && isUnrestrictedAllOrganizationsScope(scope)) {
      resolvedOrgId = resolveSuperAdminHomeOrgForTenant(auth, tenantId)
    }
    const em = (container.resolve('em') as EntityManager).fork()

    const MAX_SETUP_FILTER_PAGES = 10
    const buildSetupWhere = (pageCursor: { createdAt: Date; channelId: string } | null): Record<string, unknown> => {
      const setupWhere: Record<string, unknown> = {
        tenantId,
        userId,
      }
      const setupAndConditions: Record<string, unknown>[] = []
      if (organizationIds !== null) {
        setupAndConditions.push({
          $or: [
            { organizationId: null },
            { organizationId: { $in: organizationIds } },
          ],
        })
      }
      if (pageCursor) {
        setupAndConditions.push({
          $or: [
            { createdAt: { $gt: pageCursor.createdAt } },
            { createdAt: pageCursor.createdAt, channelId: { $gt: pageCursor.channelId } },
          ],
        })
      }
      if (setupAndConditions.length > 0) {
        setupWhere.$and = setupAndConditions
      }
      return setupWhere
    }

    const orgLessConnectionsPromise = em.find(
      CalendarConnection,
      {
        tenantId,
        userId,
        organizationId: null,
        deletedAt: null,
      },
      { orderBy: { createdAt: 'ASC' } },
    )

    const collectedVisible: Array<{ setup: CalendarChannelSetup; channel: Awaited<ReturnType<typeof readChannelRowsByIds>> extends Map<string, infer V> ? V | null : null }> = []
    let batchCursor = cursor
    let dbExhausted = false
    for (let pageAttempt = 0; pageAttempt < MAX_SETUP_FILTER_PAGES; pageAttempt += 1) {
      const batchRows = await em.find(CalendarChannelSetup, buildSetupWhere(batchCursor), {
        orderBy: { createdAt: 'ASC', channelId: 'ASC' },
        limit: query.limit + 1,
      })
      if (batchRows.length === 0) {
        dbExhausted = true
        break
      }
      const batchHasMore = batchRows.length > query.limit
      const batchChannels = await readChannelRowsByIds(
        em,
        batchRows.map((s) => s.channelId),
        tenantId,
      )
      for (const setup of batchRows) {
        const channel = batchChannels.get(setup.channelId) ?? null
        if (
          isChannelOrganizationAllowed(setup.organizationId, organizationIds)
          && isChannelOrganizationAllowed(channel?.organizationId, organizationIds)
        ) {
          collectedVisible.push({ setup, channel })
          if (collectedVisible.length > query.limit) {
            break
          }
        }
      }
      if (collectedVisible.length > query.limit || !batchHasMore) {
        if (!batchHasMore) dbExhausted = true
        break
      }
      const lastFetched = batchRows[batchRows.length - 1]
      batchCursor = { createdAt: lastFetched.createdAt, channelId: lastFetched.channelId }
    }

    const orgLessConnections = await orgLessConnectionsPromise
    const hasMore = collectedVisible.length > query.limit || !dbExhausted
    const visiblePage = collectedVisible.slice(0, query.limit)

    const availability = new Map<string, Promise<boolean>>()
    function providerAvailableFor(providerKey: string, organizationId: string | null) {
      const key = JSON.stringify([providerKey, organizationId])
      const cached = availability.get(key)
      if (cached) return cached
      const result = isCalendarProviderAvailable(container, providerKey, {
        tenantId,
        organizationId,
        organizationIds: organizationIds ?? undefined,
      })
      availability.set(key, result)
      return result
    }

    const pendingSetups = await Promise.all(visiblePage.map(async ({ setup, channel }) => {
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
      tenantId,
    )

    const visibleOrgLessConnections = orgLessConnections.filter((conn) => {
      const channel = orgRequiredChannels.get(conn.channelId) ?? null
      return isChannelOrganizationAllowed(channel?.organizationId, organizationIds)
    })

    const organizationRequiredConnections = await Promise.all(visibleOrgLessConnections.map(async (conn) => {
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

    const last = visiblePage[visiblePage.length - 1]
    const nextCursor = hasMore && last ? encodeCursor(last.setup.createdAt, last.setup.channelId) : undefined

    return NextResponse.json({
      setups: pendingSetups,
      organizationRequiredConnections,
      ...(nextCursor ? { nextCursor } : {}),
    })
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: translate('calendar_sync.errors.validation', 'Validation failed'), details: err.issues }, { status: 400 })
    }
    reportCalendarRouteError(err, 'calendar_sync.loadSetups')
    return NextResponse.json({ error: translate('calendar_sync.errors.loadSetups', 'Failed to load calendar setups') }, { status: 500 })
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
