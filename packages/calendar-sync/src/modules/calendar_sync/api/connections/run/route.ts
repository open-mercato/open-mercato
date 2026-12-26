import { reportCalendarRouteError } from '../../../lib/route-errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { calendarOrganizationId } from '../../../lib/organization'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CrudHttpError, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { CalendarConnection } from '../../../data/entities'
import { calendarConnectionRunSchema } from '../../../data/validators'
import { readChannelRow } from '../../../lib/channel-reader'
import { runHubReadCommittedTx } from '../../../lib/lifecycle'
import { enqueueInboundSync } from '../../../lib/queues'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['calendar_sync.connect'] },
}

const FULL_RESYNC_COOLDOWN_MS = 10 * 60_000

type ProgressServiceLike = {
  failJob?: (id: string, input: { errorMessage: string }, scope: { tenantId: string; organizationId: string; userId: string }) => Promise<unknown>
  createJob?: (
    input: {
      jobType: string
      name: string
      description?: string
      totalCount?: number
      meta?: Record<string, unknown>
    },
    scope: { tenantId: string; organizationId?: string | null; userId?: string | null },
  ) => Promise<{ id: string }>
}

export async function POST(req: Request, context?: { auth?: AuthContext }) {
  try {
    const auth = context?.auth ?? await getAuthFromRequest(req)
    if (!auth?.tenantId || !auth.sub) {
      throw new CrudHttpError(401, { error: (await resolveTranslations()).t('calendar_sync.errors.unauthorized') })
    }
    const parsed = calendarConnectionRunSchema.parse(await req.json())
    const container = await createRequestContainer()
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const organizationId = calendarOrganizationId(scope, auth)
    if (!organizationId) throw new CrudHttpError(400, { error: (await resolveTranslations()).t('calendar_sync.errors.organizationRequired') })

    const em = (container.resolve('em') as EntityManager).fork()
    const owned = await em.findOne(CalendarConnection, {
      id: parsed.id, tenantId: auth.tenantId, organizationId, userId: auth.sub, deletedAt: null,
    }, { fields: ['id'] })
    if (!owned) throw new CrudHttpError(404, { error: (await resolveTranslations()).t('calendar_sync.errors.connectionNotFound') })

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
        resourceKind: 'calendar_sync.connection',
        resourceId: parsed.id,
        operation: 'update',
        mutationPayload: parsed as Record<string, unknown>,
      },
    })
    if (!guardResult.ok) {
      throw new CrudHttpError(guardResult.errorStatus, guardResult.errorBody)
    }

    const guarded = calendarConnectionRunSchema.parse({
      ...parsed,
      ...guardResult.modifiedPayload,
      id: parsed.id,
    })

    const now = new Date()

    let progressJobId: string | null = null
    const outcome = await runHubReadCommittedTx(em, async (trx) => {
      const conn = await trx.findOne(
        CalendarConnection,
        { id: guarded.id, tenantId: auth.tenantId!, organizationId, userId: auth.sub!, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      )
      if (!conn) {
        throw notFound((await resolveTranslations()).t('calendar_sync.errors.connectionNotFound'))
      }

      if (conn.status === 'requires_reauth') {
        throw new CrudHttpError(409, { error: (await resolveTranslations()).t('calendar_sync.errors.reconnect'), code: 'requires_reauth' })
      }
      if (conn.status === 'paused') {
        throw new CrudHttpError(409, { error: (await resolveTranslations()).t('calendar_sync.errors.reconnect'), code: 'paused' })
      }
      if (!conn.organizationId || conn.lastError === 'organization_required') {
        throw new CrudHttpError(409, { error: (await resolveTranslations()).t('calendar_sync.errors.organizationRequired'), code: 'organization_required' })
      }
      if (conn.status === 'error' && conn.lastError === 'channel_error') {
        throw new CrudHttpError(409, { error: (await resolveTranslations()).t('calendar_sync.errors.channelError'), code: 'channel_error' })
      }

      if (guarded.mode === 'full' && conn.fullResyncRequestedAt) {
        const elapsed = now.getTime() - conn.fullResyncRequestedAt.getTime()
        if (elapsed < FULL_RESYNC_COOLDOWN_MS) {
          throw new CrudHttpError(429, {
            error: (await resolveTranslations()).t('calendar_sync.errors.resyncLimit'),
            code: 'full_resync_rate_limited',
          })
        }
      }

      const channel = await readChannelRow(trx, conn.channelId, conn.tenantId, LockMode.PESSIMISTIC_READ)
      if (!channel || channel.deletedAt || channel.status !== 'connected') {
        throw new CrudHttpError(409, { error: (await resolveTranslations()).t('calendar_sync.errors.channelDisconnected'), code: 'channel_not_connected' })
      }

      const previousStatus = conn.status === 'error' ? {
        status: conn.status, lastError: conn.lastError, statusChangedAt: conn.statusChangedAt,
        consecutiveFailures: conn.consecutiveFailures,
      } : null
      const previousTraversal = guarded.mode === 'full' ? {
        fullResyncRequestedAt: conn.fullResyncRequestedAt ?? null, fullResyncProgressJobId: conn.fullResyncProgressJobId ?? null,
        traversalMode: conn.traversalMode, traversalRunId: conn.traversalRunId,
        traversalStartedAt: conn.traversalStartedAt, traversalHorizonFrom: conn.traversalHorizonFrom,
        traversalHorizonTo: conn.traversalHorizonTo, providerPageState: conn.providerPageState,
        traversalInvalidations: conn.traversalInvalidations,
      } : null

      if (conn.status === 'error') {
        conn.status = 'active'
        conn.lastError = null
        conn.statusChangedAt = now
        conn.consecutiveFailures = 0
      }

      if (guarded.mode === 'full') {
        conn.fullResyncRequestedAt = now
        conn.traversalMode = null
        conn.traversalRunId = null
        conn.traversalStartedAt = null
        conn.traversalHorizonFrom = null
        conn.traversalHorizonTo = null
        conn.providerPageState = null
        conn.traversalInvalidations = 0
        conn.fullResyncProgressJobId = null
      }

      await trx.flush()
      return { connectionId: conn.id, tenantId: conn.tenantId, leaseEpoch: conn.leaseEpoch, previousStatus, previousTraversal }
    })

    const reservation = {
      id: outcome.connectionId, tenantId: outcome.tenantId, organizationId, userId: auth.sub,
      deletedAt: null, status: 'active' as const, leaseEpoch: outcome.leaseEpoch,
      ...(outcome.previousStatus ? { statusChangedAt: now } : {}),
      ...(outcome.previousTraversal ? { fullResyncRequestedAt: now } : {}),
    }
    const progressScope = { tenantId: outcome.tenantId, organizationId, userId: auth.sub }
    const failProgress = async (id: string) => {
      try {
        const progress = container.resolve<ProgressServiceLike>('progressService', { allowUnregistered: true })
        await progress?.failJob?.(id, { errorMessage: (await resolveTranslations()).t('calendar_sync.errors.progress') }, progressScope)
      } catch (error) {
        reportCalendarRouteError(error, 'calendar_sync.failProgressJobFailed')
      }
    }

    // Create progress only after the cooldown reservation commits. A worker
    // or a newer request can take over before we attach the job.
    if (outcome.previousTraversal) {
      try {
        const progress = container.resolve<ProgressServiceLike>('progressService', { allowUnregistered: true })
        const job = await progress?.createJob?.({
          jobType: 'calendar_sync.full_resync',
          name: (await resolveTranslations()).t('calendar_sync.errors.progress'),
          meta: { connectionId: guarded.id },
        }, progressScope)
        if (job) {
          progressJobId = job.id
          const attached = await em.nativeUpdate(CalendarConnection, { ...reservation, fullResyncProgressJobId: null },
            { fullResyncProgressJobId: job.id })
          if (!attached) {
            await failProgress(job.id)
            progressJobId = null
          }
        }
      } catch (error) {
        if (progressJobId) await failProgress(progressJobId)
        progressJobId = null
        reportCalendarRouteError(error, 'calendar_sync.createProgressJobFailed')
      }
    }
    try {
      await enqueueInboundSync({ connectionId: outcome.connectionId, tenantId: outcome.tenantId })
    } catch (error) {
      if (outcome.previousStatus || outcome.previousTraversal) {
        const restored = await em.nativeUpdate(CalendarConnection, reservation, {
          ...outcome.previousStatus, ...outcome.previousTraversal,
        })
        if (restored && progressJobId) await failProgress(progressJobId)
      }
      throw error
    }
    await guardResult.runAfterSuccess()

    return NextResponse.json(
      {
        queued: true,
        ...(progressJobId ? { progressJobId } : {}),
      },
      { status: 202 },
    )
  } catch (err) {
    if (isCrudHttpError(err)) return crudHttpErrorResponse(err)
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: (await resolveTranslations()).t('calendar_sync.errors.validation'), details: err.issues }, { status: 400 })
    }
    reportCalendarRouteError(err, 'calendar_sync.syncQueueFailed')
    return NextResponse.json({ error: (await resolveTranslations()).t('calendar_sync.errors.syncQueueFailed') }, { status: 500 })
  }
}

export const openApi = {
  tag: 'Calendar Sync',
  summary: 'Trigger an incremental or full resync for a calendar connection',
  methods: {
    POST: {
      summary: 'Trigger calendar sync run',
      requestBody: { contentType: 'application/json', schema: calendarConnectionRunSchema },
      responses: [
        {
          status: 202,
          description: 'Sync job queued',
          schema: z.object({
            queued: z.boolean(),
            progressJobId: z.string().uuid().optional(),
          }),
        },
      ],
    },
  },
}
