import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

/**
 * `configs` is a kernel module, so everything its upgrade-action catalog pulls into the
 * TypeScript program must compile when the optional modules owning those actions are
 * disabled (#9568). A disabled module disappears from the app's generated entity id
 * registry (`#generated/entities.ids.generated`), so any file reached from the catalog that
 * reads `E.<module>` fails typechecking with TS2339 — even behind a lazy `import()`, which
 * the compiler still follows. Lazy-imported helpers must therefore stay registry-free.
 */

const packagesRoot = resolve(__dirname, '../../../../../..')
const coreSrcRoot = join(packagesRoot, 'core', 'src')
const PACKAGE_SRC_ROOTS: Record<string, string> = {
  '@open-mercato/core/': coreSrcRoot,
  '@open-mercato/cart/': join(packagesRoot, 'cart', 'src'),
  '@open-mercato/promotions/': join(packagesRoot, 'promotions', 'src'),
  '@open-mercato/ecommerce/': join(packagesRoot, 'ecommerce', 'src'),
  '@open-mercato/customer-groups/': join(packagesRoot, 'customer-groups', 'src'),
  '@open-mercato/availability/': join(packagesRoot, 'availability', 'src'),
  '@open-mercato/assisted-selling/': join(packagesRoot, 'assisted-selling', 'src'),
}
const sourceRoots = Object.values(PACKAGE_SRC_ROOTS)
const runtimeEntryFiles = [
  resolve(__dirname, '..', 'upgrade-actions.ts'),
  resolve(__dirname, '..', 'upgrade-action-catalog.ts'),
  resolve(__dirname, '..', '..', 'services', 'upgradeActionsService.ts'),
  resolve(__dirname, '..', 'upgrade-actions-cli.ts'),
]
const OWNER_MANIFEST_PACKAGES: Record<string, string> = {
  attachments: 'core',
  cart: 'cart',
  customers: 'core',
  devices: 'core',
  ecommerce: 'ecommerce',
  payment_gateways: 'core',
  phone_calls: 'core',
  promotions: 'promotions',
}
const OWNER_MANIFESTS = Object.keys(OWNER_MANIFEST_PACKAGES)
const GENERATED_ENTITY_IDS = '#generated/entities.ids.generated'
const IMPORT_SPECIFIER = /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]/g

function resolveSourceFile(basePath: string): string | null {
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    join(basePath, 'index.ts'),
    join(basePath, 'index.tsx'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

function resolveSpecifier(fromFile: string, specifier: string): string | null {
  if (specifier.startsWith('.')) return resolveSourceFile(resolve(dirname(fromFile), specifier))
  const prefix = Object.keys(PACKAGE_SRC_ROOTS).find((candidate) => specifier.startsWith(candidate))
  if (prefix) return resolveSourceFile(join(PACKAGE_SRC_ROOTS[prefix], specifier.slice(prefix.length)))
  return null
}

function sourceRootOf(file: string): string | null {
  return sourceRoots.find((root) => file.startsWith(root + '/')) ?? null
}

function moduleOf(file: string): string {
  const root = sourceRootOf(file) ?? coreSrcRoot
  return relative(join(root, 'modules'), file).split('/')[0]
}

function manifestPath(ownerModuleId: string): string {
  return join(packagesRoot, OWNER_MANIFEST_PACKAGES[ownerModuleId], 'src', 'modules', ownerModuleId, 'upgrades.ts')
}

function collectReachableCoreFiles(entries: string[]): Map<string, string[]> {
  const reachable = new Map<string, string[]>()
  const queue = [...entries]
  while (queue.length) {
    const file = queue.shift() as string
    if (reachable.has(file)) continue
    const specifiers = Array.from(readFileSync(file, 'utf8').matchAll(IMPORT_SPECIFIER), (match) => match[1])
    reachable.set(file, specifiers)
    for (const specifier of specifiers) {
      const target = resolveSpecifier(file, specifier)
      if (target && !reachable.has(target)) queue.push(target)
    }
  }
  return reachable
}

describe('upgrade action catalog optional-module compile boundary', () => {
  it('keeps the catalog, runner and CLI free of business-module code', () => {
    const kernelModules = new Set(['configs', 'directory'])
    const reachable = collectReachableCoreFiles(runtimeEntryFiles)
    const reachedModules = new Set(Array.from(reachable.keys()).filter((file) => sourceRootOf(file) !== null).map(moduleOf))
    expect([...reachedModules].filter((moduleId) => !kernelModules.has(moduleId))).toEqual([])
  })

  it.each(OWNER_MANIFESTS)('lets the %s manifest reach other modules only through registry-free files', (ownerModuleId) => {
    const manifest = manifestPath(ownerModuleId)
    expect(existsSync(manifest)).toBe(true)
    const reachable = collectReachableCoreFiles([manifest])
    const offenders = Array.from(reachable.entries())
      .filter(([file]) => moduleOf(file) !== ownerModuleId)
      .filter(([, specifiers]) => specifiers.includes(GENERATED_ENTITY_IDS))
      .map(([file]) => relative(packagesRoot, file))
    expect(offenders).toEqual([])
  })

  it('does not reach the customers CLI from any upgrade manifest', () => {
    const customersCli = join(coreSrcRoot, 'modules', 'customers', 'cli.ts')
    const reachable = collectReachableCoreFiles(
      OWNER_MANIFESTS.map(manifestPath),
    )
    expect(reachable.has(customersCli)).toBe(false)
  })
})
