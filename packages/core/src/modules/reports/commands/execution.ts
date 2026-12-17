import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { registerCommand, type CommandHandler } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { ReportExecution } from '../data/entities'
import { isReportsAdmin } from '../lib/folder-acl'
import { resolveAccessForUser } from '../lib/access'
import { tryResolveProgressService } from '../lib/async-run'
import { readTierConfig } from '../lib/tiers'
import { requireTenant } from './shared'

const logger = createLogger('reports').child({ component: 'commands/execution' })

export const executionCancelSchema = z.object({ id: z.string().uuid() })
export type ExecutionCancelInput = z.infer<typeof executionCancelSchema>

export type ExecutionCancelResult = { executionId: string; status: ReportExecution['status'] }

/**
 * Request cancellation of an async execution (requester or `reports.admin`).
 * A `pending` run is cancelled at once; a `running` one gets
 * `cancel_requested_at` + a cancelling `ProgressJob`, and the worker aborts
 * its statement (`pg_cancel_backend`) on its next poll. A `running` row older
 * than the async timeout has no live worker left to poll, so it is cancelled
 * at once. Idempotent.
 */
const cancelExecutionCommand: CommandHandler<ExecutionCancelInput, ExecutionCancelResult> = {
  id: 'reports.execution.cancel',
  async execute(rawInput, ctx) {
    const input = executionCancelSchema.parse(rawInput)
    const { tenantId, organizationId, userId } = requireTenant(ctx)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const execution = await em.findOne(
      ReportExecution,
      { id: input.id, tenantId, organizationId } as Record<string, unknown>,
      { fields: ['id', 'status', 'requestedByUserId', 'progressJobId', 'cancelRequestedAt', 'completedAt', 'startedAt'] as never },
    )
    if (!execution) throw new CrudHttpError(404, { error: 'Execution not found' })
    if (execution.requestedByUserId !== userId) {
      const access = await resolveAccessForUser(ctx.container, em, userId, { tenantId, organizationId })
      if (!isReportsAdmin(access.userFeatures)) throw new CrudHttpError(404, { error: 'Execution not found' })
    }
    if (execution.status !== 'pending' && execution.status !== 'running') {
      return { executionId: execution.id, status: execution.status }
    }
    const now = new Date()
    execution.cancelRequestedAt = execution.cancelRequestedAt ?? now
    const orphaned =
      execution.status === 'running' &&
      (!execution.startedAt || now.getTime() - execution.startedAt.getTime() > readTierConfig().asyncTimeoutMs)
    if (execution.status === 'pending' || orphaned) {
      execution.status = 'cancelled'
      execution.completedAt = now
    }
    await em.flush()
    const progress = tryResolveProgressService(ctx.container)
    if (progress && execution.progressJobId) {
      try {
        if (execution.status === 'cancelled') await progress.markCancelled(execution.progressJobId, { tenantId, organizationId })
        else await progress.cancelJob(execution.progressJobId, { tenantId, organizationId, userId })
      } catch (err) {
        logger.warn('Could not update the progress job on cancel', { executionId: execution.id, err })
      }
    }
    return { executionId: execution.id, status: execution.status }
  },
  buildLog: ({ result }) => ({
    actionLabel: 'Cancel report execution',
    resourceKind: 'reports.execution',
    resourceId: result.executionId,
  }),
}

registerCommand(cancelExecutionCommand)

export { cancelExecutionCommand }
