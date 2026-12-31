import { installNextSubpathResolveHook } from '@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'

export type SeederCommandSource = ModuleCli | (() => Promise<ModuleCli>)

export async function runSeeder(
  commandOrLoader: SeederCommandSource,
  argv: string[],
  operation: string,
): Promise<number> {
  installNextSubpathResolveHook()

  const { createResolver } = await import('@open-mercato/cli/lib/resolver')
  const appDir = createResolver().getAppDir()
  process.chdir(appDir)

  const { loadAppEnv } = await import('@open-mercato/cli/lib/load-env')
  await loadAppEnv()

  const { bootstrapQueueProviders } = await import('@open-mercato/cli/lib/queue-provider-manifest')
  await bootstrapQueueProviders(appDir)
  const { bootstrapSchedulerTriggerProviders } = await import('@open-mercato/cli/lib/scheduler-provider-manifest')
  await bootstrapSchedulerTriggerProviders(appDir)
  const { bootstrapEventTransportProviders } = await import('@open-mercato/cli/lib/event-transport-manifest')
  await bootstrapEventTransportProviders(appDir)
  const { bootstrapVectorStoreProviders } = await import('@open-mercato/cli/lib/vector-provider-manifest')
  await bootstrapVectorStoreProviders(appDir)
  const { bootstrapFromAppRoot } = await import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
  await bootstrapFromAppRoot(appDir)

  try {
    const command = typeof commandOrLoader === 'function' ? await commandOrLoader() : commandOrLoader
    const { runDatabaseCliCommand } = await import('@open-mercato/shared/lib/db/cli')
    await runDatabaseCliCommand(command, argv, operation)
    return Number(process.exitCode ?? 0)
  } finally {
    await closeRuntime()
  }
}

async function closeRuntime(): Promise<void> {
  const { closeSchedulerTriggerProviders } = await import('@open-mercato/scheduler/trigger-provider')
  await closeSchedulerTriggerProviders()
  const { closeQueueProviders } = await import('@open-mercato/queue/driver-runtime')
  await closeQueueProviders()
  const { flushBeforeExit } = await import('@open-mercato/cli/lib/flush-before-exit')
  await flushBeforeExit()
  const { closeEventTransports } = await import('@open-mercato/events/transport')
  await closeEventTransports()
  if (process.env.OM_KMS_DRIVER !== undefined) {
    const { closeKmsDriver } = await import('@open-mercato/shared/lib/encryption/kms-driver')
    await closeKmsDriver()
  }
}
