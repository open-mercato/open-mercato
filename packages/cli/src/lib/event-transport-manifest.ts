import { existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  initializeEventTransports,
  isEventTransportError,
  type EventTransportManifest,
} from '@open-mercato/events/transport'
import { EVENT_TRANSPORT_PROVIDERS_GENERATED_FILE } from './generators/event-transport-providers'

export async function bootstrapEventTransportProviders(appDir: string): Promise<void> {
  const generatedDir = path.join(appDir, '.mercato', 'generated')
  const entry = path.join(generatedDir, EVENT_TRANSPORT_PROVIDERS_GENERATED_FILE)
  let manifest: EventTransportManifest = { eventTransportProviders: [] }
  if (existsSync(entry)) {
    const { compileAppSourceFile } = await import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    const outFile = path.join(generatedDir, 'event-transport-providers.compiled.mjs')
    try {
      await compileAppSourceFile(entry, { appRoot: appDir, outFile, silent: true })
      const generated = await import(pathToFileURL(outFile).href) as EventTransportManifest
      if (!Array.isArray(generated.eventTransportProviders)) {
        throw new Error('[internal] Expected an array of browser event transport providers')
      }
      manifest = generated
    } catch (error) {
      if (isEventTransportError(error)) throw error
      throw new Error(
        '[internal] Could not load the browser event transport manifest. Check src/providers/event-transport.ts and run yarn generate.',
      )
    }
  }
  await initializeEventTransports(manifest.eventTransportProviders)
}
