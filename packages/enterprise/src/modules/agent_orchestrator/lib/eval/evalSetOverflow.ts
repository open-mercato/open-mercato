import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { EvalSetTooLargeError, freezeManifest, type ManifestScope } from './manifest'

const logger = createLogger('agent_orchestrator').child({ component: 'eval-set-overflow' })

export type EvalSetOverflow = { bytes: number; maxBytes: number }

/**
 * Says whether the approved cases of an agent no longer fit one eval set, which
 * would make every database run fail. Advisory: it never fails the caller.
 */
export async function findEvalSetOverflow(
  em: EntityManager,
  scope: ManifestScope,
  agentId: string,
): Promise<EvalSetOverflow | null> {
  try {
    await freezeManifest(em, scope, { agentId })
    return null
  } catch (error) {
    if (error instanceof EvalSetTooLargeError) return { bytes: error.bytes, maxBytes: error.maxBytes }
    logger.warn('Could not check the eval set size', { agentId, err: error })
    return null
  }
}
