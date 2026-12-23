import type { EntityManager } from '@mikro-orm/core'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import {
  isDatabaseRuntimeEnabled,
  resolveCurrentDatabaseExecutionContext,
  runWithFreshDatabaseExecutionContext,
} from '@open-mercato/shared/lib/db/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { executeWorkflow } from './workflow-executor'

const logger = createLogger('workflows').child({ component: 'background-execution' })

export async function scheduleBackgroundWorkflow(
  instanceId: string,
  tenantId: string,
  options?: Parameters<typeof executeWorkflow>[3],
): Promise<void> {
  const context = await resolveCurrentDatabaseExecutionContext()
  if (isDatabaseRuntimeEnabled() && (context?.kind !== 'tenant' || context.tenantId !== tenantId.toLowerCase())) {
    throw new Error('[internal] Background workflow requires its active tenant context')
  }

  const execute = () => runInOwnedRequestScope(async () => {
    const container = await createRequestContainer()
    await executeWorkflow(container.resolve<EntityManager>('em'), container, instanceId, options)
  })
  setImmediate(() => {
    const run = async () => {
      if (context) await runWithFreshDatabaseExecutionContext(context, execute)
      else await execute()
    }
    void run().catch((error: unknown) => {
      logger.error('Background workflow execution error', { instanceId, err: error })
      reportTelemetryError(error, { module: 'workflows', code: 'workflows.background_execution_failed' })
    })
  })
}
