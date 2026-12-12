import { declaresRequiredGeneratorPlugin, loadModuleGeneratorPlugins, validateGeneratorPlugin } from '../generator-plugin-loader'

const validPlugin = {
  id: 'orders.registry',
  conventionFile: 'orders.items.ts',
  importPrefix: 'ORDERS_ITEMS',
  configExpr: () => '',
  outputFileName: 'orders-items.generated.ts',
  buildOutput: () => '',
}

const requiredSource = `import type { GeneratorPlugin } from '@open-mercato/shared/modules/generators'
export const generatorPlugins: GeneratorPlugin[] = [{ id: 'x', required: true, conventionFile: 'x.ts' }]
`

const unmarkedSource = `export const generatorPlugins = [{ id: 'x', conventionFile: 'x.ts', required: false }]`

describe('generator plugin loading', () => {
  test('detects the required marker statically', () => {
    expect(declaresRequiredGeneratorPlugin(requiredSource)).toBe(true)
    expect(declaresRequiredGeneratorPlugin(unmarkedSource)).toBe(false)
    expect(declaresRequiredGeneratorPlugin('export const generatorPlugins = [{ id: "x", "required": true')).toBe(true)
    expect(declaresRequiredGeneratorPlugin(`const options = { required: true }
export const generatorPlugins = [{ id: 'x', conventionFile: 'x.ts' }]`)).toBe(false)
    expect(declaresRequiredGeneratorPlugin(`const id = 'x'
export const generatorPlugins = [{ id, required: true, conventionFile: 'x.ts' }]`)).toBe(true)
  })

  test('returns valid plugins from generatorPlugins or the default export', async () => {
    await expect(loadModuleGeneratorPlugins({
      moduleId: 'orders',
      sourceFile: '/tmp/generators.ts',
      importModule: async () => ({ generatorPlugins: [validPlugin] }),
    })).resolves.toEqual([validPlugin])
    await expect(loadModuleGeneratorPlugins({
      moduleId: 'orders',
      sourceFile: '/tmp/generators.ts',
      importModule: async () => ({ default: [validPlugin] }),
    })).resolves.toEqual([validPlugin])
  })

  test('a required plugin that fails to load fails generation with the load error', async () => {
    await expect(loadModuleGeneratorPlugins({
      moduleId: 'tenant_boundaries',
      sourceFile: '/tmp/generators.ts',
      importModule: async () => {
        throw new Error('Unexpected token')
      },
      readSource: () => requiredSource,
      warn: jest.fn(),
    })).rejects.toThrow(/tenant_boundaries.*Unexpected token/)
  })

  test('an unmarked plugin that fails to load is skipped with a warning', async () => {
    const warn = jest.fn()
    await expect(loadModuleGeneratorPlugins({
      moduleId: 'orders',
      sourceFile: '/tmp/generators.ts',
      importModule: async () => {
        throw new Error('Unexpected token')
      },
      readSource: () => unmarkedSource,
      warn,
    })).resolves.toEqual([])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('orders'))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Unexpected token'))
  })

  test('an invalid required plugin fails; an invalid unmarked plugin is skipped with a warning', async () => {
    await expect(loadModuleGeneratorPlugins({
      moduleId: 'orders',
      sourceFile: '/tmp/generators.ts',
      importModule: async () => ({ generatorPlugins: [{ id: 'broken', required: true }] }),
    })).rejects.toThrow(/broken/)
    const warn = jest.fn()
    await expect(loadModuleGeneratorPlugins({
      moduleId: 'orders',
      sourceFile: '/tmp/generators.ts',
      importModule: async () => ({ generatorPlugins: [{ id: 'broken' }, validPlugin] }),
      warn,
    })).resolves.toEqual([validPlugin])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('broken'))
  })
})

describe('generator plugin validation', () => {
  const entry = { moduleId: 'orders', sourceFile: '/tmp/orders.items.ts', importPath: '@/modules/orders/orders.items', importName: 'ORDERS_ITEMS_orders_0', readSource: () => '' }

  test('is a no-op without validate', async () => {
    const warn = jest.fn()
    await expect(validateGeneratorPlugin({ plugin: validPlugin, entries: [entry], warn })).resolves.toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
  })

  test('passes the plugin id and entries', async () => {
    const validate = jest.fn()
    await validateGeneratorPlugin({ plugin: { ...validPlugin, validate }, entries: [entry] })
    expect(validate).toHaveBeenCalledWith({ pluginId: 'orders.registry', entries: [entry] })
  })

  test('throws for a required plugin and warns otherwise', async () => {
    const validate = async () => { throw new Error('bad declaration') }
    await expect(validateGeneratorPlugin({ plugin: { ...validPlugin, required: true, validate }, entries: [] }))
      .rejects.toThrow('Required generator plugin "orders.registry" rejected its entries: bad declaration')
    const warn = jest.fn()
    await validateGeneratorPlugin({ plugin: { ...validPlugin, validate }, entries: [], warn })
    expect(warn).toHaveBeenCalledWith('[generate] Generator plugin "orders.registry" validation failed: bad declaration')
  })
})
