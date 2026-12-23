import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createResolver } from '../resolver'

const core = '@open-mercato/core'

function withApp(
  source: string,
  installed: string[],
  run: (root: string) => void,
): void {
  const root = mkdtempSync(path.join(tmpdir(), 'mercato-wms-legacy-'))
  const corePackage = path.join(root, 'node_modules', '@open-mercato', 'core')
  mkdirSync(path.join(root, 'src'))
  mkdirSync(corePackage, { recursive: true })
  writeFileSync(path.join(corePackage, 'package.json'), JSON.stringify({ name: core }))
  writeFileSync(path.join(root, 'src', 'modules.ts'), source)
  for (const moduleId of installed) {
    const moduleDirectory = path.join(corePackage, 'dist', 'modules', moduleId)
    mkdirSync(moduleDirectory, { recursive: true })
    writeFileSync(path.join(moduleDirectory, 'index.js'), 'export const metadata = {}\n')
  }
  try {
    run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

afterEach(() => jest.restoreAllMocks())

test('legacy WMS configurations activate both installed integrations without editing source', () => {
  const warning = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  const source = `export const enabledModules = [{ id: 'wms' }, { id: 'sales' }, { id: 'customers' }]`
  withApp(source, ['wms_sales', 'wms_customers'], (root) => {
    const resolver = createResolver(root)
    const enabled = resolver.loadEnabledModules()
    expect(enabled.slice(-2)).toEqual([
      { id: 'wms_sales', from: core },
      { id: 'wms_customers', from: core },
    ])
    expect(resolver.loadEnabledModules()).toEqual(enabled)
    expect(readFileSync(resolver.getModulesConfigPath(), 'utf8')).toBe(source)
    expect(warning).toHaveBeenCalledTimes(2)
  })
})

test('only installed integrations for Core peers can be inferred', () => {
  const warning = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  withApp(
    `export const enabledModules = [{ id: 'wms' }, { id: 'sales', from: '@app' }, { id: 'customers' }]`,
    ['wms_sales'],
    (root) => expect(createResolver(root).loadEnabledModules().map(({ id }) => id)).toEqual(['wms', 'sales', 'customers']),
  )
  withApp(
    `export const enabledModules = [{ id: 'wms' }]`,
    ['wms_sales', 'wms_customers'],
    (root) => expect(createResolver(root).loadEnabledModules().map(({ id }) => id)).toEqual(['wms']),
  )
  expect(warning).not.toHaveBeenCalled()
})

test('explicit integration configuration takes precedence even when a gate is off', () => {
  const warning = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  const source = `export const enabledModules = [
  { id: 'wms' }, { id: 'sales' }, { id: 'customers' }, { id: 'wms_customers', from: '@app' },
]
if (false) enabledModules.push({ id: 'wms_sales' })`
  withApp(source, ['wms_sales', 'wms_customers'], (root) => {
    const enabled = createResolver(root).loadEnabledModules()
    expect(enabled.filter(({ id }) => id.startsWith('wms_'))).toEqual([{ id: 'wms_customers', from: '@app' }])
  })
  expect(warning).not.toHaveBeenCalled()
})

test('legacy Core WMS keeps integrations with ejected Core peers', () => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  const source = `export const enabledModules = [
  { id: 'wms' },
  { id: 'sales', from: '@app', packageName: '${core}', locator: 'npm:${core}' },
  { id: 'customers', from: '@app', packageName: '${core}', locator: 'npm:${core}' },
]`
  withApp(source, ['wms_sales', 'wms_customers'], (root) => {
    expect(createResolver(root).loadEnabledModules().map(({ id }) => id)).toEqual(['wms', 'sales', 'customers', 'wms_sales', 'wms_customers'])
  })
  const ejectedWms = source.replace("{ id: 'wms' }", `{ id: 'wms', from: '@app', packageName: '${core}', locator: 'npm:${core}' }`)
  withApp(ejectedWms, ['wms_sales', 'wms_customers'], (root) => {
    expect(createResolver(root).loadEnabledModules().map(({ id }) => id)).toEqual(['wms', 'sales', 'customers'])
  })
})
