import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  EVENT_TRANSPORT_PROVIDERS_GENERATED_FILE,
  findEventTransportProviderManifest,
  generateEventTransportProviders,
  renderEventTransportProvidersRegistry,
} from '../event-transport-providers'
import type { PackageResolver } from '../../resolver'

function createTempApp(): { appDir: string; outputDir: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'om-event-transport-gen-'))
  const appDir = path.join(root, 'app')
  const outputDir = path.join(appDir, '.mercato', 'generated')
  fs.mkdirSync(path.join(appDir, 'src', 'providers'), { recursive: true })
  return {
    appDir,
    outputDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  }
}

describe('generateEventTransportProviders', () => {
  it('emits an empty registry when src/providers/event-transport.ts is absent', async () => {
    const { appDir, outputDir, cleanup } = createTempApp()
    try {
      const resolver = {
        getAppDir: () => appDir,
        getOutputDir: () => outputDir,
      } as unknown as PackageResolver
      await generateEventTransportProviders({ resolver, quiet: true })
      const content = fs.readFileSync(path.join(outputDir, EVENT_TRANSPORT_PROVIDERS_GENERATED_FILE), 'utf8')
      expect(content).toContain('export const eventTransportProviders: ReadonlyArray<EventTransportRegistration> = []')
    } finally {
      cleanup()
    }
  })

  it('re-exports src/providers/event-transport.ts via a literal relative import without evaluating it', async () => {
    const { appDir, outputDir, cleanup } = createTempApp()
    try {
      const manifestPath = path.join(appDir, 'src', 'providers', 'event-transport.ts')
      fs.writeFileSync(manifestPath, 'throw new Error("must not be evaluated during generate")\n')
      expect(findEventTransportProviderManifest(appDir)).toBe(manifestPath)
      const rendered = renderEventTransportProvidersRegistry(outputDir, manifestPath)
      expect(rendered).toContain(
        "import { eventTransportProviders as appEventTransportProviders } from '../../src/providers/event-transport'",
      )
      expect(rendered).toContain(
        'export const eventTransportProviders: ReadonlyArray<EventTransportRegistration> = appEventTransportProviders',
      )
    } finally {
      cleanup()
    }
  })

  it('rejects unsupported manifest extensions', () => {
    const { appDir, cleanup } = createTempApp()
    try {
      fs.writeFileSync(
        path.join(appDir, 'src', 'providers', 'event-transport.mjs'),
        'export const eventTransportProviders = []\n',
      )
      expect(() => findEventTransportProviderManifest(appDir)).toThrow(/Unsupported event transport provider manifest/)
    } finally {
      cleanup()
    }
  })
})
