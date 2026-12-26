import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { calendarOrganizationId } from '../../../lib/organization'
import { reportCalendarRouteError } from '../../../lib/route-errors'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CrudHttpError, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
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

export async function POST(req: Request, context?: { auth?: AuthContext }) {
  try {
    const auth = context?.auth ?? await getAuthFromRequest(req)
    if (!auth?.tenantId || !auth.sub) {
      throw new CrudHttpError(401, { error: (await resolveTranslations()).t('calendar_sync.errors.unauthorized') })
    }
    const parsed = calendarSetupRetrySchema.parse(await req.json())
    const container = await createRequestContainer()
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const organizationId = calendarOrganizationId(scope, auth)
    if (!organizationId) throw new CrudHttpError(400, { error: (await resolveTranslations()).t('calendar_sync.errors.organizationRequired') })

    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: {
        userId: auth.sub,
        tenantId: auth.tenantId,
        organizationId,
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

    const em = (container.resolve('em') as EntityManager).fork()

    const outcome = await runHubReadCommittedTx(em, async (trx) => {
      const channel = await readChannelRow(trx, channelId, auth.tenantId!, LockMode.PESSIMISTIC_WRITE)
      if (!channel || channel.userId !== auth.sub || (channel.organizationId && channel.organizationId !== organizationId)) {
        throw notFound((await resolveTranslations()).t('calendar_sync.errors.notFound'))
      }

      const existingConn = await trx.findOne(CalendarConnection, {
        channelId,
        tenantId: auth.tenantId!,
        deletedAt: null,
      })

      if (existingConn) {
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
        if ((setup.organizationId && setup.organizationId !== organizationId) || (setup.userId && setup.userId !== auth.sub)) {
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
      { channelId, tenantId: auth.tenantId, organizationId },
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
    },
  },
}
