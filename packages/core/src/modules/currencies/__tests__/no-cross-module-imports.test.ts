import fs from 'node:fs'
import path from 'node:path'

/**
 * Phase 0 exit gate of #10144 / #9678: currencies runs against host contracts
 * (`@open-mercato/shared`, DI seams such as `organizationScopeService` and
 * `organizationHierarchyService`) and imports no other core module.
 * Tests and integration specs are excluded; they may use shared core fixtures.
 *
 * `ALLOWED_CROSS_MODULE_IMPORTS` lists the known exceptions. The currencies list
 * route resolves the feature-scoped selected organization through directory's
 * `resolveAuthorizedOrganizationIdForRequest` (#13109) until a host contract
 * exposes the same 403/422 semantics.
 */

const MODULE_ROOT = path.resolve(__dirname, '..')
const MODULE_ID = path.basename(MODULE_ROOT)
const MODULES_ROOT = path.resolve(MODULE_ROOT, '..')
const SIBLING_MODULES = new Set(
  fs.readdirSync(MODULES_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== MODULE_ID)
    .map((entry) => entry.name),
)
const SPECIFIER_PATTERN = /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)['"]([^'"]+)['"]/g
const PACKAGE_MODULE_PATTERN = /^@open-mercato\/core\/modules\/([^/]+)/
const ALLOWED_CROSS_MODULE_IMPORTS = new Set([
  `${path.join('api', 'currencies', 'route.ts')} -> directory (@open-mercato/core/modules/directory/utils/organizationScope)`,
])

function collectSourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'migrations', '__tests__', '__integration__'].includes(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      collectSourceFiles(full, acc)
      continue
    }
    if (/\.(test|spec)\.tsx?$/.test(entry.name)) continue
    if (/\.tsx?$/.test(entry.name)) acc.push(full)
  }
  return acc
}

function foreignModuleOf(file: string, specifier: string): string | null {
  const packageMatch = PACKAGE_MODULE_PATTERN.exec(specifier)
  if (packageMatch) return packageMatch[1] === MODULE_ID ? null : packageMatch[1]
  if (!specifier.startsWith('.')) return null
  const resolved = path.resolve(path.dirname(file), specifier)
  const relativeToModules = path.relative(MODULES_ROOT, resolved)
  if (relativeToModules.startsWith('..')) return null
  const [owner] = relativeToModules.split(path.sep)
  return owner !== MODULE_ID && SIBLING_MODULES.has(owner) ? owner : null
}

function findCrossModuleImports(files: string[]): string[] {
  const offenders: string[] = []
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8')
    for (const match of source.matchAll(SPECIFIER_PATTERN)) {
      const owner = foreignModuleOf(file, match[1])
      if (!owner) continue
      const offender = `${path.relative(MODULE_ROOT, file)} -> ${owner} (${match[1]})`
      if (!ALLOWED_CROSS_MODULE_IMPORTS.has(offender)) offenders.push(offender)
    }
  }
  return offenders
}

describe('currencies module host-contract boundary', () => {
  it('scans the module runtime source', () => {
    const files = collectSourceFiles(MODULE_ROOT).map((file) => path.relative(MODULE_ROOT, file))
    expect(files).toEqual(expect.arrayContaining([
      path.join('commands', 'currencies.ts'),
      path.join('api', 'exchange-rates', 'route.ts'),
    ]))
  })

  it('imports nothing from other core modules', () => {
    expect(findCrossModuleImports(collectSourceFiles(MODULE_ROOT))).toEqual([])
  })

  it('flags package and relative imports of another module', () => {
    const probe = path.join(MODULE_ROOT, 'api', 'exchange-rates', 'probe.ts')
    expect(foreignModuleOf(probe, '@open-mercato/core/modules/directory/utils/organizationScope')).toBe('directory')
    expect(foreignModuleOf(probe, '../../../directory/data/entities')).toBe('directory')
    expect(foreignModuleOf(probe, '@open-mercato/core/modules/currencies/extension-points')).toBeNull()
    expect(foreignModuleOf(probe, '../../data/entities')).toBeNull()
    expect(foreignModuleOf(probe, '@open-mercato/shared/lib/auth/principal-service')).toBeNull()
  })
})
