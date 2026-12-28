import type { EntityManager } from '@mikro-orm/core'
import { z } from 'zod'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportStepProgress, stepProgressBodySchema } from '../lib/step-progress'

const logger = createLogger('workflows')

/**
 * Applies the inbound `workflows.step.progress_reported` contract. Ephemeral so
 * it runs inline for both persistent and non-persistent emits; progress is
 * telemetry, and a lost report is superseded by the next one.
 *
 * Fail-closed on scope: the emitter MUST attach the trusted tenant +
 * organization scope (`emit(id, payload, { tenantId, organizationId })`) and it
 * must equal the payload's — a payload can never address another tenant's run.
 */
export const metadata = {
  event: 'workflows.step.progress_reported',
  persistent: false,
  id: 'workflows:step-progress-reported',
}

const scopeSchema = z.object({
  instanceId: z.string().uuid(),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
})

type SubscriberContext = {
  resolve: <T = unknown>(name: string) => T
  tenantId?: string | null
  organizationId?: string | null
}

export default async function handle(payload: unknown, ctx: SubscriberContext): Promise<void> {
  const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
  const scope = scopeSchema.safeParse(record)
  const body = stepProgressBodySchema.safeParse(record)
  if (!scope.success || !body.success) {
    logger.warn('ignored malformed step progress report')
    return
  }
  if (ctx.tenantId !== scope.data.tenantId || ctx.organizationId !== scope.data.organizationId) {
    logger.warn('ignored step progress report without a matching trusted scope', { instanceId: scope.data.instanceId })
    return
  }

  // Fork a dedicated EntityManager so this ephemeral subscriber's flush is isolated from any caller UnitOfWork.
  const em = ctx.resolve<EntityManager>('em').fork()
  const result = await reportStepProgress(em, { ...body.data, ...scope.data })
  if (!result.ok) {
    logger.debug('step progress report not applied', { instanceId: scope.data.instanceId, reason: result.reason })
  }
}
