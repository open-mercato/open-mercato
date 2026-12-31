import { raw, type EntityManager } from '@mikro-orm/core'
import type { EntityManager as PostgreSqlEntityManager } from '@mikro-orm/postgresql'
import { decryptEntitiesWithFallbackScope } from '@open-mercato/shared/lib/encryption/subscriber'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { WorkflowInstance } from '../data/entities'
import { emitInstanceParkTransition } from './instance-lifecycle-events'
import { reportErrorSafely } from './report-error-safely'

const logger = createLogger('workflows')

/**
 * The parked wait a caller decided to resume, read from the snapshot it loaded
 * BEFORE any write of its own. `waitVersion` tells two occurrences of the same
 * wait apart once a loop brings the run back to the step, exactly as
 * `sendSignal`'s claim uses it.
 */
export type ObservedInstanceWait = {
  stepId: string | null
  waitVersion?: number
}

export const WORKFLOW_NOT_PAUSED_CODE = 'WORKFLOW_NOT_PAUSED'

/**
 * The 409 body a resume route answers when another request won the claim:
 * `error` in the caller's locale, `code` stable for clients.
 */
export async function resolveInstanceNotPausedBody(): Promise<{ error: string; code: typeof WORKFLOW_NOT_PAUSED_CODE }> {
  const { translate } = await resolveTranslations()
  return {
    error: translate('workflows.instances.errors.alreadyResumed', 'This run was already resumed by another request.'),
    code: WORKFLOW_NOT_PAUSED_CODE,
  }
}

export function observeInstanceWait(instance: WorkflowInstance): ObservedInstanceWait {
  return {
    stepId: instance.currentStepId ?? null,
    waitVersion: typeof instance.waitVersion === 'number' ? instance.waitVersion : undefined,
  }
}

/**
 * Resume an instance-level PAUSED wait so that exactly one caller wins it.
 *
 * Every resume path reads a snapshot first, so overlapping callers all see the
 * same PAUSED row; only the conditional UPDATE is atomic. It is scoped to the
 * instance's tenant and organization and pinned to the observed step and
 * `waitVersion`, so it also refuses a wait that was cancelled, moved on or
 * re-parked in the meantime. The claim and `afterClaim` writes share one
 * transaction. Failure leaves the original wait available for retry, while
 * commit publishes `workflows.instance.resumed` for the winning delivery.
 *
 * Returns `false` when another caller already won: the caller MUST NOT drive
 * the run and MUST NOT publish.
 */
export async function resumeObservedInstanceWait(
  em: EntityManager,
  instance: WorkflowInstance,
  observed: ObservedInstanceWait,
  afterClaim?: (trx: EntityManager) => Promise<void>,
): Promise<boolean> {
  const now = new Date()
  let claimed = false
  const claimAndResume = async (trx: EntityManager): Promise<boolean> => {
    const affected = await trx.nativeUpdate(
      WorkflowInstance,
      {
        id: instance.id,
        tenantId: instance.tenantId,
        organizationId: instance.organizationId,
        status: 'PAUSED',
        currentStepId: observed.stepId,
        ...(observed.waitVersion !== undefined ? { waitVersion: observed.waitVersion } : {}),
      },
      { status: 'RUNNING', updatedAt: now, waitVersion: raw('wait_version + 1') },
    )
    if (affected === 0) return false

    claimed = true
    instance.status = 'RUNNING'
    instance.updatedAt = now
    await afterClaim?.(trx)
    await emitInstanceParkTransition(trx, instance, 'PAUSED')
    return true
  }
  try {
    return afterClaim ? await em.transactional(claimAndResume) : await claimAndResume(em)
  } catch (error) {
    if (claimed) {
      try {
        await em.refresh(instance)
        await decryptEntitiesWithFallbackScope(instance, {
          em: em as PostgreSqlEntityManager,
          tenantId: instance.tenantId,
          organizationId: instance.organizationId,
        })
      } catch (refreshError) {
        em.clear()
        logger.error('Failed to reload the instance after rolling back a resume', { instanceId: instance.id, err: refreshError })
        reportErrorSafely(refreshError, { module: 'workflows', code: 'workflows.instance_resume_claim.refresh_failed' })
      }
    }
    throw error
  }
}
