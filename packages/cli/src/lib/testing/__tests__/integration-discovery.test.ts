import os from 'node:os'
import path from 'node:path'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { discoverIntegrationSpecFiles, isAppOwnedIntegrationSpecPath, resolveModuleDependenciesForSpec } from '../integration-discovery'

async function writeTestFile(projectRoot: string, relativePath: string, content = 'export {}\n'): Promise<void> {
  const absolutePath = path.join(projectRoot, relativePath)
  await mkdir(path.dirname(absolutePath), { recursive: true })
  await writeFile(absolutePath, content, 'utf8')
}

describe('integration discovery', () => {
  let tempRoot = ''
  const previousEnterpriseFlag = process.env.OM_ENABLE_ENTERPRISE_MODULES
  const testEnvKeys = [
    'OM_TEST_DISCOVERY_AI_KEY',
    'OM_TEST_DISCOVERY_FALLBACK_AI_KEY',
    'OM_TEST_DISCOVERY_REQUIRED_KEY',
    'OM_TEST_DISCOVERY_WMS_SALES',
    'OM_TEST_APP_ROOT',
    'OM_INTEGRATION_APP_ONLY',
    'OM_INTEGRATION_SKIP_METADATA_FILTERS',
    'OM_INTEGRATION_DISCOVERY_SELECTION_REPORT',
  ] as const
  const previousTestEnvValues = new Map<string, string | undefined>()

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), 'om-integration-discovery-'))
    delete process.env.OM_ENABLE_ENTERPRISE_MODULES
    for (const key of testEnvKeys) {
      previousTestEnvValues.set(key, process.env[key])
      delete process.env[key]
    }
  })

  afterEach(async () => {
    if (tempRoot) {
      await rm(tempRoot, { recursive: true, force: true })
    }
    if (previousEnterpriseFlag === undefined) {
      delete process.env.OM_ENABLE_ENTERPRISE_MODULES
    } else {
      process.env.OM_ENABLE_ENTERPRISE_MODULES = previousEnterpriseFlag
    }
    for (const key of testEnvKeys) {
      const previousValue = previousTestEnvValues.get(key)
      if (previousValue === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = previousValue
      }
    }
    previousTestEnvValues.clear()
  })

  it('reports disabled modules and missing prerequisites without changing discovery or exposing values', async () => {
    for (const moduleId of ['catalog', 'cart']) {
      await writeTestFile(tempRoot, `packages/core/src/modules/${moduleId}/index.ts`)
    }
    const prefix = 'packages/core/src/modules/catalog/__integration__/'
    await writeTestFile(tempRoot, `${prefix}TC-OK.spec.ts`)
    await writeTestFile(tempRoot, 'packages/core/src/modules/cart/__integration__/TC-CART.spec.ts')
    await writeTestFile(tempRoot, `${prefix}TC-DEPENDENCY.spec.ts`, "export const integrationMeta = { dependsOnModules: ['customer_groups'] }")
    await writeTestFile(tempRoot, `${prefix}TC-ENV.spec.ts`, "export const integrationMeta = { requiredEnvVars: ['OM_TEST_DISCOVERY_REQUIRED_KEY'] }")
    await writeTestFile(tempRoot, `${prefix}TC-ANY-ENV.spec.ts`, "export const integrationMeta = { requiredAnyEnvVars: ['OM_TEST_DISCOVERY_AI_KEY', 'OM_TEST_DISCOVERY_FALLBACK_AI_KEY'] }")
    await writeTestFile(tempRoot, 'standalone-app/src/modules.ts', "export const enabledModules = [{ id: 'catalog', from: '@open-mercato/core' }]")
    process.env.OM_TEST_APP_ROOT = path.join(tempRoot, 'standalone-app')
    const excluded: { path: string; reason: string; details: string[] }[] = []
    const legacyRoot = path.join(tempRoot, '.ai', 'qa', 'tests')
    const selected = discoverIntegrationSpecFiles(tempRoot, legacyRoot, { onExcluded: (entry) => excluded.push(entry) })

    expect(selected).toEqual(discoverIntegrationSpecFiles(tempRoot, legacyRoot))
    expect(selected.map((entry) => entry.path)).toEqual([`${prefix}TC-OK.spec.ts`])
    expect(excluded).toEqual(expect.arrayContaining([
      { path: 'packages/core/src/modules/cart/__integration__/TC-CART.spec.ts', reason: 'owning-module-disabled', details: ['cart'] },
      { path: `${prefix}TC-DEPENDENCY.spec.ts`, reason: 'required-modules-disabled', details: ['customer_groups'] },
      { path: `${prefix}TC-ENV.spec.ts`, reason: 'required-environment-missing', details: ['OM_TEST_DISCOVERY_REQUIRED_KEY'] },
      { path: `${prefix}TC-ANY-ENV.spec.ts`, reason: 'required-any-environment-missing', details: ['OM_TEST_DISCOVERY_AI_KEY', 'OM_TEST_DISCOVERY_FALLBACK_AI_KEY'] },
    ]))

    process.env.OM_TEST_DISCOVERY_REQUIRED_KEY = 'private-prerequisite-sentinel'
    const configuredExclusions: typeof excluded = []
    const configured = discoverIntegrationSpecFiles(tempRoot, legacyRoot, { onExcluded: (entry) => configuredExclusions.push(entry) })
    expect(configured.some((entry) => entry.path === `${prefix}TC-ENV.spec.ts`)).toBe(true)
    expect(JSON.stringify(configuredExclusions)).not.toContain('private-prerequisite-sentinel')
  })

  it('applies folder and per-test metadata dependencies', async () => {
    await writeTestFile(tempRoot, 'apps/mercato/src/modules/sales/.gitkeep')
    await writeTestFile(tempRoot, 'apps/mercato/src/modules/auth/.gitkeep')
    await writeTestFile(
      tempRoot,
      'apps/mercato/src/modules/sales/__integration__/payments/meta.ts',
      "export const integrationMeta = { dependsOnModules: ['currencies'] }\n",
    )
    await writeTestFile(
      tempRoot,
      'apps/mercato/src/modules/sales/__integration__/payments/TC-SALES-001.spec.ts',
      'export {}\n',
    )
    await writeTestFile(
      tempRoot,
      'apps/mercato/src/modules/sales/__integration__/TC-SALES-002.spec.ts',
      'export {}\n',
    )
    await writeTestFile(
      tempRoot,
      'apps/mercato/src/modules/sales/__integration__/TC-SALES-002.meta.ts',
      "export const integrationMeta = { requiredModules: ['auth'] }\n",
    )

    let discovered = discoverIntegrationSpecFiles(tempRoot, path.join(tempRoot, '.ai', 'qa', 'tests'))
    expect(discovered.map((entry) => entry.path)).toEqual([
      'apps/mercato/src/modules/sales/__integration__/TC-SALES-002.spec.ts',
    ])

    await writeTestFile(tempRoot, 'apps/mercato/src/modules/currencies/.gitkeep')
    discovered = discoverIntegrationSpecFiles(tempRoot, path.join(tempRoot, '.ai', 'qa', 'tests'))
    expect(discovered.map((entry) => entry.path)).toEqual([
      'apps/mercato/src/modules/sales/__integration__/payments/TC-SALES-001.spec.ts',
      'apps/mercato/src/modules/sales/__integration__/TC-SALES-002.spec.ts',
    ])
  })

  it('keeps optional module probes runnable when their peer is disabled', async () => {
    const spec = 'apps/mercato/src/modules/sales/__integration__/TC-SALES-003.spec.ts'
    await writeTestFile(tempRoot, spec, "export const integrationMeta = { optionalModules: ['currencies'] }")

    expect(discoverIntegrationSpecFiles(tempRoot, path.join(tempRoot, '.ai', 'qa', 'tests'))).toEqual([
      expect.objectContaining({ path: spec, requiredModules: [] }),
    ])
    expect(resolveModuleDependenciesForSpec(tempRoot, spec, { includeOptional: true })).toEqual(['currencies'])
  })

  it('loads enterprise integration tests only when enterprise modules are enabled', async () => {
    await writeTestFile(tempRoot, 'packages/core/src/modules/sales/.gitkeep')
    await writeTestFile(
      tempRoot,
      'packages/core/src/modules/sales/__integration__/TC-SALES-010.spec.ts',
      'export {}\n',
    )
    await writeTestFile(
      tempRoot,
      'packages/enterprise/src/modules/sales/__integration__/TC-SALES-910.spec.ts',
      'export {}\n',
    )
    await writeTestFile(
      tempRoot,
      'packages/enterprise/src/modules/record_locks/__integration__/TC-LOCK-910.spec.ts',
      'export {}\n',
    )

    let discovered = discoverIntegrationSpecFiles(tempRoot, path.join(tempRoot, '.ai', 'qa', 'tests'))
    expect(discovered.map((entry) => entry.path)).toEqual([
      'packages/core/src/modules/sales/__integration__/TC-SALES-010.spec.ts',
    ])

    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    discovered = discoverIntegrationSpecFiles(tempRoot, path.join(tempRoot, '.ai', 'qa', 'tests'))
    expect(discovered.map((entry) => entry.path)).toEqual([
      'packages/core/src/modules/sales/__integration__/TC-SALES-010.spec.ts',
      'packages/enterprise/src/modules/record_locks/__integration__/TC-LOCK-910.spec.ts',
      'packages/enterprise/src/modules/sales/__integration__/TC-SALES-910.spec.ts',
    ])
  })

  it('discovers tests from create-app template modules', async () => {
    await writeTestFile(
      tempRoot,
      'packages/create-app/template/src/modules/auth/__integration__/TC-AUTH-001.spec.ts',
      'export {}\n',
    )
    const discovered = discoverIntegrationSpecFiles(tempRoot, path.join(tempRoot, '.ai', 'qa', 'tests'))
    expect(discovered.map((entry) => entry.path)).toEqual([
      'packages/create-app/template/src/modules/auth/__integration__/TC-AUTH-001.spec.ts',
    ])
  })

  it('discovers standalone app integration tests from src/modules', async () => {
    await writeTestFile(tempRoot, 'src/modules/auth/.gitkeep')
    await writeTestFile(tempRoot, 'src/modules/sales/.gitkeep')
    await writeTestFile(
      tempRoot,
      'src/modules/sales/__integration__/TC-SALES-020.spec.ts',
      'export {}\n',
    )

    const discovered = discoverIntegrationSpecFiles(tempRoot, path.join(tempRoot, '.ai', 'qa', 'tests'))
    expect(discovered.map((entry) => entry.path)).toEqual([
      'src/modules/sales/__integration__/TC-SALES-020.spec.ts',
    ])
  })

  it('discovers standalone package integration tests from node_modules/@open-mercato', async () => {
    await writeTestFile(tempRoot, 'src/modules/customers/.gitkeep')
    await writeTestFile(tempRoot, 'node_modules/@open-mercato/core/src/modules/customers/.gitkeep')
    await writeTestFile(
      tempRoot,
      'node_modules/@open-mercato/core/src/modules/customers/__integration__/TC-CRM-020.spec.ts',
      'export {}\n',
    )

    const discovered = discoverIntegrationSpecFiles(tempRoot, path.join(tempRoot, '.ai', 'qa', 'tests'))
    expect(discovered.map((entry) => entry.path)).toEqual([
      'node_modules/@open-mercato/core/src/modules/customers/__integration__/TC-CRM-020.spec.ts',
    ])
  })

  it('writes the normal filtered test selection for preset verification', async () => {
    const selected = 'packages/core/src/modules/catalog/__integration__/TC-CAT-001.spec.ts'
    await writeTestFile(tempRoot, selected)
    await writeTestFile(tempRoot, 'packages/core/src/modules/catalog/__integration__/TC-CAT-002.spec.ts',
      "export const meta = { dependsOnModules: ['missing'] }")
    const report = path.join(tempRoot, 'selection.json')
    process.env.OM_INTEGRATION_DISCOVERY_SELECTION_REPORT = report

    discoverIntegrationSpecFiles(tempRoot, path.join(tempRoot, '.ai', 'qa', 'tests'))

    expect(JSON.parse(await readFile(report, 'utf8'))).toEqual({ projectRoot: tempRoot, paths: [selected] })
  })

  it('uses OM_TEST_APP_ROOT and its actual modules.ts for dependency filtering', async () => {
    const standaloneRoot = path.join(tempRoot, 'standalone-app')
    await writeTestFile(
      tempRoot,
      'apps/mercato/src/modules/example/__integration__/meta.ts',
      "export const integrationMeta = { requiredModules: ['example'] }\n",
    )
    await writeTestFile(
      tempRoot,
      'apps/mercato/src/modules/example/__integration__/TC-EXAMPLE-016.spec.ts',
    )
    await writeTestFile(
      tempRoot,
      'apps/mercato/src/modules/example/__integration__/TC-EXAMPLE-018.meta.ts',
      "export const integrationMeta = { requiredModules: ['design_system'] }\n",
    )
    await writeTestFile(
      tempRoot,
      'apps/mercato/src/modules/example/__integration__/TC-EXAMPLE-018.spec.ts',
    )
    await writeTestFile(
      tempRoot,
      'standalone-app/src/modules.ts',
      `const moduleOverrideExamples = [{ id: 'design_system', from: '@open-mercato/core' }]\n\nexport const enabledModules = [{\n  id: 'example',\n  from: '@app',\n  overrides: { routes: { api: { 'GET /api/example/probe': null } } },\n}]\n`,
    )
    await writeTestFile(tempRoot, 'standalone-app/src/modules/design_system/.gitkeep')
    process.env.OM_TEST_APP_ROOT = standaloneRoot

    const discovered = discoverIntegrationSpecFiles(tempRoot, path.join(tempRoot, '.ai', 'qa', 'tests'))
    expect(discovered.map((entry) => entry.path)).toEqual([
      'apps/mercato/src/modules/example/__integration__/TC-EXAMPLE-016.spec.ts',
    ])
  })

  it('selects WMS fulfillment tests using legacy inference and the active connector gate', async () => {
    const testPath = 'packages/core/src/modules/wms_sales/__integration__/TC-WMS-FULFILLMENT.spec.ts'
    await writeTestFile(tempRoot, testPath, "export const integrationMeta = { dependsOnModules: ['catalog', 'wms', 'wms_sales', 'sales'] }\n")
    const core = 'standalone-app/node_modules/@open-mercato/core'
    await writeTestFile(tempRoot, `${core}/package.json`, '{"name":"@open-mercato/core"}')
    await writeTestFile(tempRoot, `${core}/dist/modules/wms_sales/index.js`)
    const config = 'standalone-app/src/modules.ts'
    const select = () => discoverIntegrationSpecFiles(tempRoot, path.join(tempRoot, '.ai', 'qa', 'tests')).map(({ path }) => path)
    process.env.OM_TEST_APP_ROOT = path.join(tempRoot, 'standalone-app')

    const legacyConfig = "export const enabledModules = [{ id: 'catalog' }, { id: 'wms' }, { id: 'sales' }]\n"
    await writeTestFile(tempRoot, config, legacyConfig)
    expect(select()).toContain(testPath)

    await writeTestFile(tempRoot, config, [
      "import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'",
      legacyConfig,
      'const enableFulfillment = parseBooleanWithDefault(process.env.OM_TEST_DISCOVERY_WMS_SALES, false)',
      "if (enableFulfillment) enabledModules.push({ id: 'wms_sales' })",
    ].join('\n'))
    process.env.OM_TEST_DISCOVERY_WMS_SALES = 'false'
    expect(select()).not.toContain(testPath)

    process.env.OM_TEST_DISCOVERY_WMS_SALES = 'true'
    expect(select()).toContain(testPath)

    await writeTestFile(tempRoot, config, "export const enabledModules = [{ id: 'catalog' }, { id: 'wms' }]\n")
    expect(select()).not.toContain(testPath)
  })

  it('skips standalone specs whose owning module the OM_TEST_APP_ROOT app does not ship', async () => {
    for (const moduleId of ['catalog', 'ecommerce', 'record_locks_probe', 'official_probe']) {
      await writeTestFile(tempRoot, `packages/core/src/modules/${moduleId}/index.ts`)
      await writeTestFile(tempRoot, `packages/core/src/modules/${moduleId}/__integration__/TC-${moduleId}.spec.ts`)
    }
    await writeTestFile(tempRoot, 'packages/core/src/modules/catalog/__integration__/nested/TC-catalog-nested.spec.ts')
    await writeTestFile(tempRoot, 'packages/core/src/modules/core/__integration__/TC-core-shell.spec.ts')
    await writeTestFile(tempRoot, 'packages/ui/__integration__/TC-ui.spec.ts')
    await writeTestFile(
      tempRoot,
      'standalone-app/src/modules.ts',
      [
        "export const enabledModules = [",
        "  { id: 'catalog', from: '@open-mercato/core' },",
        "  // { id: 'ecommerce', from: '@open-mercato/core' },",
        ']',
        "if (process.env.FLAG) enabledModules.push({ id: 'record_locks_probe', from: '@open-mercato/core' })",
        '',
      ].join('\n'),
    )
    await writeTestFile(
      tempRoot,
      'standalone-app/src/official-modules.generated.ts',
      "export const officialModuleEntries = [{ id: 'official_probe', from: '@open-mercato/official' }]\n",
    )

    let discovered = discoverIntegrationSpecFiles(tempRoot, path.join(tempRoot, '.ai', 'qa', 'tests'))
    expect(discovered.map((entry) => entry.path)).toContain(
      'packages/core/src/modules/ecommerce/__integration__/TC-ecommerce.spec.ts',
    )

    process.env.OM_TEST_APP_ROOT = path.join(tempRoot, 'standalone-app')
    discovered = discoverIntegrationSpecFiles(tempRoot, path.join(tempRoot, '.ai', 'qa', 'tests'))
    expect(discovered.map((entry) => entry.path)).toEqual([
      'packages/core/src/modules/catalog/__integration__/nested/TC-catalog-nested.spec.ts',
      'packages/core/src/modules/catalog/__integration__/TC-catalog.spec.ts',
      'packages/core/src/modules/core/__integration__/TC-core-shell.spec.ts',
      'packages/core/src/modules/official_probe/__integration__/TC-official_probe.spec.ts',
      'packages/core/src/modules/record_locks_probe/__integration__/TC-record_locks_probe.spec.ts',
      'packages/ui/__integration__/TC-ui.spec.ts',
    ])
  })

  it('excludes inactive conditional enabledModules pushes from standalone dependency filtering', async () => {
    await writeTestFile(tempRoot, 'packages/core/src/modules/sales/index.ts')
    await writeTestFile(
      tempRoot,
      'packages/core/src/modules/sales/__integration__/TC-SALES-030.meta.ts',
      "export const integrationMeta = { dependsOnModules: ['gated_probe'] }\n",
    )
    await writeTestFile(tempRoot, 'packages/core/src/modules/sales/__integration__/TC-SALES-030.spec.ts')
    await writeTestFile(
      tempRoot,
      'standalone-app/src/modules.ts',
      "export const enabledModules = [{ id: 'sales', from: '@open-mercato/core' }]\nif (false) enabledModules.push({ id: 'gated_probe', from: '@app' })\n",
    )
    process.env.OM_TEST_APP_ROOT = path.join(tempRoot, 'standalone-app')

    const discovered = discoverIntegrationSpecFiles(tempRoot, path.join(tempRoot, '.ai', 'qa', 'tests'))
    expect(discovered.map((entry) => entry.path)).toEqual([])
  })

  it('fails loudly when OM_TEST_APP_ROOT has no modules.ts instead of skipping every spec', async () => {
    await writeTestFile(tempRoot, 'packages/core/src/modules/sales/index.ts')
    await writeTestFile(tempRoot, 'packages/core/src/modules/sales/__integration__/TC-SALES-040.spec.ts')
    process.env.OM_TEST_APP_ROOT = path.join(tempRoot, 'missing-standalone-app')

    expect(() => discoverIntegrationSpecFiles(tempRoot, path.join(tempRoot, '.ai', 'qa', 'tests'))).toThrow(/modules\.ts/)
  })

  it('reads only the top-level enabledModules declaration of a standalone app', async () => {
    await writeTestFile(tempRoot, 'packages/core/src/modules/sales/index.ts')
    await writeTestFile(
      tempRoot,
      'packages/core/src/modules/sales/__integration__/TC-SALES-041.meta.ts',
      "export const integrationMeta = { dependsOnModules: ['nested_probe'] }\n",
    )
    await writeTestFile(tempRoot, 'packages/core/src/modules/sales/__integration__/TC-SALES-041.spec.ts')
    await writeTestFile(
      tempRoot,
      'standalone-app/src/modules.ts',
      "export const enabledModules = [{ id: 'sales', from: '@open-mercato/core' }]\nfunction preview() {\n  const enabledModules = [{ id: 'nested_probe', from: '@app' }]\n  return enabledModules\n}\n",
    )
    process.env.OM_TEST_APP_ROOT = path.join(tempRoot, 'standalone-app')

    const discovered = discoverIntegrationSpecFiles(tempRoot, path.join(tempRoot, '.ai', 'qa', 'tests'))
    expect(discovered.map((entry) => entry.path)).toEqual([])
  })

  it('applies folder and per-test metadata environment requirements', async () => {
    await writeTestFile(tempRoot, 'packages/ai-assistant/src/modules/ai_assistant/.gitkeep')
    await writeTestFile(
      tempRoot,
      'packages/ai-assistant/src/modules/ai_assistant/__integration__/TC-AI-001.spec.ts',
      'export {}\n',
    )
    await writeTestFile(
      tempRoot,
      'packages/ai-assistant/src/modules/ai_assistant/__integration__/TC-AI-002.spec.ts',
      'export {}\n',
    )
    await writeTestFile(
      tempRoot,
      'packages/ai-assistant/src/modules/ai_assistant/__integration__/TC-AI-002.meta.ts',
      "export const integrationMeta = { requiredAnyEnvVars: ['OM_TEST_DISCOVERY_AI_KEY', 'OM_TEST_DISCOVERY_FALLBACK_AI_KEY'] }\n",
    )
    await writeTestFile(
      tempRoot,
      'packages/ai-assistant/src/modules/ai_assistant/__integration__/live/meta.ts',
      "export const integrationMeta = { requiredEnvVars: ['OM_TEST_DISCOVERY_REQUIRED_KEY'] }\n",
    )
    await writeTestFile(
      tempRoot,
      'packages/ai-assistant/src/modules/ai_assistant/__integration__/live/TC-AI-003.spec.ts',
      'export {}\n',
    )

    let discovered = discoverIntegrationSpecFiles(tempRoot, path.join(tempRoot, '.ai', 'qa', 'tests'))
    expect(discovered.map((entry) => entry.path)).toEqual([
      'packages/ai-assistant/src/modules/ai_assistant/__integration__/TC-AI-001.spec.ts',
    ])

    process.env.OM_TEST_DISCOVERY_FALLBACK_AI_KEY = 'test-key'
    discovered = discoverIntegrationSpecFiles(tempRoot, path.join(tempRoot, '.ai', 'qa', 'tests'))
    expect(discovered.map((entry) => entry.path)).toEqual([
      'packages/ai-assistant/src/modules/ai_assistant/__integration__/TC-AI-001.spec.ts',
      'packages/ai-assistant/src/modules/ai_assistant/__integration__/TC-AI-002.spec.ts',
    ])

    process.env.OM_TEST_DISCOVERY_REQUIRED_KEY = 'required-key'
    discovered = discoverIntegrationSpecFiles(tempRoot, path.join(tempRoot, '.ai', 'qa', 'tests'))
    expect(discovered.map((entry) => entry.path)).toEqual([
      'packages/ai-assistant/src/modules/ai_assistant/__integration__/live/TC-AI-003.spec.ts',
      'packages/ai-assistant/src/modules/ai_assistant/__integration__/TC-AI-001.spec.ts',
      'packages/ai-assistant/src/modules/ai_assistant/__integration__/TC-AI-002.spec.ts',
    ])
  })

  it('keeps installed package specs by default and drops them when app-only discovery is enabled', async () => {
    await writeTestFile(tempRoot, 'src/modules/orders/__integration__/TC-APP-001.spec.ts')
    await writeTestFile(tempRoot, 'node_modules/@open-mercato/webhooks/src/modules/webhooks/__integration__/TC-WH-001.spec.ts')

    const legacyRoot = path.join(tempRoot, '.ai', 'qa', 'tests')
    expect(discoverIntegrationSpecFiles(tempRoot, legacyRoot).map((entry) => entry.path)).toEqual([
      'node_modules/@open-mercato/webhooks/src/modules/webhooks/__integration__/TC-WH-001.spec.ts',
      'src/modules/orders/__integration__/TC-APP-001.spec.ts',
    ])

    process.env.OM_INTEGRATION_APP_ONLY = '1'
    expect(discoverIntegrationSpecFiles(tempRoot, legacyRoot).map((entry) => entry.path)).toEqual([
      'src/modules/orders/__integration__/TC-APP-001.spec.ts',
    ])
  })

  it('keeps a spec whose metadata the caller environment cannot satisfy when metadata filters are skipped', async () => {
    await writeTestFile(tempRoot, 'src/modules/orders/__integration__/TC-APP-001.spec.ts')
    await writeTestFile(
      tempRoot,
      'src/modules/orders/__integration__/meta.ts',
      "export const integrationMeta = { dependsOnModules: ['missing_module'], requiredEnvVars: ['OM_TEST_DISCOVERY_REQUIRED_KEY'] }\n",
    )
    await writeTestFile(tempRoot, 'node_modules/@open-mercato/webhooks/src/modules/webhooks/__integration__/TC-WH-001.spec.ts')
    const legacyRoot = path.join(tempRoot, '.ai', 'qa', 'tests')
    process.env.OM_INTEGRATION_APP_ONLY = '1'

    expect(discoverIntegrationSpecFiles(tempRoot, legacyRoot)).toEqual([])

    process.env.OM_INTEGRATION_SKIP_METADATA_FILTERS = '1'
    expect(discoverIntegrationSpecFiles(tempRoot, legacyRoot).map((entry) => entry.path)).toEqual([
      'src/modules/orders/__integration__/TC-APP-001.spec.ts',
    ])
  })

  it('ignores .mercato runtime directories during spec discovery', async () => {
    await writeTestFile(tempRoot, 'apps/mercato/src/modules/example/__integration__/TC-EX-001.spec.ts')
    await writeTestFile(tempRoot, 'apps/mercato/.mercato/queue/cart-mark-abandoned/__integration__/TC-STALE.spec.ts')
    await writeTestFile(tempRoot, 'apps/mercato/.mercato/generated/__integration__/TC-GEN.spec.ts')

    const discovered = discoverIntegrationSpecFiles(tempRoot, path.join(tempRoot, '.ai', 'qa', 'tests'))
    expect(discovered.map((entry) => entry.path)).toEqual([
      'apps/mercato/src/modules/example/__integration__/TC-EX-001.spec.ts',
    ])
  })

  it('classifies spec paths under node_modules as not app-owned', () => {
    expect(isAppOwnedIntegrationSpecPath('src/modules/orders/__integration__/TC-APP-001.spec.ts')).toBe(true)
    expect(isAppOwnedIntegrationSpecPath('.ai/qa/tests/TC-APP-002.spec.ts')).toBe(true)
    expect(isAppOwnedIntegrationSpecPath('node_modules/@open-mercato/search/src/modules/search/__integration__/TC-S-001.spec.ts')).toBe(false)
    expect(isAppOwnedIntegrationSpecPath('packages/app/node_modules/x/__integration__/TC-X-001.spec.ts')).toBe(false)
  })
})
