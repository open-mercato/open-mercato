import { readFileSync } from 'node:fs'
import path from 'node:path'
import { DISCOVERY_SELECTION_REPORT_INTEGRATION_ENV_VAR } from '../../packages/cli/src/lib/testing/integration-discovery'

import { withPackedStandaloneApp, withPackedStandaloneRegistry } from './packed-kernel-boot'
import { runStandalonePresetInitialization } from './standalone-preset-initialization'
import { runCommand } from './verdaccio'

const bootPresets = ['empty', 'crm', 'wms'] as const
type BootPreset = typeof bootPresets[number]
const requiredGoldenPath: Record<BootPreset, string> = {
  empty: 'TC-AUTH-8784-preset-boot-empty.spec.ts',
  crm: 'TC-CRM-8784-preset-boot-crm.spec.ts',
  wms: 'TC-WMS-8784-preset-boot-fulfillment.spec.ts',
}
const requiredCrawl = 'TC-CONF-8784-preset-boot-navigation.spec.ts'
const goldenPathRegressions: Record<BootPreset, string[]> = {
  empty: ['TC-DIR-015'],
  crm: ['TC-CRM-8801', 'TC-CRM-8802', 'TC-DICT-8803', 'TC-CONF-008', 'TC-CONF-009'],
  wms: [],
}

type PresetBootOptions = { preset: BootPreset; full: boolean; playwrightArgs: string[] }

export function parsePresetBootArgs(args: string[]): PresetBootOptions | null {
  const presetIndex = args.indexOf('--preset')
  if (presetIndex === -1) return null
  const preset = bootPresets.find((id) => id === args[presetIndex + 1])
  if (!preset) throw new Error(`Expected --preset to be one of: ${bootPresets.join(', ')}`)
  const playwrightArgs = args.filter((arg, index) => index !== presetIndex && index !== presetIndex + 1 && arg !== '--full')
  return { preset, full: args.includes('--full'), playwrightArgs }
}

export function assertPresetGoldenPaths(preset: BootPreset, paths: string[]): void {
  const selected = new Set(paths.map((file) => path.basename(file)))
  for (const required of [requiredCrawl, requiredGoldenPath[preset]]) {
    if (!selected.has(required)) throw new Error(`${preset} did not select the required integration spec ${required}`)
  }
}

export function runPresetBoot(rootDir: string, options: PresetBootOptions, nodeOptions: string): Promise<void> {
  return withPackedStandaloneRegistry(rootDir, (registryUrl) => runStandalonePresetInitialization(rootDir, {
    preset: options.preset,
    registryUrl,
    async afterInitialization(appDir, initEnv) {
      const env = {
        ...initEnv,
        NODE_OPTIONS: nodeOptions,
        OM_PRESET_BOOT: options.preset,
        OM_TEST_MODE: '1',
        OM_TEST_AUTH_RATE_LIMIT_MODE: 'opt-in',
        OM_TEST_EMAIL_CAPTURE_PATH: path.join(appDir, '.mercato', 'email-capture.jsonl'),
        OM_WEBHOOKS_ALLOW_PRIVATE_URLS: '1',
        QUEUE_BASE_DIR: path.join(appDir, '.mercato', 'queue'),
        CACHE_STRATEGY: 'sqlite',
        CACHE_SQLITE_PATH: path.join(appDir, '.mercato', 'cache', 'cache.db'),
      }
      await withPackedStandaloneApp(appDir, env, (baseUrl, appEnv) => {
        const args = options.full
          ? options.playwrightArgs
          : ['preset-boot', ...goldenPathRegressions[options.preset], ...options.playwrightArgs]
        const discoveryReport = path.join(appDir, '.mercato', 'preset-integration-discovery.json')
        runCommand('yarn', ['test:integration', ...args], {
          cwd: rootDir,
          env: {
            ...appEnv,
            NODE_ENV: 'test',
            BASE_URL: baseUrl,
            OM_INTEGRATION_TEST: 'true',
            OM_TEST_APP_ROOT: appDir,
            [DISCOVERY_SELECTION_REPORT_INTEGRATION_ENV_VAR]: discoveryReport,
          },
        })
        const report: { paths: string[] } = JSON.parse(readFileSync(discoveryReport, 'utf8'))
        assertPresetGoldenPaths(options.preset, report.paths)
      })
    },
  }))
}
