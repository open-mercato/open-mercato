import { NextResponse } from 'next/server'
import { z } from 'zod'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CrudHttpError, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { runMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-registry'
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

export async function POST(req: Request) {
  try {
    const auth = await getAuthFromRequest(req)
    if (!auth?.tenantId || !auth.sub) {
      throw new CrudHttpError(401, { error: 'Unauthorized' })
    }
    const parsed = calendarConnectionRunSchema.parse(await req.json())
    const container = await createRequestContainer()

    const guardResult = await runMutationGuards({
      container,
      tenantId: auth.tenantId,
      organizationId: auth.orgId ?? null,
      userId: auth.sub,
      resourceKind: 'calendar_sync.connection',
      resourceId: parsed.id,
      operation: 'update',
      requestMethod: 'POST',
      requestHeaders: req.headers,
      mutationPayload: parsed,
    })
    if (!guardResult.ok) {
      throw new CrudHttpError(guardResult.status ?? 403, guardResult.body ?? { error: guardResult.message ?? 'Blocked' })
    }

    const em = (container.resolve('em') as EntityManager).fork()
    const now = new Date()

    let progressJobId: string | null = null
    if (parsed.mode === 'full') {
      try {
        const progressService = container.resolve<ProgressServiceLike>('progressService', { allowUnregistered: true })
        if (progressService?.createJob) {
          const job = await progressService.createJob(
            {
              jobType: 'calendar_sync.full_resync',
              name: 'Calendar full resync',
              meta: { connectionId: parsed.id },
            },
            { tenantId: auth.tenantId, organizationId: auth.orgId ?? null, userId: auth.sub },
          )
          progressJobId = job.id
        }
      } catch {
        progressJobId = null
      }
    }

    const outcome = await runHubReadCommittedTx(em, async (trx) => {
      const conn = await trx.findOne(
        CalendarConnection,
        { id: parsed.id, tenantId: auth.tenantId!, userId: auth.sub!, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      )
      if (!conn) {
        throw notFound('Calendar connection not found')
      }

      if (conn.status === 'requires_reauth') {
        throw new CrudHttpError(409, { error: 'Reconnect required before syncing', code: 'requires_reauth' })
      }
      if (conn.status === 'paused') {
        throw new CrudHttpError(409, { error: 'Connection is paused; reconnect first', code: 'paused' })
      }
      if (!conn.organizationId || conn.lastError === 'organization_required') {
        throw new CrudHttpError(409, { error: 'Organization is required before syncing', code: 'organization_required' })
      }
      if (conn.status === 'error' && conn.lastError === 'channel_error') {
        throw new CrudHttpError(409, { error: 'Backing channel is in error state', code: 'channel_error' })
      }

      if (parsed.mode === 'full' && conn.fullResyncRequestedAt) {
        const elapsed = now.getTime() - conn.fullResyncRequestedAt.getTime()
        if (elapsed < FULL_RESYNC_COOLDOWN_MS) {
          throw new CrudHttpError(429, {
            error: 'Full resync can be triggered at most once every 10 minutes',
            code: 'full_resync_rate_limited',
          })
        }
      }

      const channel = await readChannelRow(trx, conn.channelId, conn.tenantId, LockMode.PESSIMISTIC_READ)
      if (!channel || channel.deletedAt || channel.status !== 'connected') {
        throw new CrudHttpError(409, { error: 'Backing channel is not connected', code: 'channel_not_connected' })
      }

      if (conn.status === 'error') {
        conn.status = 'active'
        conn.lastError = null
        conn.statusChangedAt = now
        conn.consecutiveFailures = 0
      }

      if (parsed.mode === 'full') {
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
      return { connectionId: conn.id, tenantId: conn.tenantId }
    })

    await enqueueInboundSync({
      connectionId: outcome.connectionId,
      tenantId: outcome.tenantId,
    })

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
      return NextResponse.json({ error: 'Validation failed', details: err.issues }, { status: 400 })
    }
    return NextResponse.json({ error: 'Failed to enqueue calendar sync' }, { status: 500 })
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
