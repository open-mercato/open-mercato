import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkPrivacyCoverage } from '@open-mercato/shared/modules/privacy-coverage'
import { resolveModuleFile } from '../../../cli/src/lib/generators/scanner.js'
import { requirePackageBuild } from './package-build-artifacts.js'
import {
  collectPrivateEnterpriseModuleIds,
  filterIncomingContributionsMarkdown,
  filterModuleFactsForPublicScaffold,
  removeSectionFromModuleIndexMarkdown,
  readEnabledModuleIds,
  selectModuleFactSheets,
  shouldIncludeEnterpriseModuleFacts,
} from '../setup/tools/shared.js'

const pkgRoot = fileURLToPath(new URL('../../', import.meta.url))
const distBin = path.join(pkgRoot, 'dist', 'index.js')
const distGuidesDir = path.join(pkgRoot, 'dist', 'agentic', 'guides')
const templateRoot = path.join(pkgRoot, 'template')

requirePackageBuild(pkgRoot)

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

function listFilesRecursive(dir: string, root: string = dir): string[] {
  if (!fs.existsSync(dir)) return []
  const files: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...listFilesRecursive(absolute, root))
    } else if (entry.isFile()) {
      files.push(path.relative(root, absolute).replace(/\\/g, '/'))
    }
  }
  return files.sort((left, right) => left.localeCompare(right))
}

function runCreateApp(
  targetDir: string,
  extraArgs: string[] = ['--preset', 'classic', '--agents', 'codex', '--no-init-git'],
  envOverrides: Record<string, string | undefined> = {},
): void {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OM_SKIP_EXTERNAL_SKILLS: '1',
  }
  delete env.OM_ENABLE_ENTERPRISE_MODULES
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }

  try {
    execFileSync(process.execPath, [distBin, targetDir, ...extraArgs], {
      cwd: pkgRoot,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    const failed = error as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string }
    const stdout = failed.stdout?.toString().trim()
    const stderr = failed.stderr?.toString().trim()
    throw new Error([
      `create-mercato-app failed for ${targetDir}`,
      stdout ? `stdout:\n${stdout}` : null,
      stderr ? `stderr:\n${stderr}` : null,
      !stdout && !stderr ? failed.message : null,
    ].filter(Boolean).join('\n'))
  }
}

async function loadTsPrivacyDeclaration(filePath: string): Promise<unknown> {
  const mod = await import(`${pathToFileURL(filePath).href}?t=${Date.now()}-${Math.random()}`)
  return mod?.default ?? mod?.privacy ?? mod
}

test('generated public scaffold ships only privacy-coverage.test.ts and fails on an undeclared app-owned table', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'om-privacy-scaffold-public-'))
  try {
    const target = path.join(parent, 'public-privacy-app')
    runCreateApp(target)

    const copiedCoverageTest = path.join(target, 'src', '__tests__', 'privacy-coverage.test.ts')
    assert.equal(fs.existsSync(copiedCoverageTest), true, 'fresh scaffold must ship src/__tests__/privacy-coverage.test.ts')
    assert.equal(
      fs.readFileSync(copiedCoverageTest, 'utf8'),
      fs.readFileSync(path.join(templateRoot, 'src', '__tests__', 'privacy-coverage.test.ts'), 'utf8'),
      'scaffolded privacy-coverage.test.ts must match the template copy byte-for-byte',
    )

    const copiedTestsInSrc = listFilesRecursive(path.join(target, 'src')).filter((relativePath) =>
      relativePath.includes('__tests__/')
      || relativePath.includes('__integration__/')
      || /\.(test|spec)\.[cm]?[jt]sx?$/.test(relativePath),
    )
    assert.deepEqual(
      copiedTestsInSrc,
      ['__tests__/privacy-coverage.test.ts'],
      'only the allowlisted privacy coverage test may be copied from skipped test directories',
    )

    // Verify clean scaffolded app passes privacy table coverage with zero baseline exceptions.
    const appModulesRoot = path.join(target, 'src', 'modules')
    const cleanReport = await checkPrivacyCoverage({
      moduleRoots: [appModulesRoot],
      maxBaseline: 0,
      loadDeclaration: loadTsPrivacyDeclaration,
    })
    assert.equal(cleanReport.ok, true, `clean scaffold should pass privacy coverage: ${JSON.stringify(cleanReport.violations)}`)
    assert.equal(cleanReport.baselinedTables, 0)
    assert.ok(cleanReport.claimedTables >= 2, 'template example module should claim its personal-data tables')
    assert.ok(cleanReport.exemptTables >= 5, 'template example modules should declare reasoned exemptions')

    const modulesConfig = path.join(target, 'src', 'modules.ts')
    fs.writeFileSync(
      modulesConfig,
      fs.readFileSync(modulesConfig, 'utf8').replace(
        'export const enabledModules: ModuleEntry[] = [',
        "export const enabledModules: ModuleEntry[] = [\n  { id: 'example', from: '@app' },",
      ),
    )
    assert.ok(readEnabledModuleIds(modulesConfig).includes('example'), 'activate the scaffolded reference module')
    const exampleRoot = path.join(appModulesRoot, 'example')
    const installedRoot = path.join(target, 'node_modules', '@example', 'reservations')
    const installedSource = path.join(installedRoot, 'src', 'modules', 'reservations')
    const installedModule = path.join(installedRoot, 'dist', 'modules', 'reservations')
    fs.mkdirSync(installedSource, { recursive: true })
    fs.mkdirSync(installedModule, { recursive: true })
    fs.writeFileSync(path.join(installedSource, 'privacy.ts'), 'export default { dataClasses: [] }')
    const imports = { appBase: '@/modules/example', pkgBase: '@example/reservations/modules/reservations' }

    assert.deepEqual(
      resolveModuleFile({ appBase: exampleRoot, pkgBase: installedModule }, imports, 'privacy.ts'),
      { absolutePath: path.join(exampleRoot, 'privacy.ts'), fromApp: true, importPath: '@/modules/example/privacy' },
    )
    const installedRoots = { appBase: path.join(appModulesRoot, 'reservations'), pkgBase: installedModule }
    assert.equal(resolveModuleFile(installedRoots, imports, 'privacy.ts'), null, 'a source mirror needs a runtime declaration')
    const installedPrivacy = path.join(installedModule, 'privacy.js')
    fs.writeFileSync(installedPrivacy, 'export default { dataClasses: [] }')
    assert.deepEqual(resolveModuleFile(installedRoots, imports, 'privacy.ts'), {
      absolutePath: installedPrivacy,
      fromApp: false,
      importPath: '@example/reservations/modules/reservations/privacy',
    })

    // Add a new app-owned module with a snapshot table and no privacy.ts -> must fail coverage.
    const bookingsModuleDir = path.join(appModulesRoot, 'bookings')
    fs.mkdirSync(path.join(bookingsModuleDir, 'migrations'), { recursive: true })
    fs.writeFileSync(
      path.join(bookingsModuleDir, 'migrations', '.snapshot-open-mercato.json'),
      JSON.stringify({ tables: [{ name: 'bookings' }, { name: 'booking_resources' }] }, null, 2),
    )

    const failingReport = await checkPrivacyCoverage({
      moduleRoots: [appModulesRoot],
      maxBaseline: 0,
      loadDeclaration: loadTsPrivacyDeclaration,
    })
    assert.equal(failingReport.ok, false, 'undeclared app-owned tables must fail privacy coverage')
    assert.ok(
      failingReport.violations.some((v) => v.code === 'unclaimed_table' && v.moduleId === 'bookings' && v.table === 'bookings'),
      `expected unclaimed_table violation for bookings:bookings, got ${JSON.stringify(failingReport.violations)}`,
    )
    assert.ok(
      failingReport.violations.some((v) => v.code === 'unclaimed_table' && v.moduleId === 'bookings' && v.table === 'booking_resources'),
      `expected unclaimed_table violation for bookings:booking_resources, got ${JSON.stringify(failingReport.violations)}`,
    )

    // Registering privacy.ts for the new module clears all violations.
    fs.writeFileSync(
      path.join(bookingsModuleDir, 'privacy.ts'),
      `export default {
  dataClasses: [
    {
      id: 'bookings.bookings',
      subjectKinds: ['customers:person'],
      identifierKinds: ['person_id', 'email'],
      tables: ['bookings'],
      handler: 'bookingsPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
  exemptTables: {
    booking_resources: { reason: 'Room and equipment catalog; no personal data.' },
  },
}
`,
    )

    const fixedReport = await checkPrivacyCoverage({
      moduleRoots: [appModulesRoot],
      maxBaseline: 0,
      loadDeclaration: loadTsPrivacyDeclaration,
    })
    assert.equal(fixedReport.ok, true, `declaring privacy.ts should pass coverage: ${JSON.stringify(fixedReport.violations)}`)
  } finally {
    fs.rmSync(parent, { recursive: true, force: true })
  }
})

test('scaffolded privacy coverage requires privacy and data-exit declarations under the generated Jest config', () => {
  const repoRoot = path.resolve(pkgRoot, '..', '..')
  const repoNodeModules = path.join(repoRoot, 'node_modules')
  const jestBin = path.join(repoNodeModules, 'jest', 'bin', 'jest.js')
  const require = createRequire(import.meta.url)
  const standaloneTypeScript = path.dirname(require.resolve('typescript-standalone/package.json'))
  assert.equal(fs.existsSync(jestBin), true, `expected jest binary at ${jestBin}`)

  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'om-privacy-jest-run-'))
  try {
    const target = path.join(parent, 'jest-privacy-app')
    runCreateApp(target, ['--preset', 'empty', '--agents', 'none', '--no-init-git'])
    // Standalone apps pin TypeScript 6 (bundled in create-app devDependencies as
    // `typescript-standalone`) while the monorepo installs TypeScript 7. Symlink
    // monorepo node_modules and redirect `typescript` resolution inside this test
    // subprocess so ts-jest loads TypeScript 6 exactly as in a standalone install.
    fs.symlinkSync(
      repoNodeModules,
      path.join(target, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    const preloadPath = path.join(parent, 'ts6-preload.cjs')
    fs.writeFileSync(
      preloadPath,
      `const Module = require('node:module')
const standaloneTs = ${JSON.stringify(standaloneTypeScript)}
const origResolve = Module._resolveFilename
Module._resolveFilename = function (request, parent, isMain, options) {
  if (request === 'typescript') return origResolve.call(this, standaloneTs, parent, isMain, options)
  if (request.startsWith('typescript/')) {
    return origResolve.call(this, standaloneTs + request.slice('typescript'.length), parent, isMain, options)
  }
  return origResolve.call(this, request, parent, isMain, options)
}
`,
    )

    const runScaffoldJest = () => spawnSync(
      process.execPath,
      ['-r', preloadPath, jestBin, '--config', 'jest.config.cjs', '--runInBand', '--no-cache', '--runTestsByPath', 'src/__tests__/privacy-coverage.test.ts'],
      { cwd: target, encoding: 'utf8', timeout: 60_000 },
    )

    const cleanRun = runScaffoldJest()
    assert.equal(cleanRun.status, 0, `clean scaffold jest run must pass:\n${cleanRun.stdout}\n${cleanRun.stderr}`)

    // Add an app-owned module with an undeclared table -> scaffolded Jest test must fail and name it.
    const bookingsDir = path.join(target, 'src', 'modules', 'bookings')
    fs.mkdirSync(path.join(bookingsDir, 'migrations'), { recursive: true })
    fs.writeFileSync(
      path.join(bookingsDir, 'migrations', '.snapshot-open-mercato.json'),
      JSON.stringify({ tables: [{ name: 'bookings' }] }, null, 2),
    )

    const failingRun = runScaffoldJest()
    assert.notEqual(failingRun.status, 0, 'scaffolded Jest test must fail when a new app-owned table is undeclared')
    assert.match(
      `${failingRun.stdout}\n${failingRun.stderr}`,
      /\[unclaimed_table\][^\n]*bookings:bookings/,
      `expected unclaimed_table error naming bookings:bookings, got:\n${failingRun.stdout}\n${failingRun.stderr}`,
    )

    fs.writeFileSync(
      path.join(bookingsDir, 'privacy.ts'),
      `export default {
  dataClasses: [],
  exemptTables: {
    bookings: { reason: 'Fixture table exemption for scaffold coverage acceptance test.' },
  },
}
`,
    )

    const privacyOnlyRun = runScaffoldJest()
    const privacyOnlyOutput = `${privacyOnlyRun.stdout}\n${privacyOnlyRun.stderr}`
    assert.equal(privacyOnlyRun.status, 1, `privacy-only scaffold must fail coverage:\n${privacyOnlyOutput}`)
    assert.match(privacyOnlyOutput, /bookings\/data-exit\.ts/)
    assert.doesNotMatch(privacyOnlyOutput, /\[unclaimed_table\]/)

    fs.writeFileSync(
      path.join(bookingsDir, 'data-exit.ts'),
      `import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

export const dataExit: DataExitModuleDeclaration = {}
`,
    )

    const passingRun = runScaffoldJest()
    assert.equal(passingRun.status, 0, `scaffolded Jest test must pass with both declarations:\n${passingRun.stdout}\n${passingRun.stderr}`)
  } finally {
    fs.rmSync(parent, { recursive: true, force: true })
  }
})

test('public scaffold excludes private Enterprise module facts while preserving v1/v2 JSON contracts and manifest hashes', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'om-privacy-scaffold-facts-'))
  try {
    const target = path.join(parent, 'public-facts-app')
    runCreateApp(target)

    const enterpriseIds = collectPrivateEnterpriseModuleIds(distGuidesDir)
    assert.ok(enterpriseIds.size > 0, 'monorepo dist guides should discover Enterprise modules for Enterprise scaffolds')
    assert.ok(enterpriseIds.has('data_exit'), 'data_exit must be recognized as an Enterprise module')
    assert.ok(enterpriseIds.has('privacy'), 'privacy must be recognized as an Enterprise module')
    assert.ok(enterpriseIds.has('security'), 'security must be recognized as an Enterprise module')

    for (const fileName of ['module-facts.json', 'module-facts.v2.json'] as const) {
      const factsPath = path.join(target, '.ai', 'guides', fileName)
      assert.equal(fs.existsSync(factsPath), true, `${fileName} must exist in a public scaffold`)
      const raw = fs.readFileSync(factsPath, 'utf8')
      const parsed = JSON.parse(raw) as Record<string, { sourcePackage?: string; privacy?: unknown }>

      assert.ok(parsed.customers, `${fileName} must preserve public customers module facts`)
      assert.ok(parsed.customers.privacy, `${fileName} must preserve public customers privacy facts`)
      assert.equal(
        raw.includes('@open-mercato/enterprise'),
        false,
        `${fileName} in a public scaffold must not reference @open-mercato/enterprise`,
      )
      for (const enterpriseId of enterpriseIds) {
        assert.equal(
          Object.hasOwn(parsed, enterpriseId),
          false,
          `${fileName} in a public scaffold must exclude private Enterprise module "${enterpriseId}"`,
        )
      }
    }

    // Per-module markdown directories in a public scaffold must exclude Enterprise modules
    // and strip Enterprise incoming contributions from public module fact sheets.
    const scaffoldModulesDir = path.join(target, '.ai', 'guides', 'modules')
    const shippedModuleDirs = fs.readdirSync(scaffoldModulesDir)
    for (const enterpriseId of enterpriseIds) {
      assert.equal(
        shippedModuleDirs.includes(enterpriseId),
        false,
        `.ai/guides/modules/${enterpriseId} must not ship in a public scaffold`,
      )
    }
    for (const relativeFile of listFilesRecursive(scaffoldModulesDir)) {
      const contents = fs.readFileSync(path.join(scaffoldModulesDir, relativeFile), 'utf8')
      assert.equal(
        contents.includes('@open-mercato/enterprise'),
        false,
        `.ai/guides/modules/${relativeFile} must not leak @open-mercato/enterprise internals into a public scaffold`,
      )
    }

    // audit_logs only had Enterprise incoming contributions, so the empty section must be omitted cleanly.
    assert.equal(
      fs.existsSync(path.join(scaffoldModulesDir, 'audit_logs', 'incoming-installed-contributions.md')),
      false,
      'audit_logs/incoming-installed-contributions.md should be omitted when only Enterprise rows existed',
    )
    const auditIndex = fs.readFileSync(path.join(scaffoldModulesDir, 'audit_logs', 'index.md'), 'utf8')
    assert.equal(auditIndex.includes('incoming-installed-contributions.md'), false)

    // auth still has public OSS incoming contributions and must retain them without Enterprise rows.
    const authIncoming = fs.readFileSync(
      path.join(scaffoldModulesDir, 'auth', 'incoming-installed-contributions.md'),
      'utf8',
    )
    assert.match(authIncoming, /\| api_keys \|/)
    assert.equal(authIncoming.includes('| security |'), false)
    assert.equal(authIncoming.includes('| sso |'), false)

    // Public reference module projection must include privacy.md and stay free of Enterprise references.
    const examplePrivacyMd = path.join(target, '.ai', 'guides', 'reference-modules', 'example', 'privacy.md')
    assert.equal(fs.existsSync(examplePrivacyMd), true, 'reference example/privacy.md must reach a fresh scaffold')
    assert.match(fs.readFileSync(examplePrivacyMd, 'utf8'), /example\.customer_priorities/)

    // Every entry in .ai/harness/manifest.json must exist on disk and match its recorded SHA-256.
    const manifest = JSON.parse(
      fs.readFileSync(path.join(target, '.ai', 'harness', 'manifest.json'), 'utf8'),
    ) as { files: Array<{ path: string; sha256: string }> }
    const manifestByPath = new Map(manifest.files.map((entry) => [entry.path, entry.sha256]))
    assert.equal(manifestByPath.has('.ai/guides/modules/audit_logs/incoming-installed-contributions.md'), false)
    for (const requiredPath of [
      'AGENTS.md',
      '.ai/guides/privacy.md',
      '.ai/guides/module-facts.json',
      '.ai/guides/module-facts.v2.json',
      '.ai/guides/modules/customers/privacy.md',
      '.ai/guides/modules/audit_logs/index.md',
      '.ai/guides/reference-modules/example/privacy.md',
      '.ai/skills/om-module-scaffold/references/data-and-migrations.md',
      '.ai/skills/om-module-scaffold/references/discovery-surface-catalog.md',
      '.ai/skills/om-data-model-design/references/sensitive-data.md',
    ]) {
      assert.equal(manifestByPath.has(requiredPath), true, `manifest must own ${requiredPath}`)
      assert.equal(
        manifestByPath.get(requiredPath),
        sha256File(path.join(target, requiredPath)),
        `manifest sha256 for ${requiredPath} must match the written file`,
      )
    }

    // Degraded fallback (missing src/modules.ts) must still exclude private Enterprise module sheets.
    const degradedDir = path.join(parent, 'degraded-public-app')
    fs.mkdirSync(degradedDir, { recursive: true })
    const degradedSelected = selectModuleFactSheets(degradedDir, path.join(distGuidesDir, 'modules'), {})
    for (const enterpriseId of enterpriseIds) {
      assert.equal(degradedSelected.includes(enterpriseId), false, `degraded fallback must exclude ${enterpriseId}`)
    }
  } finally {
    fs.rmSync(parent, { recursive: true, force: true })
  }
})

test('Enterprise scaffold preserves Enterprise module facts, v1/v2 contract parity, and template Enterprise wiring', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'om-privacy-scaffold-enterprise-'))
  try {
    const target = path.join(parent, 'enterprise-app')
    runCreateApp(target, ['--preset', 'classic', '--agents', 'codex', '--no-init-git'], {
      OM_ENABLE_ENTERPRISE_MODULES: 'true',
    })

    const v1 = JSON.parse(fs.readFileSync(path.join(target, '.ai', 'guides', 'module-facts.json'), 'utf8'))
    const v2 = JSON.parse(fs.readFileSync(path.join(target, '.ai', 'guides', 'module-facts.v2.json'), 'utf8'))
    assert.ok(v1.data_exit, 'Enterprise scaffold v1 facts must preserve data_exit')
    assert.ok(v2.data_exit, 'Enterprise scaffold v2 facts must preserve data_exit')
    assert.ok(v1.privacy, 'Enterprise scaffold v1 facts must preserve privacy')
    assert.ok(v2.privacy, 'Enterprise scaffold v2 facts must preserve privacy')

    const legacySecurityOverride = v1.security.extensionSurfaces.contributions.find(
      (contribution: { id: string }) => contribution.id.includes('section:auth.login.form'),
    )
    const v2SecurityOverride = v2.security.extensionSurfaces.contributions.find(
      (contribution: { id: string }) => contribution.id.includes('section:auth.login.form'),
    )
    assert.equal(legacySecurityOverride.details.mode, 'replace')
    assert.equal(v2SecurityOverride.details.mode, 'wrapper')

    const pkg = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    assert.ok(pkg.dependencies?.['@open-mercato/enterprise'], 'Enterprise template dependency must be preserved')
    assert.match(fs.readFileSync(path.join(target, 'src', 'modules.ts'), 'utf8'), /OM_ENABLE_ENTERPRISE_MODULES_DATA_EXIT/)

    // Static Enterprise registration in src/modules.ts also enables Enterprise facts without env flags.
    const staticEnterpriseDir = path.join(parent, 'static-enterprise-app')
    fs.mkdirSync(path.join(staticEnterpriseDir, 'src'), { recursive: true })
    fs.writeFileSync(
      path.join(staticEnterpriseDir, 'src', 'modules.ts'),
      `export const enabledModules = [{ id: 'data_exit', from: '@open-mercato/enterprise' }]\n`,
    )
    assert.equal(shouldIncludeEnterpriseModuleFacts(staticEnterpriseDir, {}), true)
  } finally {
    fs.rmSync(parent, { recursive: true, force: true })
  }
})

test('empty preset scaffold receives privacy-coverage.test.ts and excludes private Enterprise facts', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'om-privacy-scaffold-empty-'))
  try {
    const target = path.join(parent, 'empty-privacy-app')
    runCreateApp(target, ['--preset', 'empty', '--agents', 'codex', '--no-init-git'])

    assert.equal(fs.existsSync(path.join(target, 'src', '__tests__', 'privacy-coverage.test.ts')), true)
    const v2Raw = fs.readFileSync(path.join(target, '.ai', 'guides', 'module-facts.v2.json'), 'utf8')
    assert.equal(v2Raw.includes('@open-mercato/enterprise'), false)
  } finally {
    fs.rmSync(parent, { recursive: true, force: true })
  }
})

test('standalone privacy guidance and create-app managed harness assets stay complete and in parity with dist/agentic', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'om-privacy-guidance-parity-'))
  try {
    const target = path.join(parent, 'guidance-app')
    runCreateApp(target)

    const agentsMd = fs.readFileSync(path.join(target, 'AGENTS.md'), 'utf8')
    assert.match(agentsMd, /privacy\.ts.*data-exit\.ts.*tableless/)
    assert.match(agentsMd, /yarn test/)

    const cases = JSON.parse(fs.readFileSync(path.join(target, '.ai', 'harness', 'cases.json'), 'utf8')) as Array<{
      id: string
      context: { required: string[] }
      requiredDecisions: string[]
    }>
    for (const [id, decision] of [
      ['OMH-004', 'tableless-privacy-and-data-exit'],
      ['OMH-095', 'update-privacy-and-data-exit'],
    ]) {
      const evaluation = cases.find((entry) => entry.id === id)
      assert.ok(evaluation, `missing evaluation ${id}`)
      assert.ok(evaluation.context.required.includes('.ai/guides/privacy.md'), `${id} must read the privacy guide`)
      assert.ok(evaluation.requiredDecisions.includes(decision), `${id} must require ${decision}`)
    }

    const evaluatorPath = path.join(target, 'scripts', 'evaluate-agent-harness.mjs')
    const { evaluateGovernanceEvidence } = await import(pathToFileURL(evaluatorPath).href) as {
      evaluateGovernanceEvidence: (evaluation: { id: string }, response: unknown) => string[]
    }
    for (const id of ['OMH-004', 'OMH-095']) {
      const result = spawnSync(process.execPath, ['scripts/evaluate-agent-harness.mjs', '--case', id], {
        cwd: fs.realpathSync(target), encoding: 'utf8', timeout: 20_000,
      })
      assert.equal(result.status, 0, `${id}: ${result.stdout}\n${result.stderr}`)
      assert.match(result.stdout, /1\/1/)
      const evaluation = cases.find((entry) => entry.id === id)!
      const response = { decisions: evaluation.requiredDecisions }
      assert.equal(evaluateGovernanceEvidence(evaluation, response).length, 2, 'labels alone prove neither declaration')

      const creating = id === 'OMH-004'
      const operation = creating ? 'create' : 'update'
      const root = creating ? 'src/modules/library' : 'src/modules/customers'
      const privacy = {
        path: `${root}/privacy.ts`,
        operation,
        declaration: JSON.stringify({ dataClasses: creating ? [] : [
          {
            id: 'customers.consent_events',
            tables: ['customer_consent_events'],
            subjectKinds: ['customers:person'],
            identifierKinds: ['person_id'],
            handler: 'consentPrivacyHandler',
            eraseMode: 'anonymize',
            capabilities: ['export', 'erase'],
            retentionPolicy: { mode: 'controller_managed', reason: 'Operators apply the consent evidence lifecycle.' },
          },
          {
            id: 'customers.consent_projection',
            tables: [],
            derivedStores: ['current_consent_projection'],
            subjectKinds: ['customers:person'],
            eraseMode: 'delete',
            erasePhase: 'post_erase',
            handler: 'consentProjectionCleanup',
            capabilities: ['post_erase'],
            retentionPolicy: { mode: 'derived_cleanup', reason: 'Remove the affected current-consent projection on erasure.' },
          },
        ] }),
      }
      const dataExit = {
        path: `${root}/data-exit.ts`,
        operation,
        declaration: JSON.stringify(creating ? {} : {
          gdprReturn: { entities: { 'customers:consent_event': { allowFields: ['channel', 'purpose', 'accepted', 'occurred_at'] } } },
        }),
      }
      const score = (governanceEvidence: { privacy?: typeof privacy; dataExit?: typeof dataExit }) =>
        evaluateGovernanceEvidence(evaluation, { ...response, governanceEvidence })
      assert.deepEqual(score({ privacy, dataExit }), [])
      assert.match(score({ privacy }).join(' '), /data-exit\.ts/)
      assert.match(score({ dataExit }).join(' '), /privacy\.ts/)
      const wrongOperation = creating ? 'update' : 'create'
      assert.match(score({ privacy: { ...privacy, operation: wrongOperation }, dataExit }).join(' '), /privacy\.ts/)
      assert.match(score({ privacy, dataExit: { ...dataExit, operation: wrongOperation } }).join(' '), /data-exit\.ts/)
      assert.match(score({ privacy: { ...privacy, declaration: '{}' }, dataExit }).join(' '), /privacy\.ts/)
      assert.match(score({ privacy, dataExit: { ...dataExit, declaration: '{"allowFields":["email"]}' } }).join(' '), /data-exit\.ts/)
      if (!creating) {
        const scorePrivacy = (declaration: unknown) =>
          score({ privacy: { ...privacy, declaration: JSON.stringify(declaration) }, dataExit }).join(' ')
        const scoreDataExit = (declaration: unknown) =>
          score({ privacy, dataExit: { ...dataExit, declaration: JSON.stringify(declaration) } }).join(' ')
        const configurable = JSON.parse(privacy.declaration)
        const consent = configurable.dataClasses[0]
        consent.retentionPolicy = { mode: 'configurable' }
        consent.capabilities.push('retention')
        consent.retentionSetting = 'customers.consent_retention_days'
        assert.equal(scorePrivacy(configurable), '')
        consent.retentionSetting = true
        assert.match(scorePrivacy(configurable), /valid consent data class/)
        consent.retentionSetting = ' '
        assert.match(scorePrivacy(configurable), /valid consent data class/)

        const duplicate = JSON.parse(privacy.declaration)
        duplicate.dataClasses[1].id = duplicate.dataClasses[0].id
        assert.match(scorePrivacy(duplicate), /distinct IDs/)
        const declaration = JSON.parse(privacy.declaration)
        declaration.dataClasses.pop()
        assert.match(score({ privacy: { ...privacy, declaration: JSON.stringify(declaration) }, dataExit }).join(' '), /derived consent projection/)
        const returnDeclaration = JSON.parse(dataExit.declaration)
        assert.match(scoreDataExit({ ...returnDeclaration, includeTenantSharedRowsInOrgScope: true }), /default tenant scope/)
        assert.match(scoreDataExit({ ...returnDeclaration, scope: 'global' }), /default tenant scope/)
        assert.match(scoreDataExit({ gdprReturn: { ...returnDeclaration.gdprReturn, scope: 'global' } }), /default tenant scope/)
        assert.match(scoreDataExit({
          gdprReturn: { entities: {
            ...returnDeclaration.gdprReturn.entities,
            'sales:order': { allowFields: ['email'] },
          } },
        }), /only the consent-event policy/)
        returnDeclaration.gdprReturn.entities['customers:consent_event'].scope = 'global'
        assert.match(scoreDataExit(returnDeclaration), /GDPR return allowlist/)
        delete returnDeclaration.gdprReturn.entities['customers:consent_event'].scope
        returnDeclaration.gdprReturn.entities['customers:consent_event'].allowFields.push('email')
        assert.match(score({ privacy, dataExit: { ...dataExit, declaration: JSON.stringify(returnDeclaration) } }).join(' '), /GDPR return allowlist/)
      }
    }

    const privacyGuide = fs.readFileSync(path.join(target, '.ai', 'guides', 'privacy.md'), 'utf8')
    assert.match(privacyGuide, /privacy-bookings-example\.md/)
    const privacyExample = fs.readFileSync(path.join(target, '.ai', 'guides', 'privacy-bookings-example.md'), 'utf8')
    for (const marker of [
      'PrivacyModuleDeclaration',
      'DataExitModuleDeclaration',
      'retentionPolicy',
      'operationalRetention',
      'tenantPurge',
      'gdprReturn',
      'allowNestedPaths',
      'delete',
      'anonymize',
      'legal_retention',
      'exemptTables',
      'dependant',
      'root',
      'post_erase',
      'bookings.bookings',
      'bookingsPrivacyHandler',
      'findWithDecryption',
      'opts.dryRun',
      'pending',
      'src/__tests__/privacy-coverage.test.ts',
      'Enterprise Caller Boundary',
    ]) {
      assert.ok((privacyGuide + privacyExample).includes(marker), `.ai/guides/privacy.md must document "${marker}"`)
    }
    assert.equal(privacyGuide.includes('@open-mercato/enterprise'), false, 'privacy.md must stay free of private Enterprise package internals')

    const dataAndMigrations = fs.readFileSync(
      path.join(target, '.ai', 'skills', 'om-module-scaffold', 'references', 'data-and-migrations.md'),
      'utf8',
    )
    assert.match(dataAndMigrations, /privacy\.ts/)
    assert.match(dataAndMigrations, /exemptTables/)

    const surfaceCatalog = fs.readFileSync(
      path.join(target, '.ai', 'skills', 'om-module-scaffold', 'references', 'discovery-surface-catalog.md'),
      'utf8',
    )
    assert.match(surfaceCatalog, /\|\s*Privacy declarations\s*\|\s*`privacy\.ts`\s*\|/)

    const sensitiveData = fs.readFileSync(
      path.join(target, '.ai', 'skills', 'om-data-model-design', 'references', 'sensitive-data.md'),
      'utf8',
    )
    assert.match(sensitiveData, /privacy\.ts/)
    assert.match(sensitiveData, /bookings/)
    assert.match(sensitiveData, /anonymized_at/)

    const moduleTool = fs.readFileSync(path.join(target, '.ai', 'guides', 'module-tool.md'), 'utf8')
    assert.match(moduleTool, /privacy\.ts/)

    const moduleSystem = fs.readFileSync(path.join(target, '.ai', 'guides', 'module-system.md'), 'utf8')
    assert.match(moduleSystem, /\.ai\/guides\/privacy\.md/)

    // Managed harness source parity: create-app/agentic/** == create-app/dist/agentic/** == scaffolded app.
    const managedPairs: Array<[string, string]> = [
      ['guides/privacy.md', '.ai/guides/privacy.md'],
      ['guides/privacy-bookings-example.md', '.ai/guides/privacy-bookings-example.md'],
      ['shared/scripts/evaluate-agent-harness.mjs', 'scripts/evaluate-agent-harness.mjs'],
      ['shared/ai/harness/cases.json', '.ai/harness/cases.json'],
      ['guides/module-tool.md', '.ai/guides/module-tool.md'],
      ['guides/module-system.md', '.ai/guides/module-system.md'],
      ['shared/ai/skills/om-module-scaffold/references/data-and-migrations.md', '.ai/skills/om-module-scaffold/references/data-and-migrations.md'],
      ['shared/ai/skills/om-module-scaffold/references/discovery-surface-catalog.md', '.ai/skills/om-module-scaffold/references/discovery-surface-catalog.md'],
      ['shared/ai/skills/om-data-model-design/references/sensitive-data.md', '.ai/skills/om-data-model-design/references/sensitive-data.md'],
    ]
    const manifest = JSON.parse(fs.readFileSync(path.join(target, '.ai', 'harness', 'manifest.json'), 'utf8')) as {
      files: Array<{ path: string; sha256: string }>
    }
    const managedHashes = new Map(manifest.files.map((entry) => [entry.path, entry.sha256]))
    for (const [agenticRel, scaffoldRel] of managedPairs) {
      const sourceContent = sha256File(path.join(pkgRoot, 'agentic', agenticRel))
      const distContent = sha256File(path.join(pkgRoot, 'dist', 'agentic', agenticRel))
      const scaffoldContent = sha256File(path.join(target, scaffoldRel))
      assert.equal(distContent, sourceContent, `dist/agentic/${agenticRel} must match agentic/${agenticRel}`)
      assert.equal(scaffoldContent, sourceContent, `${scaffoldRel} must match agentic/${agenticRel}`)
      assert.equal(managedHashes.get(scaffoldRel), scaffoldContent, `manifest must match ${scaffoldRel}`)
    }
  } finally {
    fs.rmSync(parent, { recursive: true, force: true })
  }
})

test('public fact filters strip private Enterprise modules and incoming rows deterministically', () => {
  const filtered = filterModuleFactsForPublicScaffold({
    customers: {
      sourcePackage: '@open-mercato/core',
      sourceRoot: 'node_modules/@open-mercato/core/src/modules/customers',
      extensionSurfaces: {
        incoming: [
          {
            contributorModuleId: 'sales',
            source: { sourcePath: 'node_modules/@open-mercato/core/src/modules/sales/sub.ts' },
          },
          {
            contributorModuleId: 'data_exit',
            source: { sourcePath: 'node_modules/@open-mercato/enterprise/src/modules/data_exit/sub.ts' },
          },
        ],
      },
    },
    data_exit: {
      sourcePackage: '@open-mercato/enterprise',
      sourceRoot: 'node_modules/@open-mercato/enterprise/src/modules/data_exit',
    },
    custom_ent: {
      sourcePackage: '@open-mercato/enterprise-backup-storage-gcs',
      sourceRoot: 'node_modules/@open-mercato/enterprise-backup-storage-gcs/src/modules/custom_ent',
    },
  })

  assert.deepEqual(Object.keys(filtered), ['customers'])
  const customers = filtered.customers as { extensionSurfaces: { incoming: Array<{ contributorModuleId: string }> } }
  assert.deepEqual(customers.extensionSurfaces.incoming.map((entry) => entry.contributorModuleId), ['sales'])

  const enterpriseOnlyMd = [
    '# audit_logs — Incoming installed contributions',
    '',
    '| Contributor | Kind | Source |',
    '|---|---|---|',
    '| agent_orchestrator | data-table | [x](../../../../node_modules/@open-mercato/enterprise/src/modules/agent_orchestrator/widgets/injection-table.ts) |',
    '',
    '<!-- end module facts section: audit_logs/incoming-installed-contributions -->',
  ].join('\n')
  assert.equal(filterIncomingContributionsMarkdown(enterpriseOnlyMd, new Set(['agent_orchestrator'])), null)

  const updatedIndex = removeSectionFromModuleIndexMarkdown(
    [
      '- [Entities](entities.md) — ~1 KB',
      '- [Incoming installed contributions](incoming-installed-contributions.md) — ~2 KB',
      '<!-- end module facts: audit_logs — 2 sections -->',
    ].join('\n'),
    'incoming-installed-contributions.md',
  )
  assert.equal(updatedIndex.includes('incoming-installed-contributions.md'), false)
  assert.match(updatedIndex, /<!-- end module facts: audit_logs — 1 section -->/)
})
