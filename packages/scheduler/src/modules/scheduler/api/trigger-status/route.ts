import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { type AuthContext, getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { checkLiveInstallationSuperAdmin } from '@open-mercato/shared/lib/auth/installationSuperAdmin'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { EntityManager } from '@mikro-orm/core'
import { schedulerExecutionBacklogSchema } from '../../../../trigger-provider/health.js'
import { readSchedulerTriggerStatus } from '../../../../trigger-provider/runtime.js'
import { readPostgresDeploymentHealthFromEm } from '../../lib/postgresTriggerStore.js'

const logger = createLogger('scheduler').child({ component: 'trigger-status' })

export const metadata = {
  GET: {
    requireAuth: true,
    requireFeatures: ['scheduler.jobs.view'],
  },
}

const triggerStatusResponseSchema = z.object({
  provider: z.string(),
  mode: z.enum(['default', 'explicit']),
  state: z.enum(['healthy', 'degraded', 'unknown']),
  observedAt: z.string().datetime().nullable(),
  reasonCode: z.string().optional(),
  executionBacklog: schedulerExecutionBacklogSchema.optional(),
})

const triggerStatusQuerySchema = z.object({
  fresh: z.string().optional().describe('Set to 1 or true to bypass the bounded health cache and re-probe.'),
})

const errorResponseSchema = z.object({
  error: z.string(),
})

export async function GET(req: NextRequest, context?: { auth?: AuthContext }) {
  const { translate } = await resolveTranslations()
  const auth = context?.auth === undefined ? await getAuthFromRequest(req) : context.auth
  if (!auth?.sub) {
    return NextResponse.json(
      { error: translate('scheduler.error.unauthorized', 'Unauthorized') },
      { status: 401 },
    )
  }

  const container = await createRequestContainer()
  const allowed = await checkLiveInstallationSuperAdmin(container, auth)
  if (!allowed) {
    return NextResponse.json(
      { error: translate('scheduler.error.access_denied', 'Access denied') },
      { status: 403 },
    )
  }

  try {
    const freshParam = req.nextUrl.searchParams.get('fresh')
    const fresh = freshParam !== null && parseBooleanToken(freshParam) === true

    const em = container.hasRegistration?.('em')
      ? container.resolve<EntityManager>('em')
      : undefined
    const callbacks = em
      ? {
          readDeploymentHealth: (opts: {
            deploymentId: string
            providerId: string
            maxHeartbeatAgeMs: number
            maxPendingAgeMs: number
          }) => readPostgresDeploymentHealthFromEm(em, opts),
        }
      : undefined

    const { status } = await readSchedulerTriggerStatus({ fresh, callbacks })
    const sanitized = triggerStatusResponseSchema.parse({
      provider: status.provider,
      mode: status.mode,
      state: status.state,
      observedAt: status.observedAt,
      ...(status.reasonCode ? { reasonCode: status.reasonCode } : {}),
      ...(status.executionBacklog ? { executionBacklog: status.executionBacklog } : {}),
    })

    return NextResponse.json(sanitized, {
      headers: {
        'Cache-Control': 'no-store',
      },
    })
  } catch (error: unknown) {
    logger.error('Failed to read scheduler trigger status', { err: error })
    try {
      getTelemetryRuntime()?.reportError(error, {
        module: 'scheduler',
        code: 'scheduler.trigger_status_failed',
      })
    } catch {
      // ignore telemetry reporting failures
    }
    return NextResponse.json(
      { error: translate('scheduler.trigger_status.error_load', 'Failed to read recurring trigger status') },
      { status: 500 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Scheduler',
  summary: 'Read deployment recurring trigger provider health',
  methods: {
    GET: {
      summary: 'Get sanitized trigger provider status',
      description:
        'Returns bounded, sanitized deployment-level health for the active recurring trigger provider. Restricted to live interactive installation superadmins.',
      query: triggerStatusQuerySchema,
      responses: [
        { status: 200, description: 'Sanitized trigger provider health status', schema: triggerStatusResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorResponseSchema },
        { status: 403, description: 'Forbidden — requires live installation superadmin access', schema: errorResponseSchema },
        { status: 500, description: 'Internal server error', schema: errorResponseSchema },
      ],
    },
  },
}
