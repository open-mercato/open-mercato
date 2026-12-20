import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ModuleEntry, PackageResolver } from '../../resolver'
import { generateEntityIds } from '../entity-ids'

let tmpDir: string

function createTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'entity-ids-test-'))
}

function createMockResolver(tmpRoot: string, enabled: ModuleEntry[]): PackageResolver {
  const outputDir = path.join(tmpRoot, 'app', '.mercato', 'generated')
  fs.mkdirSync(outputDir, { recursive: true })

  return {
    isMonorepo: () => true,
    getRootDir: () => tmpRoot,
    getAppDir: () => path.join(tmpRoot, 'app'),
    getOutputDir: () => outputDir,
    getModulesConfigPath: () => path.join(tmpRoot, 'app', 'src', 'modules.ts'),
    discoverPackages: () => [],
    loadEnabledModules: () => enabled,
    getModulePaths: (entry: ModuleEntry) => ({
      appBase: path.join(tmpRoot, 'app', 'src', 'modules', entry.id),
      pkgBase: path.join(tmpRoot, 'packages', 'core', 'src', 'modules', entry.id),
    }),
    getModuleImportBase: (entry: ModuleEntry) => ({
      appBase: `@/modules/${entry.id}`,
      pkgBase: `@open-mercato/core/modules/${entry.id}`,
    }),
    getPackageOutputDir: (packageName: string) =>
      packageName === '@app'
        ? outputDir
        : path.join(tmpRoot, 'packages', 'core', 'generated'),
    getPackageRoot: () => path.join(tmpRoot, 'packages', 'core'),
  }
}

function createStandaloneMockResolver(tmpRoot: string, enabled: ModuleEntry[]): PackageResolver {
  const outputDir = path.join(tmpRoot, '.mercato', 'generated')
  fs.mkdirSync(outputDir, { recursive: true })

  return {
    isMonorepo: () => false,
    getRootDir: () => tmpRoot,
    getAppDir: () => tmpRoot,
    getOutputDir: () => outputDir,
    getModulesConfigPath: () => path.join(tmpRoot, 'src', 'modules.ts'),
    discoverPackages: () => [],
    loadEnabledModules: () => enabled,
    getModulePaths: (entry: ModuleEntry) => ({
      appBase: path.join(tmpRoot, 'src', 'modules', entry.id),
      pkgBase: path.join(tmpRoot, 'node_modules', '@open-mercato', 'core', 'dist', 'modules', entry.id),
    }),
    getModuleImportBase: (entry: ModuleEntry) => ({
      appBase: `@/modules/${entry.id}`,
      pkgBase: `@open-mercato/core/modules/${entry.id}`,
    }),
    getPackageOutputDir: (packageName: string) =>
      packageName === '@app'
        ? outputDir
        : path.join(tmpRoot, 'node_modules', '@open-mercato', 'core', 'generated'),
    getPackageRoot: (from?: string) =>
      from === '@app'
        ? tmpRoot
        : path.join(tmpRoot, 'node_modules', '@open-mercato', 'core'),
  }
}

function writeFixtureFile(relativePath: string, content: string): string {
  const filePath = path.join(tmpDir, ...relativePath.split('/'))
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content)
  return filePath
}

beforeEach(() => {
  tmpDir = createTmpDir()
})

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('generateEntityIds', () => {
  it('does not rewrite generated entity outputs when inputs are unchanged', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    const entitiesFile = path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'orders', 'data', 'entities.ts')
    fs.mkdirSync(path.dirname(entitiesFile), { recursive: true })
    fs.writeFileSync(entitiesFile, 'export class SalesOrder { id!: string\n totalGross!: number\n}\n')
    const resolver = createMockResolver(tmpDir, [moduleEntry])

    const first = await generateEntityIds({ resolver, quiet: true })
    expect(first.filesWritten.length).toBeGreaterThan(0)

    const appOutput = resolver.getOutputDir()
    const packageOutput = resolver.getPackageOutputDir('@open-mercato/core')
    const generatedFiles = [
      path.join(appOutput, 'entities.ids.generated.ts'),
      path.join(appOutput, 'entity-fields-registry.ts'),
      path.join(appOutput, 'entities', 'sales_order', 'index.ts'),
      path.join(packageOutput, 'entities.ids.generated.ts'),
      path.join(packageOutput, 'entity-fields-registry.ts'),
      path.join(packageOutput, 'entities', 'sales_order', 'index.ts'),
    ]
    const pinnedTime = new Date('2026-01-01T00:00:00.000Z')
    for (const filePath of generatedFiles) {
      fs.utimesSync(filePath, pinnedTime, pinnedTime)
    }

    const second = await generateEntityIds({ resolver, quiet: true })

    expect(second.filesWritten).toEqual([])
    for (const filePath of generatedFiles) {
      expect(fs.statSync(filePath).mtimeMs).toBe(pinnedTime.getTime())
    }
  })

  it('reports field-only generated changes without rewriting the entity id map', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    const entitiesFile = path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'orders', 'data', 'entities.ts')
    fs.mkdirSync(path.dirname(entitiesFile), { recursive: true })
    fs.writeFileSync(entitiesFile, 'export class SalesOrder { id!: string\n}\n')
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })
    const rootIds = path.join(resolver.getOutputDir(), 'entities.ids.generated.ts')
    const pinnedTime = new Date('2026-01-01T00:00:00.000Z')
    fs.utimesSync(rootIds, pinnedTime, pinnedTime)

    fs.writeFileSync(entitiesFile, 'export class SalesOrder { id!: string\n status!: string\n}\n')
    const result = await generateEntityIds({ resolver, quiet: true })

    expect(result.filesWritten).not.toContain(rootIds)
    expect(fs.statSync(rootIds).mtimeMs).toBe(pinnedTime.getTime())
    expect(result.filesWritten).toContain(
      path.join(resolver.getOutputDir(), 'entities', 'sales_order', 'index.ts'),
    )
    expect(result.filesWritten).toContain(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
    )
  })

  it('keeps deletion changes visible while removing stale entity field output', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    const entitiesFile = path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'orders', 'data', 'entities.ts')
    fs.mkdirSync(path.dirname(entitiesFile), { recursive: true })
    fs.writeFileSync(entitiesFile, 'export class SalesOrder { id!: string }\nexport class SalesLine { id!: string }\n')
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })
    const staleDirectory = path.join(resolver.getOutputDir(), 'entities', 'sales_line')
    expect(fs.existsSync(staleDirectory)).toBe(true)

    fs.writeFileSync(entitiesFile, 'export class SalesOrder { id!: string }\n')
    const result = await generateEntityIds({ resolver, quiet: true })

    expect(fs.existsSync(staleDirectory)).toBe(false)
    expect(result.filesWritten).toContain(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
    )
  })

  it('reports stale entity directory cleanup when every generated file is unchanged', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    const entitiesFile = path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'orders', 'data', 'entities.ts')
    fs.mkdirSync(path.dirname(entitiesFile), { recursive: true })
    fs.writeFileSync(entitiesFile, 'export class SalesOrder { id!: string }\n')
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const staleDirectory = path.join(resolver.getOutputDir(), 'entities', 'sales_line')
    fs.mkdirSync(staleDirectory, { recursive: true })
    fs.writeFileSync(path.join(staleDirectory, 'index.ts'), 'export const id = "id"\n')

    const result = await generateEntityIds({ resolver, quiet: true })

    expect(fs.existsSync(staleDirectory)).toBe(false)
    expect(result.filesWritten).toEqual([staleDirectory])
  })

  it('writes an inline entity fields registry without generated entity imports', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    const entitiesFile = path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'orders', 'data', 'entities.ts')
    fs.mkdirSync(path.dirname(entitiesFile), { recursive: true })
    fs.writeFileSync(
      entitiesFile,
      `export class SalesOrder {
  id!: string
  tenantId!: string
  totalGross!: number
}
`
    )

    const resolver = createMockResolver(tmpDir, [moduleEntry])
    const result = await generateEntityIds({ resolver, quiet: true })

    expect(result.errors).toEqual([])

    const registryPath = path.join(tmpDir, 'app', '.mercato', 'generated', 'entity-fields-registry.ts')
    const registry = fs.readFileSync(registryPath, 'utf8')

    expect(registry).toContain('"sales_order": {')
    expect(registry).toContain('"id": "id"')
    expect(registry).toContain('"tenant_id": "tenant_id"')
    expect(registry).toContain('"total_gross": "total_gross"')
    expect(registry).not.toContain("import * as sales_order from './entities/sales_order/index'")
  })

  it('preserves every generated entity output mtime when the output bytes are unchanged', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    const entitiesFile = path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'orders', 'data', 'entities.ts')
    fs.mkdirSync(path.dirname(entitiesFile), { recursive: true })
    fs.writeFileSync(entitiesFile, 'export class SalesOrder { id!: string; totalGross!: number }\n')

    const resolver = createMockResolver(tmpDir, [moduleEntry])
    const firstResult = await generateEntityIds({ resolver, quiet: true })
    const outputDir = resolver.getOutputDir()
    const generatedFiles = [
      path.join(outputDir, 'entities.ids.generated.ts'),
      path.join(outputDir, 'entity-fields-registry.ts'),
      path.join(outputDir, 'entities', 'sales_order', 'index.ts'),
    ]
    const oldTime = new Date(Date.now() - 60_000)
    for (const filePath of generatedFiles) {
      fs.utimesSync(filePath, oldTime, oldTime)
    }
    const mtimesBefore = new Map(
      generatedFiles.map((filePath) => [filePath, fs.statSync(filePath).mtimeMs]),
    )

    const secondResult = await generateEntityIds({ resolver, quiet: true })

    expect(firstResult.filesWritten).toEqual(expect.arrayContaining(generatedFiles))
    expect(secondResult.filesWritten).toEqual([])
    expect(secondResult.filesUnchanged).toEqual(expect.arrayContaining(generatedFiles))
    for (const filePath of generatedFiles) {
      expect(fs.statSync(filePath).mtimeMs).toBe(mtimesBefore.get(filePath))
    }
  })

  it('reuses package generated entity metadata in standalone mode', async () => {
    const moduleEntry: ModuleEntry = { id: 'directory', from: '@open-mercato/core' }
    const packageRoot = path.join(tmpDir, 'node_modules', '@open-mercato', 'core')
    const generatedRoot = path.join(packageRoot, 'dist', 'generated')
    const idsFile = path.join(generatedRoot, 'entities.ids.generated.js')
    const organizationFieldsFile = path.join(generatedRoot, 'entities', 'organization', 'index.js')
    const tenantFieldsFile = path.join(generatedRoot, 'entities', 'tenant', 'index.js')

    fs.mkdirSync(path.dirname(idsFile), { recursive: true })
    fs.mkdirSync(path.dirname(organizationFieldsFile), { recursive: true })
    fs.mkdirSync(path.dirname(tenantFieldsFile), { recursive: true })

    fs.writeFileSync(
      idsFile,
      `export const M = { "directory": "directory" }
export const E = {
  "directory": {
    "organization": "directory:organization",
    "tenant": "directory:tenant"
  }
}
`
    )
    fs.writeFileSync(
      organizationFieldsFile,
      `export const id = 'id'
export const name = 'name'
export const tenant = 'tenant'
`
    )
    fs.writeFileSync(
      tenantFieldsFile,
      `export const id = 'id'
export const name = 'name'
`
    )

    const distEntitiesFile = path.join(packageRoot, 'dist', 'modules', 'directory', 'data', 'entities.js')
    fs.mkdirSync(path.dirname(distEntitiesFile), { recursive: true })
    fs.writeFileSync(
      distEntitiesFile,
      `class Organization {}
class Tenant {}
export { Organization, Tenant }
`
    )

    const resolver = createStandaloneMockResolver(tmpDir, [moduleEntry])
    const result = await generateEntityIds({ resolver, quiet: true })

    expect(result.errors).toEqual([])

    const rootIdsPath = path.join(tmpDir, '.mercato', 'generated', 'entities.ids.generated.ts')
    const organizationPath = path.join(tmpDir, '.mercato', 'generated', 'entities', 'organization', 'index.ts')
    const packageOrganizationPath = path.join(generatedRoot, 'entities', 'organization', 'index.js')

    expect(fs.readFileSync(rootIdsPath, 'utf8')).toContain('"organization": "directory:organization"')
    expect(fs.readFileSync(organizationPath, 'utf8')).toContain('export const name = "name"')
    expect(fs.readFileSync(organizationPath, 'utf8')).toContain('export const tenant = "tenant"')
    expect(fs.readFileSync(packageOrganizationPath, 'utf8')).toContain("export const tenant = 'tenant'")
  })

  it('discovers directly exported entity classes', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export class Order {
  id!: string
  customerName!: string
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).toContain('"order": "orders:order"')
    expect(registry).toContain('"order": {')
    expect(registry).toContain('"customer_name": "customer_name"')
  })

  it('discovers named re-exports from sibling entity files', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export { Order } from './order.entity'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/order.entity.ts',
      `export class Order {
  id!: string
  customerName!: string
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).toContain('"order": "orders:order"')
    expect(registry).toContain('"order": {')
    expect(registry).toContain('"customer_name": "customer_name"')
  })

  it('uses exported alias names for aliased re-exports', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export { Order as PurchaseOrder } from './order.entity'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/order.entity.ts',
      `export class Order {
  id!: string
  totalGross!: number
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).toContain('"purchase_order": "orders:purchase_order"')
    expect(ids).not.toContain('"order": "orders:order"')
    expect(registry).toContain('"purchase_order": {')
    expect(registry).toContain('"total_gross": "total_gross"')
    expect(registry).not.toContain('"order": {')
  })

  it('follows export star barrels', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export * from './entities/index'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities/index.ts',
      `export * from './order.entity'
export * from './order-item.entity'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities/order.entity.ts',
      `export class Order {
  id!: string
}
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities/order-item.entity.ts',
      `export class OrderItem {
  id!: string
  quantity!: number
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).toContain('"order": "orders:order"')
    expect(ids).toContain('"order_item": "orders:order_item"')
    expect(registry).toContain('"order_item": {')
    expect(registry).toContain('"quantity": "quantity"')
  })

  it('discovers classes exposed through local named exports', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `class Order {
  id!: string
  status!: string
}

export { Order }
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).toContain('"order": "orders:order"')
    expect(registry).toContain('"order": {')
    expect(registry).toContain('"status": "status"')
  })

  it('follows nested re-export chains', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export { Order as PurchaseOrder } from './reexports/orders'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/reexports/orders.ts',
      `export { Order } from '../order.entity'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/order.entity.ts',
      `export class Order {
  id!: string
  tenantId!: string
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).toContain('"purchase_order": "orders:purchase_order"')
    expect(registry).toContain('"purchase_order": {')
    expect(registry).toContain('"tenant_id": "tenant_id"')
  })

  it('handles cyclic re-exports without hanging', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export * from './cycle-a'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/cycle-a.ts',
      `export * from './cycle-b'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/cycle-b.ts',
      `export * from './cycle-a'
export class OrderItem {
  id!: string
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).toContain('"order_item": "orders:order_item"')
    expect(registry).toContain('"order_item": {')
  })

  it('ignores type-only exports', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export type { TypeOnlyOrder } from './order.entity'
export { type InlineTypeOnly, Order } from './order.entity'
export type * from './more.entity'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/order.entity.ts',
      `export class TypeOnlyOrder {
  id!: string
}
export class InlineTypeOnly {
  id!: string
}
export class Order {
  id!: string
  customerName!: string
}
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/more.entity.ts',
      `export class MoreOrder {
  id!: string
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).toContain('"order": "orders:order"')
    expect(ids).not.toContain('type_only_order')
    expect(ids).not.toContain('inline_type_only')
    expect(ids).not.toContain('more_order')
    expect(registry).toContain('"customer_name": "customer_name"')
    expect(registry).not.toContain('"type_only_order"')
    expect(registry).not.toContain('"inline_type_only"')
    expect(registry).not.toContain('"more_order"')
  })

  it('generates entity ids and field registry entries for split entity files', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export { Order } from './order.entity'
export { OrderItem } from './order-item.entity'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/order.entity.ts',
      `export class Order {
  id!: string
  customerName!: string
}
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/order-item.entity.ts',
      `export class OrderItem {
  id!: string
  orderId!: string
  quantity!: number
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const outputDir = resolver.getOutputDir()
    const ids = fs.readFileSync(path.join(outputDir, 'entities.ids.generated.ts'), 'utf8')
    const registry = fs.readFileSync(path.join(outputDir, 'entity-fields-registry.ts'), 'utf8')
    const orderFields = fs.readFileSync(
      path.join(outputDir, 'entities', 'order', 'index.ts'),
      'utf8',
    )
    const orderItemFields = fs.readFileSync(
      path.join(outputDir, 'entities', 'order_item', 'index.ts'),
      'utf8',
    )

    expect(ids).toContain('"order": "orders:order"')
    expect(ids).toContain('"order_item": "orders:order_item"')
    expect(registry).toContain('"order": {')
    expect(registry).toContain('"order_item": {')
    expect(registry).toContain('"customer_name": "customer_name"')
    expect(registry).toContain('"order_id": "order_id"')
    expect(orderFields).toContain('export const customer_name = "customer_name"')
    expect(orderItemFields).toContain('export const quantity = "quantity"')
  })

  it('leaves installed package generated entity files untouched in standalone mode', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    const idsFile = writeFixtureFile(
      'node_modules/@open-mercato/core/generated/entities.ids.generated.ts',
      `export const M = { "orders": "orders" }
export const E = {
  "orders": {
    "order": "orders:order"
  }
}
`,
    )
    const fieldsFile = writeFixtureFile(
      'node_modules/@open-mercato/core/generated/entities/order/index.ts',
      `export const id = "id"
export const customerName = "customer_name"
`,
    )
    const pinnedTime = new Date('2026-01-01T00:00:00.000Z')
    fs.utimesSync(idsFile, pinnedTime, pinnedTime)
    fs.utimesSync(fieldsFile, pinnedTime, pinnedTime)
    const idsContent = fs.readFileSync(idsFile, 'utf8')
    const fieldsContent = fs.readFileSync(fieldsFile, 'utf8')

    const resolver = createStandaloneMockResolver(tmpDir, [moduleEntry])
    const result = await generateEntityIds({ resolver, quiet: true })

    expect(result.errors).toEqual([])
    expect(result.filesWritten).not.toContain(idsFile)
    expect(result.filesWritten).not.toContain(fieldsFile)
    expect(fs.readFileSync(idsFile, 'utf8')).toBe(idsContent)
    expect(fs.readFileSync(fieldsFile, 'utf8')).toBe(fieldsContent)
    expect(fs.statSync(idsFile).mtimeMs).toBe(pinnedTime.getTime())
    expect(fs.statSync(fieldsFile).mtimeMs).toBe(pinnedTime.getTime())
  })

  it('resolves cyclic star exports through aliases from both modules', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export { Order as PurchaseOrder } from './cycle-a'
export { Order as SalesOrder } from './cycle-b'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/cycle-a.ts',
      `export * from './cycle-b'
export class Order {
  id!: string
  totalGross!: number
}
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/cycle-b.ts',
      `export * from './cycle-a'
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).toContain('"purchase_order": "orders:purchase_order"')
    expect(ids).toContain('"sales_order": "orders:sales_order"')
    expect(registry).toContain('"purchase_order": {')
    expect(registry).toContain('"sales_order": {')
    expect(registry.match(/"total_gross": "total_gross"/g)).toHaveLength(2)
  })

  it('prefers a later explicit class export over star exports', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export * from './star.entity'
export class Order {
  id!: string
  customerName!: string
}
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/star.entity.ts',
      `export class Order {
  id!: string
  legacyCode!: string
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(registry).toContain('"customer_name": "customer_name"')
    expect(registry).not.toContain('"legacy_code": "legacy_code"')
  })

  it('omits ambiguous competing star exports', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export * from './a.entity'
export * from './b.entity'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/a.entity.ts',
      `export class Order {
  id!: string
  customerName!: string
}
export class Customer {
  id!: string
}
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/b.entity.ts',
      `export class Order {
  id!: string
  legacyCode!: string
}
export class OrderItem {
  id!: string
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).toContain('"customer": "orders:customer"')
    expect(ids).toContain('"order_item": "orders:order_item"')
    expect(ids).not.toContain('"order": "orders:order"')
    expect(registry).not.toContain('"order": {')
    expect(registry).not.toContain('"legacy_code": "legacy_code"')
  })

  it('deduplicates duplicate star exports reaching the same binding', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export * from './a'
export * from './b'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/a.ts',
      `export * from './order.entity'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/b.ts',
      `export { Order } from './order.entity'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/order.entity.ts',
      `export class Order {
  id!: string
  customerName!: string
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).toContain('"order": "orders:order"')
    expect(registry).toContain('"order": {')
    expect(registry).toContain('"customer_name": "customer_name"')
  })

  it('resolves a local named export declared before its class', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export { Order }

class Order {
  id!: string
  status!: string
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).toContain('"order": "orders:order"')
    expect(registry).toContain('"status": "status"')
  })

  it('resolves a local named export declared before its local import', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export { Entity as EntityAlias }

import { Entity } from './entity'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entity.ts',
      `export class Entity {
  id!: string
  displayName!: string
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).toContain('"entity_alias": "orders:entity_alias"')
    expect(registry).toContain('"entity_alias": {')
    expect(registry).toContain('"display_name": "display_name"')
  })

  it('excludes default class exports from star exports', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export * from './default-order'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/default-order.ts',
      `export default class Order {
  id!: string
  customerName!: string
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).not.toContain('"order": "orders:order"')
    expect(registry).not.toContain('"order": {')
  })

  it('resolves explicitly aliased default exports', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export { default as PurchaseOrder } from './order'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/order.ts',
      `export default class Order {
  id!: string
  totalGross!: number
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).toContain('"purchase_order": "orders:purchase_order"')
    expect(registry).toContain('"purchase_order": {')
    expect(registry).toContain('"total_gross": "total_gross"')
  })

  it('preserves direct-entry naming for a default exported class', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export default class Order {
  id!: string
  customerName!: string
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).toContain('"order": "orders:order"')
    expect(registry).toContain('"order": {')
    expect(registry).toContain('"customer_name": "customer_name"')
  })

  it('resolves explicit .ts and .tsx module extensions', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export { Order } from './order.entity.ts'
export { OrderItem } from './order-item.entity.tsx'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/order.entity.ts',
      `export class Order {
  id!: string
}
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/order-item.entity.tsx',
      `export class OrderItem {
  id!: string
  quantity!: number
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).toContain('"order": "orders:order"')
    expect(ids).toContain('"order_item": "orders:order_item"')
    expect(registry).toContain('"quantity": "quantity"')
  })

  it('maps .js module specifiers back to TypeScript source files', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export { Order } from './order.entity.js'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/order.entity.ts',
      `export class Order {
  id!: string
  customerName!: string
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).toContain('"order": "orders:order"')
    expect(registry).toContain('"customer_name": "customer_name"')
  })

  it('resolves implicit directory index modules', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export { Order } from './models'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/models/index.ts',
      `export class Order {
  id!: string
  status!: string
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).toContain('"order": "orders:order"')
    expect(registry).toContain('"status": "status"')
  })

  it('ignores non-relative external specifiers', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export { ExternalOrder } from '@acme/orders'
export * from '@acme/orders'
import { ExternalItem } from '@acme/orders'
export { ExternalItem }
export { Order } from './order.entity'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/order.entity.ts',
      `export class Order {
  id!: string
  customerName!: string
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).toContain('"order": "orders:order"')
    expect(ids).not.toContain('external_order')
    expect(ids).not.toContain('external_item')
    expect(registry).not.toContain('"external_order"')
    expect(registry).not.toContain('"external_item"')
  })

  it('ignores type-only imports re-exported as local names', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `import type { TypeOnlyOrder } from './order.entity'
import { type InlineTypeOnly, Order } from './order.entity'
export { TypeOnlyOrder, InlineTypeOnly, Order }
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/order.entity.ts',
      `export class TypeOnlyOrder {
  id!: string
}
export class InlineTypeOnly {
  id!: string
}
export class Order {
  id!: string
  customerName!: string
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).toContain('"order": "orders:order"')
    expect(ids).not.toContain('type_only_order')
    expect(ids).not.toContain('inline_type_only')
    expect(registry).toContain('"customer_name": "customer_name"')
    expect(registry).not.toContain('"type_only_order"')
    expect(registry).not.toContain('"inline_type_only"')
  })

  it('shadows star exports with external named exports and namespace exports', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export * from './local'
export { ExternalOrder as Order } from '@acme/orders'
export * as Customer from './customer-namespace'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/local.ts',
      `export class Order {
  id!: string
  localOnly!: string
}
export class Customer {
  id!: string
  localCustomer!: string
}
export class Invoice {
  id!: string
  invoiceNumber!: string
}
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/customer-namespace.ts',
      `export class Customer {
  id!: string
  namespaceOnly!: string
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).toContain('"invoice": "orders:invoice"')
    expect(ids).not.toContain('"order": "orders:order"')
    expect(ids).not.toContain('"customer": "orders:customer"')
    expect(registry).toContain('"invoice": {')
    expect(registry).toContain('"invoice_number": "invoice_number"')
    expect(registry).not.toContain('"order": {')
    expect(registry).not.toContain('"customer": {')
    expect(registry).not.toContain('"local_only": "local_only"')
    expect(registry).not.toContain('"local_customer": "local_customer"')
  })

  it('treats class and non-class star exports under the same name as ambiguous', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export * from './a.entity'
export * from './b.entity'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/a.entity.ts',
      `export class Order {
  id!: string
  customerName!: string
}
export class Invoice {
  id!: string
  invoiceNumber!: string
}
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/b.entity.ts',
      `export const Order = { legacy: true }
const Invoice = { legacy: true }
export { Invoice }
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).not.toContain('"order": "orders:order"')
    expect(ids).not.toContain('"invoice": "orders:invoice"')
    expect(registry).not.toContain('"order": {')
    expect(registry).not.toContain('"invoice": {')
    expect(registry).not.toContain('"customer_name": "customer_name"')
    expect(registry).not.toContain('"invoice_number": "invoice_number"')
  })

  it('resolves an anonymously default exported class re-exported as an alias', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export { default as Order } from './order'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/order.ts',
      `export default class {
  id!: string
  customerName!: string
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )
    const orderFields = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities', 'order', 'index.ts'),
      'utf8',
    )

    expect(ids).toContain('"order": "orders:order"')
    expect(registry).toContain('"order": {')
    expect(registry).toContain('"customer_name": "customer_name"')
    expect(orderFields).toContain('export const customer_name = "customer_name"')
  })

  it('registers destructured exported variables as non-entity runtime bindings', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export * from './a'
export const { SourceOrder: Order, OrderItem: { Customer } = {}, ...Invoice } = values
export const [Shipment = values, ...Payment] = values
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/a.ts',
      `export class Order {
  id!: string
  customerName!: string
}
export class OrderItem {
  id!: string
  quantity!: number
}
export class Customer {
  id!: string
  displayName!: string
}
export class Invoice {
  id!: string
  invoiceNumber!: string
}
export class Shipment {
  id!: string
  trackingCode!: string
}
export class Payment {
  id!: string
  amount!: number
}
export class Unaffected {
  id!: string
  status!: string
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).toContain('"unaffected": "orders:unaffected"')
    expect(ids).toContain('"order_item": "orders:order_item"')
    for (const entity of ['order', 'customer', 'invoice', 'shipment', 'payment']) {
      expect(ids).not.toContain(`"${entity}": "orders:${entity}"`)
      expect(registry).not.toContain(`"${entity}": {`)
    }
    expect(registry).not.toContain('"customer_name": "customer_name"')
    expect(registry).not.toContain('"invoice_number": "invoice_number"')
    expect(registry).not.toContain('"tracking_code": "tracking_code"')
  })

  it('lets an exported runtime namespace shadow a star-exported class', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export * from './a'
export namespace Order { export const status = 1 }
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/a.ts',
      `export class Order { id!: string; customerName!: string }
export class Unrelated { id!: string; notes!: string }
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })
    const ids = fs.readFileSync(path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'), 'utf8')
    const registry = fs.readFileSync(path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'), 'utf8')
    expect(ids).toContain('"unrelated": "orders:unrelated"')
    expect(ids).not.toContain('"order": "orders:order"')
    expect(registry).not.toContain('"customer_name": "customer_name"')
  })

  it('keeps star-exported classes when namespaces are erased at runtime', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export * from './a'
export namespace Order { export type Status = string }
export namespace Customer { export namespace Details { export interface Info { id: string } } }
export declare namespace Invoice { const status: number }
namespace Shipment { export type State = string }
export { Shipment }
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/a.ts',
      `export class Order { id!: string }
export class Customer { id!: string }
export class Invoice { id!: string }
export class Shipment { id!: string }
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })
    const ids = fs.readFileSync(path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'), 'utf8')
    for (const entity of ['order', 'customer', 'invoice', 'shipment']) {
      expect(ids).toContain(`"${entity}": "orders:${entity}"`)
    }
  })

  it('registers local namespace imports as non-entity runtime bindings', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@open-mercato/core' }
    writeFixtureFile(
      'packages/core/src/modules/orders/data/entities.ts',
      `export * from './a'
export { Report }
import * as Report from './values'
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/a.ts',
      `export class Report {
  id!: string
  reportName!: string
}
export class Unrelated {
  id!: string
  notes!: string
}
`,
    )
    writeFixtureFile(
      'packages/core/src/modules/orders/data/values.ts',
      `export class Hidden {
  id!: string
  secret!: string
}
`,
    )
    const resolver = createMockResolver(tmpDir, [moduleEntry])
    await generateEntityIds({ resolver, quiet: true })

    const ids = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entities.ids.generated.ts'),
      'utf8',
    )
    const registry = fs.readFileSync(
      path.join(resolver.getOutputDir(), 'entity-fields-registry.ts'),
      'utf8',
    )

    expect(ids).toContain('"unrelated": "orders:unrelated"')
    expect(ids).not.toContain('"report": "orders:report"')
    expect(ids).not.toContain('"hidden": "orders:hidden"')
    expect(registry).not.toContain('"report": {')
    expect(registry).not.toContain('"hidden": {')
    expect(registry).not.toContain('"report_name": "report_name"')
    expect(registry).not.toContain('"secret": "secret"')
  })
})
