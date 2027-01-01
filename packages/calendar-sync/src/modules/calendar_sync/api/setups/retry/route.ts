import { reportCalendarRouteError } from '../../../lib/route-errors'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CrudHttpError, forbidden, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CalendarChannelSetup, CalendarConnection } from '../../../data/entities'
import { calendarSetupRetrySchema } from '../../../data/validators'
import { readChannelRow } from '../../../lib/channel-reader'
import { runHubReadCommittedTx } from '../../../lib/lifecycle'
import { hasCalendarProviderAdapter } from '../../../lib/provider'
import { enqueueLifecycleReconcile } from '../../../lib/queues'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['calendar_sync.connect'] },
}

const retryRateLimit = readEndpointRateLimitConfig('CALENDAR_SYNC_SETUP_RETRY', {
  points: 1, duration: 60, keyPrefix: 'calendar_sync_setup_retry',
})

function normalizeNonEmptyId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeIdList(ids: readonly string[] | null | undefined): string[] | null {
  if (!Array.isArray(ids)) return null
  return Array.from(
    new Set(
      ids
        .map((id) => normalizeNonEmptyId(id))
        .filter((id): id is string => id !== null),
    ),
  )
}

function isOrganizationAllowed(
  organizationId: string | null | undefined,
  scopedOrganizationIds: readonly string[] | null,
): boolean {
  const normalized = normalizeNonEmptyId(organizationId)
  if (normalized === null) return true
  if (scopedOrganizationIds === null) return true
  return scopedOrganizationIds.includes(normalized)
}

async function resolveRetryOrganizationScope(params: {
  scope: OrganizationScope
  tenantId: string
}): Promise<{
  effectiveOrganizationId: string | null
  scopedOrganizationIds: string[] | null
}> {
  const { scope, tenantId } = params
  const allowedIds = normalizeIdList(scope.allowedIds)
  if (
    normalizeNonEmptyId(scope.tenantId) !== tenantId
    || (allowedIds !== null && allowedIds.length === 0)
  ) {
    throw forbidden()
  }

  if (scope.selectionRejected === true) {
    if (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(scope)) {
      throw forbidden()
    }
    const translations = await resolveTranslations()
    const error = typeof translations.translate === 'function'
      ? translations.translate(
          'directory.errors.organizationSelectionInvalid',
          'Your selected organization is no longer available. Please re-select an organization and try again.',
        )
      : translations.t('directory.errors.organizationSelectionInvalid')
    throw new CrudHttpError(422, {
      error,
      code: 'organization_selection_invalid',
    })
  }

  if (isExplicitlyEmptyOrganizationScope(scope)) {
    throw forbidden()
  }

  const filterIds = normalizeIdList(scope.filterIds)
  const selectedOrganizationId = normalizeNonEmptyId(scope.selectedId)
  if (
    selectedOrganizationId !== null
    && (
      (allowedIds !== null && !allowedIds.includes(selectedOrganizationId))
      || (filterIds !== null && !filterIds.includes(selectedOrganizationId))
    )
  ) {
    throw forbidden()
  }

  const allowedSet = allowedIds !== null ? new Set(allowedIds) : null
  const rawScopedOrganizationIds = filterIds !== null
    ? filterIds
    : selectedOrganizationId !== null
      ? [selectedOrganizationId]
      : allowedIds
  const scopedOrganizationIds = rawScopedOrganizationIds !== null
    ? (allowedSet
        ? rawScopedOrganizationIds.filter((id) => allowedSet.has(id))
        : rawScopedOrganizationIds)
    : null
  if (scopedOrganizationIds !== null && scopedOrganizationIds.length === 0) {
    throw forbidden()
  }

  const effectiveOrganizationId = selectedOrganizationId
    ?? (scopedOrganizationIds && scopedOrganizationIds.length === 1 ? scopedOrganizationIds[0] : null)

  return { effectiveOrganizationId, scopedOrganizationIds }
}

export async function POST(req: Request, context?: { auth?: AuthContext }) {
  try {
    const auth = context?.auth ?? await getAuthFromRequest(req)
    if (!auth?.tenantId || !auth.sub) {
      throw new CrudHttpError(401, { error: (await resolveTranslations()).t('calendar_sync.errors.unauthorized') })
    }
    let rawBody: unknown
    try {
      rawBody = await req.json()
    } catch {
      throw new CrudHttpError(400, { error: (await resolveTranslations()).t('calendar_sync.errors.validation') })
    }
    const parsed = calendarSetupRetrySchema.parse(rawBody)
    const container = await createRequestContainer()
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const { effectiveOrganizationId, scopedOrganizationIds: allowedScope } = await resolveRetryOrganizationScope({
      scope,
      tenantId: auth.tenantId,
    })

    const scopedOrganizationIds = effectiveOrganizationId ? [effectiveOrganizationId] : allowedScope
    const em = (container.resolve('em') as EntityManager).fork()
    const ownedChannel = await readChannelRow(em, parsed.channelId, auth.tenantId)
    if (
      !ownedChannel
      || ownedChannel.userId !== auth.sub
      || !isOrganizationAllowed(ownedChannel.organizationId, scopedOrganizationIds)
    ) {
      throw notFound((await resolveTranslations()).t('calendar_sync.errors.notFound'))
    }

    const existingConnPreview = await em.findOne(
      CalendarConnection,
      { channelId: parsed.channelId, tenantId: auth.tenantId, deletedAt: null },
      { fields: ['id', 'userId', 'organizationId'] },
    )
    if (
      existingConnPreview
      && (
        (existingConnPreview.userId && existingConnPreview.userId !== auth.sub)
        || !isOrganizationAllowed(existingConnPreview.organizationId, scopedOrganizationIds)
      )
    ) {
      throw notFound((await resolveTranslations()).t('calendar_sync.errors.notFound'))
    }

    const existingSetupPreview = existingConnPreview
      ? null
      : await em.findOne(
          CalendarChannelSetup,
          { channelId: parsed.channelId, tenantId: auth.tenantId },
          { fields: ['channelId', 'userId', 'organizationId'] },
        )
    if (
      existingSetupPreview
      && (
        (existingSetupPreview.userId && existingSetupPreview.userId !== auth.sub)
        || !isOrganizationAllowed(existingSetupPreview.organizationId, scopedOrganizationIds)
      )
    ) {
      throw notFound((await resolveTranslations()).t('calendar_sync.errors.notFound'))
    }

    const guardOrganizationId =
      normalizeNonEmptyId(ownedChannel.organizationId)
      ?? normalizeNonEmptyId(existingConnPreview?.organizationId)
      ?? normalizeNonEmptyId(existingSetupPreview?.organizationId)
      ?? effectiveOrganizationId

    if (!guardOrganizationId) {
      throw new CrudHttpError(400, { error: (await resolveTranslations()).t('calendar_sync.errors.organizationRequired') })
    }

    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: {
        userId: auth.sub,
        tenantId: auth.tenantId,
        organizationId: guardOrganizationId,
        organizationScope: scope,
      },
      input: {
        resourceKind: 'calendar_sync.channel_setup',
        resourceId: parsed.channelId,
        operation: 'update',
        mutationPayload: parsed as Record<string, unknown>,
      },
    })
    if (!guardResult.ok) {
      throw new CrudHttpError(guardResult.errorStatus, guardResult.errorBody)
    }

    const { channelId } = calendarSetupRetrySchema.parse({
      ...parsed,
      ...guardResult.modifiedPayload,
      channelId: parsed.channelId,
    })

    const nowMs = Date.now()
    const limiter = container.resolve<RateLimiterService>('rateLimiterService', { allowUnregistered: true })
    if (limiter && !(await limiter.consume(`${auth.tenantId}:${auth.sub}:${channelId}`, retryRateLimit)).allowed) {
      throw new CrudHttpError(429, {
        error: (await resolveTranslations()).t('calendar_sync.errors.retryLimit'),
        code: 'rate_limited',
      })
    }

    const outcome = await runHubReadCommittedTx(em, async (trx) => {
      const channel = await readChannelRow(trx, channelId, auth.tenantId!, LockMode.PESSIMISTIC_WRITE)
      if (
        !channel
        || channel.userId !== auth.sub
        || !isOrganizationAllowed(channel.organizationId, [guardOrganizationId])
      ) {
        throw notFound((await resolveTranslations()).t('calendar_sync.errors.notFound'))
      }

      const existingConn = await trx.findOne(CalendarConnection, {
        channelId,
        tenantId: auth.tenantId!,
        deletedAt: null,
      })

      if (existingConn) {
        if (
          (existingConn.userId && existingConn.userId !== auth.sub)
          || !isOrganizationAllowed(existingConn.organizationId, [guardOrganizationId])
        ) {
          throw notFound((await resolveTranslations()).t('calendar_sync.errors.notFound'))
        }
        if (!existingConn.organizationId || existingConn.lastError === 'organization_required') {
          return { queued: true as const, retryAfterAt: null as string | null }
        }
        return { queued: false as const, retryAfterAt: null as string | null }
      }

      // Pending setup or no-setup-row branches require a connected calendar channel
      if (channel.deletedAt || channel.status !== 'connected') {
        throw new CrudHttpError(409, {
          error: (await resolveTranslations()).t('calendar_sync.errors.channelDisconnected'),
          code: 'channel_not_connected',
        })
      }
      if (!hasCalendarProviderAdapter(channel.providerKey)) {
        throw new CrudHttpError(400, {
          error: (await resolveTranslations()).t('calendar_sync.errors.provider'),
          code: 'unsupported_provider',
        })
      }

      const setup = await trx.findOne(
        CalendarChannelSetup,
        { channelId, tenantId: auth.tenantId! },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      )

      if (setup) {
        if (
          (setup.userId && setup.userId !== auth.sub)
          || !isOrganizationAllowed(setup.organizationId, [guardOrganizationId])
        ) {
          throw notFound((await resolveTranslations()).t('calendar_sync.errors.notFound'))
        }
        setup.attempts = 0
        setup.lastAttemptAt = null
        setup.attemptToken = null
        setup.lastError = null
        await trx.flush()
        return {
          queued: true as const,
          retryAfterAt: setup.retryAfterAt?.toISOString() ?? null,
        }
      }

      // Guarded insert: create setup row if still no connection exists
      const connRecheck = await trx.findOne(CalendarConnection, {
        channelId,
        tenantId: auth.tenantId!,
        deletedAt: null,
      })
      if (connRecheck) {
        if (
          (connRecheck.userId && connRecheck.userId !== auth.sub)
          || !isOrganizationAllowed(connRecheck.organizationId, [guardOrganizationId])
        ) {
          throw notFound((await resolveTranslations()).t('calendar_sync.errors.notFound'))
        }
        if (!connRecheck.organizationId || connRecheck.lastError === 'organization_required') {
          return { queued: true as const, retryAfterAt: null as string | null }
        }
        return { queued: false as const, retryAfterAt: null as string | null }
      }

      const freshSetup = trx.create(CalendarChannelSetup, {
        channelId: channel.id,
        tenantId: channel.tenantId,
        organizationId: channel.organizationId,
        userId: auth.sub!,
        attempts: 0,
      })
      trx.persist(freshSetup)
      await trx.flush()
      return { queued: true as const, retryAfterAt: null as string | null }
    })

    if (!outcome.queued) {
      return NextResponse.json({ queued: false }, { status: 200 })
    }

    const delayMs = outcome.retryAfterAt
      ? Math.max(0, new Date(outcome.retryAfterAt).getTime() - nowMs)
      : undefined
    await enqueueLifecycleReconcile(
      { channelId, tenantId: auth.tenantId, organizationId: guardOrganizationId },
      delayMs && delayMs > 0 ? { delayMs } : undefined,
    )
    await guardResult.runAfterSuccess()

    return NextResponse.json(
      {
        queued: true,
        ...(outcome.retryAfterAt ? { retryAfterAt: outcome.retryAfterAt } : {}),
      },
      { status: 202 },
    )
  } catch (err) {
    if (isCrudHttpError(err)) return crudHttpErrorResponse(err)
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: (await resolveTranslations()).t('calendar_sync.errors.validation'), details: err.issues }, { status: 400 })
    }
    reportCalendarRouteError(err, 'calendar_sync.retrySetupFailed')
    return NextResponse.json({ error: (await resolveTranslations()).t('calendar_sync.errors.retrySetupFailed') }, { status: 500 })
  }
}

const retryErrorSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
})

export const openApi = {
  tag: 'Calendar Sync',
  summary: 'Retry pending calendar discovery or organization pinning',
  methods: {
    POST: {
      summary: 'Retry calendar channel setup',
      requestBody: { contentType: 'application/json', schema: calendarSetupRetrySchema },
      responses: [
        {
          status: 202,
          description: 'Setup retry queued',
          schema: z.object({ queued: z.literal(true), retryAfterAt: z.string().optional() }),
        },
        {
          status: 200,
          description: 'Connection already active',
          schema: z.object({ queued: z.literal(false) }),
        },
      ],
      errors: [
        { status: 400, description: 'Invalid payload or unsupported provider', schema: retryErrorSchema },
        { status: 401, description: 'Unauthorized', schema: retryErrorSchema },
        { status: 403, description: 'Forbidden or empty organization scope', schema: retryErrorSchema },
        { status: 404, description: 'Calendar channel not found in authorized scope', schema: retryErrorSchema },
        { status: 409, description: 'Calendar channel is not connected', schema: retryErrorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: retryErrorSchema },
        { status: 429, description: 'Retry rate limit exceeded', schema: retryErrorSchema },
      ],
    },
  },
}
