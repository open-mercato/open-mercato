import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DISCOVERY_SELECTION_REPORT_INTEGRATION_ENV_VAR } from '../packages/cli/src/lib/testing/integration-discovery'
import { generateModulesTs, resolvePreset } from '../packages/create-app/src/lib/apply-starter-preset'
import { assertPackedModuleRegistration, withPackedStandaloneApp, withPackedStandaloneRegistry } from './lib/packed-kernel-boot'
import { runStandalonePresetInitialization } from './lib/standalone-preset-initialization'
import { runCommand } from './lib/verdaccio'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const scenarios = ['inventory', 'fulfillment', 'legacy'] as const
type StandaloneScenario = typeof scenarios[number]

const standaloneScenarios: Record<StandaloneScenario, { preset: string; omit: string[]; restored: string[] }> = {
  inventory: { preset: 'wms-inventory', omit: [], restored: [] },
  fulfillment: { preset: 'wms', omit: ['customers', 'wms_customers'], restored: [] },
  legacy: { preset: 'wms', omit: ['wms_sales', 'wms_customers'], restored: ['wms_sales', 'wms_customers'] },
}

async function main() {
  const requestedScenario = process.argv[2]
  const selected = requestedScenario ? scenarios.filter((scenario) => scenario === requestedScenario) : scenarios
  if (!selected.length || process.argv.length > 3) throw new Error(`Choose a WMS scenario from ${scenarios.join(', ')}`)

  await withPackedStandaloneRegistry(rootDir, async (registryUrl) => {
    for (const scenarioName of selected) {
      const { preset, omit, restored } = standaloneScenarios[scenarioName]
      const modules = resolvePreset(preset).modules.filter(({ id }) => !omit.includes(id))
      const requiredSpecs = scenarioName === 'inventory'
        ? ['TC-WMS-5260-standalone-boundaries.spec.ts']
        : ['TC-WMS-5260-sales-fulfillment.spec.ts']
      if (scenarioName === 'legacy') requiredSpecs.push('TC-WMS-5260-legacy-vendor.spec.ts')
      if (scenarioName === 'fulfillment') requiredSpecs.push('TC-SALES-9207-customers-optional.spec.ts')

      await runStandalonePresetInitialization(rootDir, {
        preset,
        registryUrl,
        afterScaffold(appDir) {
          if (omit.length) writeFileSync(path.join(appDir, 'src/modules.ts'), generateModulesTs(modules))
        },
        async afterInitialization(appDir, initEnv) {
          await assertPackedModuleRegistration(appDir, [...modules.map(({ id }) => id), ...restored])
          const queueDir = path.join(appDir, '.mercato', 'queue')
          const reportPath = path.join(appDir, '.mercato', 'wms-integration-selection.json')
          const env = {
            ...initEnv,
            NODE_OPTIONS: process.env.NODE_OPTIONS || '--max-old-space-size=8192',
            OM_TEST_MODE: '1',
            OM_TEST_AUTH_RATE_LIMIT_MODE: 'opt-in',
            QUEUE_BASE_DIR: queueDir,
            CACHE_STRATEGY: 'sqlite',
            CACHE_SQLITE_PATH: path.join(appDir, '.mercato', 'cache', 'cache.db'),
          }
          await withPackedStandaloneApp(appDir, env, (baseUrl, appEnv) => {
            runCommand('yarn', ['test:integration', ...requiredSpecs, '--workers=1'], {
              cwd: rootDir,
              env: {
                ...appEnv,
                NODE_ENV: 'test',
                BASE_URL: baseUrl,
                OM_INTEGRATION_TEST: 'true',
                OM_TEST_APP_ROOT: appDir,
                OM_WMS_STANDALONE_SCENARIO: scenarioName,
                [DISCOVERY_SELECTION_REPORT_INTEGRATION_ENV_VAR]: reportPath,
              },
            })
            const report: { paths: string[] } = JSON.parse(readFileSync(reportPath, 'utf8'))
            const discovered = new Set(report.paths.map((filePath) => path.basename(filePath)))
            for (const spec of requiredSpecs) assert.ok(discovered.has(spec), `${scenarioName} did not select ${spec}`)
          })
        },
      })
    }
  })
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
