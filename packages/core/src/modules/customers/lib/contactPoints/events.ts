import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { onTransactionLifetimeComplete } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { emitCustomersEvent } from '../../events'
import { contentEqualsSnapshot } from './snapshots'
import type { ContactPointRowChange, ContactPointSnapshot } from './types'

const logger = createLogger('customers').child({ component: 'contact-points' })

function attemptReport(report: () => void): void {
  try {
    report()
  } catch {
    return
  }
}

/**
 * Records a lost contact-point side effect without exposing contact values. Never throws: the logger and the
 * telemetry runtime are attempted independently, so an outage of either cannot turn the reported failure into a
 * new one or stop the side effects queued after it.
 */
export function reportContactPointSideEffectFailure(error: unknown): void {
  const code = 'customers.contact_point_side_effect_failed'
  const errorType = error instanceof TypeError ? 'TypeError' : 'Error'
  attemptReport(() => logger.error('Contact point side effect failed', { code, errorType }))
  attemptReport(() => getTelemetryRuntime()?.reportError(new Error(`[internal] ${code} (${errorType})`), { module: 'customers', code }))
}

export function contactPointEventTransition(before: ContactPointSnapshot | null, after: ContactPointSnapshot | null) {
  if (after && !after.deletedAt) {
    if (!before || before.deletedAt) return 'created'
    return before.updatedAt === after.updatedAt && contentEqualsSnapshot(before, after) ? null : 'updated'
  }
  return before && !before.deletedAt ? 'deleted' : null
}

export function emitContactPointEvents(
  em: EntityManager,
  ctx: Pick<CommandRuntimeContext, 'bulkImport'>,
  changes: readonly Pick<ContactPointRowChange, 'before' | 'after'>[],
): void {
  if (ctx.bulkImport?.skipEvents) return
  for (const { before, after } of changes) {
    const transition = contactPointEventTransition(before, after)
    const row = after ?? before
    if (!transition || !row) continue
    const { id, entityId, kind, tenantId, organizationId, updatedAt } = row
    const payload = { id, entityId, kind, tenantId, organizationId, updatedAt }
    onTransactionLifetimeComplete(em, async (outcome) => {
      if (outcome !== 'committed') return
      try {
        await emitCustomersEvent(`customers.contact_point.${transition}`, payload, { persistent: true, tenantId, organizationId })
      } catch (error) {
        reportContactPointSideEffectFailure(error)
      }
    })
  }
}
