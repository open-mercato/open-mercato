import { reportCalendarRouteError } from '../../../lib/route-errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CrudHttpError, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import {
  assertExplicitBodyScopeMatches,
  buildCrudErrorResponse,
  buildScopedCommandContext,
  createScopeTranslate,
  normalizeScopeId,
  resolveAuthorizedSingleOrgScope,
} from '../../../lib/authorizedOrgScope'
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
  const translate = createScopeTranslate(await resolveTranslations())
  try {
    const auth = context?.auth ?? await getAuthFromRequest(req)
    const userId = normalizeScopeId(auth?.sub)
    if (!auth || !userId || (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId))) {
      throw new CrudHttpError(401, { error: translate('calendar_sync.errors.unauthorized', 'Unauthorized') })
    }
    let rawBody: unknown
    try {
      rawBody = await req.json()
    } catch {
      throw new CrudHttpError(400, { error: translate('calendar_sync.errors.invalidBody', 'Invalid JSON body') })
    }
    const container = await createRequestContainer()
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const resolved = await resolveAuthorizedSingleOrgScope({
      container,
      scope,
      auth,
      request: req,
      translate,
    })
    const { tenantId, organizationId } = resolved
    assertExplicitBodyScopeMatches(rawBody, { organizationId, tenantId }, translate)
    const parsed = calendarConnectionRunSchema.parse(rawBody)

    const em = (container.resolve('em') as EntityManager).fork()
    const owned = await em.findOne(CalendarConnection, {
      id: parsed.id, tenantId, organizationId, userId, deletedAt: null,
    }, { fields: ['id'] })
    if (!owned) throw new CrudHttpError(404, { error: translate('calendar_sync.errors.connectionNotFound', 'Calendar connection not found') })

    const scopedCtx = buildScopedCommandContext({ container, resolved, request: req })
    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: {
        userId,
        tenantId,
        organizationId,
        organizationScope: scopedCtx.organizationScope,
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
        { id: guarded.id, tenantId, organizationId, userId, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      )
      if (!conn) {
        throw notFound(translate('calendar_sync.errors.connectionNotFound', 'Calendar connection not found'))
      }

      if (conn.status === 'requires_reauth') {
        throw new CrudHttpError(409, { error: translate('calendar_sync.errors.reconnect', 'Reconnect required before syncing'), code: 'requires_reauth' })
      }
      if (conn.status === 'paused') {
        throw new CrudHttpError(409, { error: translate('calendar_sync.errors.reconnect', 'Reconnect required before syncing'), code: 'paused' })
      }
      if (!conn.organizationId || conn.lastError === 'organization_required') {
        throw new CrudHttpError(409, { error: translate('calendar_sync.errors.organizationRequired', 'Organization scope is required'), code: 'organization_required' })
      }
      if (conn.status === 'error' && conn.lastError === 'channel_error') {
        throw new CrudHttpError(409, { error: translate('calendar_sync.errors.channelError', 'Backing channel is in error state'), code: 'channel_error' })
      }

      if (guarded.mode === 'full' && conn.fullResyncRequestedAt) {
        const elapsed = now.getTime() - conn.fullResyncRequestedAt.getTime()
        if (elapsed < FULL_RESYNC_COOLDOWN_MS) {
          throw new CrudHttpError(429, {
            error: translate('calendar_sync.errors.resyncLimit', 'Full resync can be triggered at most once every 10 minutes'),
            code: 'full_resync_rate_limited',
          })
        }
      }

      const channel = await readChannelRow(trx, conn.channelId, conn.tenantId, LockMode.PESSIMISTIC_READ)
      if (!channel || channel.deletedAt || channel.status !== 'connected') {
        throw new CrudHttpError(409, { error: translate('calendar_sync.errors.channelDisconnected', 'Channel is not connected'), code: 'channel_not_connected' })
      }

      if (guarded.mode === 'full') {
        try {
          const progressService = container.resolve<ProgressServiceLike>('progressService', { allowUnregistered: true })
          if (progressService?.createJob) {
            const job = await progressService.createJob(
              {
                jobType: 'calendar_sync.full_resync',
                name: translate('calendar_sync.errors.progress', 'Calendar full resync'),
                meta: { connectionId: guarded.id },
              },
              { tenantId: conn.tenantId, organizationId, userId },
            )
            progressJobId = job.id
          }
        } catch (error) {
          reportCalendarRouteError(error, 'calendar_sync.createProgressJobFailed')
          progressJobId = null
        }
      }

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
        if (progressJobId) {
          conn.fullResyncProgressJobId = progressJobId
        }
      }

      await trx.flush()
      return { connectionId: conn.id, tenantId: conn.tenantId, progressJobId }
    })

    try {
      await enqueueInboundSync({ connectionId: outcome.connectionId, tenantId: outcome.tenantId })
    } catch (error) {
      if (guarded.mode === 'full') {
        await em.nativeUpdate(CalendarConnection, {
          id: outcome.connectionId, tenantId: outcome.tenantId, organizationId, userId,
          fullResyncRequestedAt: now, deletedAt: null,
        }, { fullResyncRequestedAt: null, fullResyncProgressJobId: null })
        if (outcome.progressJobId) {
          const progress = container.resolve<ProgressServiceLike>('progressService', { allowUnregistered: true })
          await progress?.failJob?.(outcome.progressJobId, { errorMessage: translate('calendar_sync.errors.progress', 'Calendar full resync') },
            { tenantId: outcome.tenantId, organizationId, userId })
        }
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
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: translate('calendar_sync.errors.validation', 'Validation failed'), details: err.issues }, { status: 400 })
    }
    reportCalendarRouteError(err, 'calendar_sync.syncQueueFailed')
    return NextResponse.json({ error: translate('calendar_sync.errors.syncQueueFailed', 'Could not queue calendar sync') }, { status: 500 })
  }
}

export const openApi = {
  tags: ['Calendar Sync'],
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
