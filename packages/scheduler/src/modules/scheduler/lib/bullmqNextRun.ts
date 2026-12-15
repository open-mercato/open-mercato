import { readTriggerProviderNextRun } from './triggerProviderOps.js'

export const BULLMQ_NEXT_RUN_READ_TIMEOUT_MS = 2000

export type BullmqNextRun = {
  nextRunAt: Date
  pattern?: string
  every?: number
  timezone?: string
}

/**
 * Reads the instant the active async trigger provider (BullMQ by default)
 * will fire a schedule next. Delegates through the scheduler trigger-provider
 * seam so explicit provider configuration is honored and no route/helper opens
 * a standalone BullMQ client directly.
 */
export async function readBullmqNextRun(
  scheduleId: string,
  timeoutMs: number = BULLMQ_NEXT_RUN_READ_TIMEOUT_MS,
): Promise<BullmqNextRun | null> {
  return readTriggerProviderNextRun(scheduleId, timeoutMs)
}
