import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('customers')

export type ActivityRefreshHandler = () => void | Promise<void>

export type RetryAwareMutationRunner = <T>(
  operation: () => Promise<T>,
  mutationPayload?: Record<string, unknown>,
  onSuccess?: () => void | Promise<void>,
) => Promise<T>

/**
 * Runs an activity write through a guarded-mutation runner and hands it `refreshAfterRetry`
 * as the mutation's `onSuccess`, so a write that the conflict UI retries successfully after
 * this call rejected still refreshes. The direct success leaves the refresh to the caller,
 * which keeps its own post-success order. Without a runner the write runs unguarded.
 */
export async function runGuardedActivityWrite<T>(
  runner: RetryAwareMutationRunner | undefined,
  operation: () => Promise<T>,
  mutationPayload: Record<string, unknown>,
  refreshAfterRetry: ActivityRefreshHandler | undefined,
  component: string,
): Promise<T> {
  if (!runner) return operation()
  let directCallSettled = false
  try {
    return await runner(operation, mutationPayload, () => {
      if (!directCallSettled) return
      return runActivityRefresh(refreshAfterRetry, component)
    })
  } finally {
    directCallSettled = true
  }
}

/**
 * Runs a refresh that follows an activity change without letting its failure reach the
 * caller: the change itself already succeeded, so a failed reload must not be reported
 * to the user as a failed mutation.
 */
export async function runActivityRefresh(
  refresh: ActivityRefreshHandler | undefined,
  component: string,
): Promise<void> {
  if (!refresh) return
  try {
    await refresh()
  } catch (err) {
    logger.warn('Activity refresh failed', { component, err })
    try {
      reportTelemetryError(err, {
        module: 'customers',
        code: 'customers.activity_refresh_failed',
        attributes: { component },
      })
    } catch (reportingErr) {
      logger.warn('Activity refresh failure could not be reported', { component, err: reportingErr })
    }
  }
}
