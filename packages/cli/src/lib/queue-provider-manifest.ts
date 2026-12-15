import { existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { initializeQueueProviders } from '@open-mercato/queue/driver-runtime'
import type { QueueProviderManifest } from '@open-mercato/queue/driver'
import { QUEUE_PROVIDERS_GENERATED_FILE } from './generators/queue-providers'

export async function bootstrapQueueProviders(appDir: string): Promise<void> {
  const generatedDir = path.join(appDir, '.mercato', 'generated')
  const entry = path.join(generatedDir, QUEUE_PROVIDERS_GENERATED_FILE)
  let manifest: QueueProviderManifest = { queueProviders: [] }
  if (existsSync(entry)) {
    const { compileAppSourceFile } = await import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    const outFile = path.join(generatedDir, 'queue-providers.compiled.mjs')
    try {
      await compileAppSourceFile(entry, { appRoot: appDir, outFile, silent: true })
      const generated = await import(pathToFileURL(outFile).href) as QueueProviderManifest
      if (!Array.isArray(generated.queueProviders)) throw new Error('[internal] Expected an array of queue providers')
      manifest = generated
    } catch {
      throw new Error('[internal] Could not load the queue provider manifest. Check src/providers/queue.ts and run yarn generate.')
    }
  }
  await initializeQueueProviders(manifest.queueProviders, { qualifications: manifest.queueRouteQualifications })
}
