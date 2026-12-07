import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

type ManifestEntry = {
  moduleId: string
  package: string
  oldSpecifier: string
  newSpecifier: string
  shimFile: string
  targetFile: string
  hasDefault: boolean
  useClient: boolean
  useServer: boolean
}

type ExportTarget = string | { types?: string | string[]; default?: string }

const coreRoot = resolve(__dirname, '../..')
const manifest: ManifestEntry[] = JSON.parse(
  readFileSync(join(coreRoot, 'src/compat/moved-modules.manifest.json'), 'utf8'),
)
const corePackageJson: {
  exports: Record<string, ExportTarget>
  peerDependencies: Record<string, string>
  peerDependenciesMeta: Record<string, { optional?: boolean }>
} = JSON.parse(readFileSync(join(coreRoot, 'package.json'), 'utf8'))

const movedModules = [
  { moduleId: 'cart', packageName: '@open-mercato/cart' },
  { moduleId: 'promotions', packageName: '@open-mercato/promotions' },
  { moduleId: 'ecommerce', packageName: '@open-mercato/ecommerce' },
  { moduleId: 'customer_groups', packageName: '@open-mercato/customer-groups' },
  { moduleId: 'availability', packageName: '@open-mercato/availability' },
  { moduleId: 'assisted_selling', packageName: '@open-mercato/assisted-selling' },
]

const identitySubpaths = [
  'cart/data/entities',
  'cart/lib/queues',
  'promotions/data/entities',
  'promotions/data/validators',
  'customer_groups/events',
  'availability/events',
  'ecommerce/lib/constants',
]

describe('moved eCommerce modules keep their deprecated @open-mercato/core import paths', () => {
  it('lists every moved module in the manifest', () => {
    const listed = new Set(manifest.map((entry) => entry.moduleId))
    expect([...listed].sort()).toEqual(movedModules.map((entry) => entry.moduleId).sort())
    for (const { moduleId, packageName } of movedModules) {
      const rootEntry = manifest.find((entry) => entry.oldSpecifier === `@open-mercato/core/modules/${moduleId}`)
      expect(rootEntry?.newSpecifier).toBe(`${packageName}/modules/${moduleId}/index`)
    }
  })

  it.each(manifest.map((entry) => [entry.oldSpecifier, entry] as const))(
    '%s has a deprecated shim pointing at the moved source',
    (_specifier, entry) => {
      const shimPath = join(coreRoot, entry.shimFile)
      const targetPath = join(coreRoot, entry.targetFile)
      expect(existsSync(shimPath)).toBe(true)
      expect(existsSync(targetPath)).toBe(true)
      expect(entry.oldSpecifier.startsWith(`@open-mercato/core/modules/${entry.moduleId}`)).toBe(true)
      expect(entry.newSpecifier.startsWith(`${entry.package}/modules/${entry.moduleId}/`)).toBe(true)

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

  it('declares explicit core exports for every moved module before the generic wildcards', () => {
    const keys = Object.keys(corePackageJson.exports)
    const firstWildcard = keys.indexOf('./*.ts')
    for (const { moduleId } of movedModules) {
      const root = corePackageJson.exports[`./modules/${moduleId}`]
      const nested = corePackageJson.exports[`./modules/${moduleId}/*`]
      expect(root).toEqual({
        types: `./src/compat/modules/${moduleId}/index.ts`,
        default: `./dist/compat/modules/${moduleId}/index.js`,
      })
      expect(nested).toEqual({
        types: [`./src/compat/modules/${moduleId}/*.ts`, `./src/compat/modules/${moduleId}/*.tsx`],
        default: `./dist/compat/modules/${moduleId}/*.js`,
      })
      expect(keys.indexOf(`./modules/${moduleId}`)).toBeLessThan(firstWildcard)
      expect(keys.indexOf(`./modules/${moduleId}/*`)).toBeLessThan(firstWildcard)
    }
  })

  it('declares the moved packages as optional peers only', () => {
    for (const { packageName } of movedModules) {
      expect(corePackageJson.peerDependencies[packageName]).toBe('workspace:*')
      expect(corePackageJson.peerDependenciesMeta[packageName]).toEqual({ optional: true })
    }
  })
})
