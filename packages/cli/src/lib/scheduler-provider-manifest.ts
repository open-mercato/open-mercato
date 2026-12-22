import { existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  initializeSchedulerTriggerProviders,
  isSchedulerTriggerProviderError,
  type SchedulerTriggerProviderManifest,
} from '@open-mercato/scheduler/trigger-provider'
import { SCHEDULER_PROVIDERS_GENERATED_FILE } from './generators/scheduler-providers'

export async function bootstrapSchedulerTriggerProviders(appDir: string): Promise<void> {
  const generatedDir = path.join(appDir, '.mercato', 'generated')
  const entry = path.join(generatedDir, SCHEDULER_PROVIDERS_GENERATED_FILE)
  let manifest: SchedulerTriggerProviderManifest = { schedulerProviders: [] }
  if (existsSync(entry)) {
    const { compileAppSourceFile } = await import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    const outFile = path.join(generatedDir, 'scheduler-providers.compiled.mjs')
    try {
      await compileAppSourceFile(entry, { appRoot: appDir, outFile, silent: true })
      const generated = await import(pathToFileURL(outFile).href) as SchedulerTriggerProviderManifest
      if (!Array.isArray(generated.schedulerProviders)) {
        throw new Error('[internal] Expected an array of scheduler trigger providers')
      }
      manifest = generated
    } catch (error) {
      if (isSchedulerTriggerProviderError(error)) throw error
      throw new Error(
        '[internal] Could not load the scheduler trigger provider manifest. Check src/providers/scheduler.ts and run yarn generate.',
      )
    }
  }
  await initializeSchedulerTriggerProviders(manifest.schedulerProviders)
}
