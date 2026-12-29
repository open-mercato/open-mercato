import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

type ManifestEntry = {
  kind: 'module' | 'json'
  moduleId: string
  targetModuleId?: string
  package: string
  oldSpecifier: string
  newSpecifier: string
  shimFile: string
  targetFile: string
  hasDefault: boolean
  useClient: boolean
  useServer: boolean
}

type ExportTarget = string | { '@open-mercato/source'?: string | string[]; types?: string; default?: string }

const coreRoot = resolve(__dirname, '../..')
const manifest: ManifestEntry[] = JSON.parse(
  readFileSync(join(coreRoot, 'src/compat/moved-modules.manifest.json'), 'utf8'),
)
const corePackageJson: {
  exports: Record<string, ExportTarget>
  peerDependencies: Record<string, string>
  peerDependenciesMeta: Record<string, { optional?: boolean }>
} = JSON.parse(readFileSync(join(coreRoot, 'package.json'), 'utf8'))

const moduleEntries = manifest.filter((entry) => entry.kind === 'module')
const jsonEntries = manifest.filter((entry) => entry.kind === 'json')
const migrationEntries = moduleEntries.filter((entry) => /\/migrations\/Migration[^/]+$/.test(entry.oldSpecifier))

function resolveFromCore(specifiers: string[], conditions: string[]): Record<string, string> {
  const script = [
    "const { createRequire } = require('node:module')",
    `const requireFromCore = createRequire(${JSON.stringify(join(coreRoot, 'package.json'))})`,
    'const resolved = {}',
    'for (const specifier of JSON.parse(process.argv[1])) {',
    '  try { resolved[specifier] = requireFromCore.resolve(specifier) } catch (error) { resolved[specifier] = `unresolved: ${error.code}` }',
    '}',
    'process.stdout.write(JSON.stringify(resolved))',
  ].join('\n')
  const result = spawnSync(
    process.execPath,
    [...conditions.map((condition) => `--conditions=${condition}`), '-e', script, JSON.stringify(specifiers)],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  )
  expect(result.stderr).toBe('')
  return JSON.parse(result.stdout) as Record<string, string>
}

const movedModules = [
  { moduleId: 'cart', packageName: '@open-mercato/cart' },
  { moduleId: 'promotions', packageName: '@open-mercato/promotions' },
  { moduleId: 'ecommerce', packageName: '@open-mercato/ecommerce' },
  { moduleId: 'customer_groups', packageName: '@open-mercato/customer-groups' },
  { moduleId: 'availability', packageName: '@open-mercato/availability' },
  { moduleId: 'assisted_selling', packageName: '@open-mercato/assisted-selling' },
  { moduleId: 'ledger', packageName: '@open-mercato/ledger' },
  { moduleId: 'sales_invoices_gl_posting', packageName: '@open-mercato/ledger', targetModuleId: 'ledger_invoices' },
]

const identitySubpaths = [
  'cart/data/entities',
  'cart/lib/queues',
  'promotions/data/entities',
  'promotions/data/validators',
  'customer_groups/events',
  'availability/events',
  'ecommerce/lib/constants',
  'ledger/data/entities',
  'sales_invoices_gl_posting/data/validators',
]

describe('moved eCommerce modules keep their deprecated @open-mercato/core import paths', () => {
  it('lists every moved module in the manifest', () => {
    const listed = new Set(manifest.map((entry) => entry.moduleId))
    expect([...listed].sort()).toEqual(movedModules.map((entry) => entry.moduleId).sort())
    for (const { moduleId, packageName, targetModuleId } of movedModules) {
      const rootEntry = manifest.find((entry) => entry.oldSpecifier === `@open-mercato/core/modules/${moduleId}`)
      expect(rootEntry?.newSpecifier).toBe(`${packageName}/modules/${targetModuleId ?? moduleId}/index`)
    }
  })

  it.each(moduleEntries.map((entry) => [entry.oldSpecifier, entry] as const))(
    '%s has a deprecated shim pointing at the moved source',
    (_specifier, entry) => {
      const shimPath = join(coreRoot, entry.shimFile)
      const targetPath = join(coreRoot, entry.targetFile)
      expect(existsSync(shimPath)).toBe(true)
      expect(existsSync(targetPath)).toBe(true)
      expect(entry.oldSpecifier.startsWith(`@open-mercato/core/modules/${entry.moduleId}`)).toBe(true)
      expect(entry.newSpecifier.startsWith(`${entry.package}/modules/${entry.targetModuleId ?? entry.moduleId}/`)).toBe(true)

      const shim = readFileSync(shimPath, 'utf8')
      const target = readFileSync(targetPath, 'utf8')
      expect(shim).toContain('@deprecated')
      expect(shim).toContain(`export * from '${entry.newSpecifier}'`)
      expect(shim.includes(`export { default } from '${entry.newSpecifier}'`)).toBe(entry.hasDefault)
      expect(shim.startsWith("'use client'")).toBe(entry.useClient)
      expect(shim.startsWith("'use server'")).toBe(entry.useServer)
      expect(/^\s*['"]use client['"]/.test(target)).toBe(entry.useClient)
      expect(/^\s*export\s+default\b|\bas\s+default\b|export\s*\{\s*default\b/m.test(target)).toBe(entry.hasDefault)
    },
  )

  it.each(identitySubpaths)('re-exports the same runtime values for %s', async (subpath) => {
    const entry = manifest.find((candidate) => candidate.oldSpecifier === `@open-mercato/core/modules/${subpath}`)
    expect(entry).toBeDefined()
    if (!entry) return
    const legacy: Record<string, unknown> = await import(entry.oldSpecifier)
    const moved: Record<string, unknown> = await import(entry.newSpecifier)
    const movedKeys = Object.keys(moved).filter((key) => key !== '__esModule').sort()
    expect(movedKeys.length).toBeGreaterThan(0)
    expect(Object.keys(legacy).filter((key) => key !== '__esModule').sort()).toEqual(movedKeys)
    for (const key of movedKeys) {
      expect(legacy[key]).toBe(moved[key])
    }
  })

  it('bridges every moved migration class with the same runtime identity', async () => {
    expect(migrationEntries.length).toBeGreaterThan(0)
    for (const { moduleId } of movedModules) {
      expect(migrationEntries.some((entry) => entry.moduleId === moduleId)).toBe(true)
    }
    for (const entry of migrationEntries) {
      const legacy: Record<string, unknown> = await import(entry.oldSpecifier)
      const moved: Record<string, unknown> = await import(entry.newSpecifier)
      const migrationName = entry.oldSpecifier.split('/').pop() as string
      expect(typeof moved[migrationName]).toBe('function')
      expect(legacy[migrationName]).toBe(moved[migrationName])
    }
  })

  it('keeps byte-identical copies of every moved locale file and migration snapshot', () => {
    for (const { moduleId } of movedModules) {
      expect(jsonEntries.some((entry) => entry.moduleId === moduleId && entry.oldSpecifier.endsWith('/migrations/.snapshot-open-mercato.json'))).toBe(true)
      expect(jsonEntries.some((entry) => entry.moduleId === moduleId && entry.oldSpecifier.endsWith('/i18n/en.json'))).toBe(true)
    }
    for (const entry of jsonEntries) {
      const movedPath = entry.newSpecifier.slice(`${entry.package}/modules/${entry.targetModuleId ?? entry.moduleId}/`.length)
      expect(entry.oldSpecifier).toBe(`@open-mercato/core/modules/${entry.moduleId}/${movedPath}`)
      expect(entry.shimFile.startsWith('src/compat/modules/')).toBe(false)
      expect(entry.shimFile.split('/')).not.toContain('i18n')
      expect(readFileSync(join(coreRoot, entry.shimFile))).toEqual(readFileSync(join(coreRoot, entry.targetFile)))
    }
  })

  it('resolves every bridged JSON and migration subpath through the core export map', () => {
    const jsonSpecifiers = jsonEntries.map((entry) => entry.oldSpecifier)
    const migrationSpecifiers = migrationEntries.map((entry) => entry.oldSpecifier)
    const asSource = resolveFromCore([...jsonSpecifiers, ...migrationSpecifiers], ['@open-mercato/source'])
    for (const entry of [...jsonEntries, ...migrationEntries]) {
      expect(asSource[entry.oldSpecifier]).toBe(join(coreRoot, entry.shimFile))
    }
    const asDefault = resolveFromCore(jsonSpecifiers, [])
    for (const entry of jsonEntries) {
      expect(asDefault[entry.oldSpecifier]).toBe(join(coreRoot, entry.shimFile))
    }
  })

  it('serves the bridged JSON content under the old specifier', async () => {
    for (const entry of jsonEntries) {
      const legacy: unknown = await import(entry.oldSpecifier)
      const moved: unknown = await import(entry.newSpecifier)
      expect(legacy).toEqual(moved)
    }
  })

  it('declares explicit core exports for every moved module before the generic wildcards', () => {
    const keys = Object.keys(corePackageJson.exports)
    const firstWildcard = keys.indexOf('./*.ts')
    for (const { moduleId } of movedModules) {
      const root = corePackageJson.exports[`./modules/${moduleId}`]
      const nested = corePackageJson.exports[`./modules/${moduleId}/*`]
      expect(root).toEqual({
        '@open-mercato/source': `./src/compat/modules/${moduleId}/index.ts`,
        types: `./dist/compat/modules/${moduleId}/index.d.ts`,
        default: `./dist/compat/modules/${moduleId}/index.js`,
      })
      expect(nested).toEqual({
        '@open-mercato/source': [`./src/compat/modules/${moduleId}/*.ts`, `./src/compat/modules/${moduleId}/*.tsx`],
        types: `./dist/compat/modules/${moduleId}/*.d.ts`,
        default: `./dist/compat/modules/${moduleId}/*.js`,
      })
      expect(keys.indexOf(`./modules/${moduleId}`)).toBeLessThan(firstWildcard)
      expect(keys.indexOf(`./modules/${moduleId}/*`)).toBeLessThan(firstWildcard)
      expect(corePackageJson.exports[`./modules/${moduleId}/i18n/*.json`]).toBe(`./src/compat/locales/${moduleId}/*.json`)
      expect(corePackageJson.exports[`./modules/${moduleId}/migrations/*.json`]).toBe(`./src/compat/migration-snapshots/${moduleId}/*.json`)
      expect(keys.indexOf(`./modules/${moduleId}/i18n/*.json`)).toBeLessThan(firstWildcard)
      expect(keys.indexOf(`./modules/${moduleId}/migrations/*.json`)).toBeLessThan(firstWildcard)
    }
  })

  it('declares the moved packages as optional peers only', () => {
    for (const { packageName } of movedModules) {
      expect(corePackageJson.peerDependencies[packageName]).toBe('workspace:*')
      expect(corePackageJson.peerDependenciesMeta[packageName]).toEqual({ optional: true })
    }
  })
})
