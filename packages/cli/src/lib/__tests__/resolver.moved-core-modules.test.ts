import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { PackageResolver } from '../resolver'

type ResolverModule = typeof import('../resolver')

describe('legacy core activation of moved modules', () => {
  let root: string
  let createResolver: ResolverModule['createResolver']
  let warn: jest.SpyInstance

  function writeFile(relativePath: string, contents: string): void {
    const target = path.join(root, relativePath)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, contents)
  }

  function workspacePackage(folder: string, packageName: string, moduleId: string): void {
    writeFile(`packages/${folder}/package.json`, JSON.stringify({ name: packageName }))
    writeFile(`packages/${folder}/src/modules/${moduleId}/index.ts`, `export const metadata = { name: '${moduleId}' }`)
  }

  function enable(entries: string[]): PackageResolver {
    writeFile('apps/mercato/src/modules.ts', `export const enabledModules = [\n  ${entries.join(',\n  ')},\n]\n`)
    return createResolver(path.join(root, 'apps', 'mercato'))
  }

  function movedWarnings(): string[] {
    return warn.mock.calls.map(([message]) => String(message)).filter((message) => message.startsWith('[deprecated]'))
  }

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'resolver-moved-core-')))
    workspacePackage('core', '@open-mercato/core', 'customers')
    writeFile('packages/core/src/modules/catalog/index.ts', "export const metadata = { name: 'catalog' }")
    workspacePackage('cart', '@open-mercato/cart', 'cart')
    workspacePackage('customer-groups', '@open-mercato/customer-groups', 'customer_groups')
    fs.mkdirSync(path.join(root, 'node_modules', '@open-mercato'), { recursive: true })
    fs.symlinkSync(path.join(root, 'packages', 'core'), path.join(root, 'node_modules', '@open-mercato', 'core'))
    writeFile('apps/mercato/package.json', JSON.stringify({ name: 'app' }))
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.isolateModules(() => {
      createResolver = (jest.requireActual('../resolver') as ResolverModule).createResolver
    })
  })

  afterEach(() => {
    jest.restoreAllMocks()
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('resolves legacy Inbox Ops activation from its workspace package', () => {
    workspacePackage('inbox-ops', '@open-mercato/inbox-ops', 'inbox_ops')
    const resolver = enable(["{ id: 'inbox_ops', from: '@open-mercato/core' }"])
    const [entry] = resolver.loadEnabledModules()
    expect(entry).toEqual({ id: 'inbox_ops', from: '@open-mercato/inbox-ops' })
    expect(resolver.getModulePaths(entry).pkgBase).toBe(path.join(root, 'packages', 'inbox-ops', 'src', 'modules', 'inbox_ops'))
  })

  it('redirects an explicit @open-mercato/core entry to the new package and warns once', () => {
    const resolver = enable(["{ id: 'cart', from: '@open-mercato/core' }"])

    const [entry] = resolver.loadEnabledModules()
    resolver.loadEnabledModules()

    expect(entry).toEqual({ id: 'cart', from: '@open-mercato/cart' })
    expect(resolver.getModuleImportBase(entry).pkgBase).toBe('@open-mercato/cart/modules/cart')
    expect(resolver.getModulePaths(entry).pkgBase).toBe(path.join(root, 'packages', 'cart', 'src', 'modules', 'cart'))
    expect(movedWarnings()).toEqual([
      "[deprecated] Module \"cart\" moved to @open-mercato/cart. Update src/modules.ts to { id: 'cart', from: '@open-mercato/cart' } and add @open-mercato/cart to package.json. The @open-mercato/core alias will be removed in a future minor release.",
    ])
  })

  it('redirects an entry without from the same way', () => {
    const resolver = enable(["{ id: 'customer_groups' }"])

    const [entry] = resolver.loadEnabledModules()

    expect(resolver.getModuleImportBase(entry).pkgBase).toBe('@open-mercato/customer-groups/modules/customer_groups')
    expect(movedWarnings()).toHaveLength(1)
    expect(movedWarnings()[0]).toContain('Module "customer_groups" moved to @open-mercato/customer-groups.')
  })

  it('resolves the new package activation without a warning', () => {
    const resolver = enable(["{ id: 'cart', from: '@open-mercato/cart' }"])

    const [entry] = resolver.loadEnabledModules()

    expect(resolver.getModuleImportBase(entry).pkgBase).toBe('@open-mercato/cart/modules/cart')
    expect(warn).not.toHaveBeenCalled()
  })

  it('keeps a single provider when both activations are listed', () => {
    const resolver = enable(["{ id: 'cart', from: '@open-mercato/cart' }", "{ id: 'cart', from: '@open-mercato/core' }"])

    expect(resolver.loadEnabledModules()).toEqual([{ id: 'cart', from: '@open-mercato/cart' }])
    expect(movedWarnings()).toEqual([])
  })

  it('leaves non-moved core modules untouched', () => {
    const resolver = enable(["{ id: 'customers', from: '@open-mercato/core' }", "{ id: 'catalog' }"])

    const entries = resolver.loadEnabledModules()

    expect(entries).toEqual([{ id: 'customers', from: '@open-mercato/core' }, { id: 'catalog', from: '@open-mercato/core' }])
    expect(entries.map((entry) => resolver.getModuleImportBase(entry).pkgBase)).toEqual([
      '@open-mercato/core/modules/customers',
      '@open-mercato/core/modules/catalog',
    ])
    expect(warn).not.toHaveBeenCalled()
  })

  it('keeps core activation when the resolved core package still ships the module', () => {
    writeFile('packages/core/src/modules/cart/index.ts', "export const metadata = { name: 'cart' }")
    const resolver = enable(["{ id: 'cart', from: '@open-mercato/core' }"])

    expect(resolver.loadEnabledModules()).toEqual([{ id: 'cart', from: '@open-mercato/core' }])
    expect(warn).not.toHaveBeenCalled()
  })

  it('fails with the package to install when the moved module package is missing', () => {
    const resolver = enable(["{ id: 'promotions', from: '@open-mercato/core' }"])

    expect(() => resolver.loadEnabledModules()).toThrow(
      "[resolver] Module \"promotions\" moved from @open-mercato/core to @open-mercato/promotions, which is not installed. Install @open-mercato/promotions (yarn add @open-mercato/promotions) and update src/modules.ts to { id: 'promotions', from: '@open-mercato/promotions' }.",
    )
  })
})
