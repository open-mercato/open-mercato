import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  SCHEDULER_PROVIDERS_GENERATED_FILE,
  findSchedulerProviderManifest,
  generateSchedulerProviders,
  renderSchedulerProvidersRegistry,
} from '../scheduler-providers'
import type { PackageResolver } from '../../resolver'

function createTempApp(): { appDir: string; outputDir: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'om-sched-gen-'))
  const appDir = path.join(root, 'app')
  const outputDir = path.join(appDir, '.mercato', 'generated')
  fs.mkdirSync(path.join(appDir, 'src', 'providers'), { recursive: true })
  return {
    appDir,
    outputDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  }
}

describe('generateSchedulerProviders', () => {
  it('emits an empty registry when src/providers/scheduler.ts is absent', async () => {
    const { appDir, outputDir, cleanup } = createTempApp()
    try {
      const resolver = {
        getAppDir: () => appDir,
        getOutputDir: () => outputDir,
      } as unknown as PackageResolver
      await generateSchedulerProviders({ resolver, quiet: true })
      const content = fs.readFileSync(path.join(outputDir, SCHEDULER_PROVIDERS_GENERATED_FILE), 'utf8')
      expect(content).toContain('export const schedulerProviders: ReadonlyArray<SchedulerTriggerProviderRegistration> = []')
    } finally {
      cleanup()
    }
  })

  it('re-exports src/providers/scheduler.ts via a literal relative import without evaluating it', async () => {
    const { appDir, outputDir, cleanup } = createTempApp()
    try {
      const manifestPath = path.join(appDir, 'src', 'providers', 'scheduler.ts')
      fs.writeFileSync(manifestPath, 'throw new Error("must not be evaluated during generate")\n')
      expect(findSchedulerProviderManifest(appDir)).toBe(manifestPath)
      const rendered = renderSchedulerProvidersRegistry(outputDir, manifestPath)
      expect(rendered).toContain("import { schedulerProviders as appSchedulerProviders } from '../../src/providers/scheduler'")
      expect(rendered).toContain('export const schedulerProviders: ReadonlyArray<SchedulerTriggerProviderRegistration> = appSchedulerProviders')
    } finally {
      cleanup()
    }
  })

  it('rejects unsupported manifest extensions', () => {
    const { appDir, cleanup } = createTempApp()
    try {
      fs.writeFileSync(path.join(appDir, 'src', 'providers', 'scheduler.mjs'), 'export const schedulerProviders = []\n')
      expect(() => findSchedulerProviderManifest(appDir)).toThrow(/Unsupported scheduler trigger provider manifest/)
    } finally {
      cleanup()
    }
  })
})
