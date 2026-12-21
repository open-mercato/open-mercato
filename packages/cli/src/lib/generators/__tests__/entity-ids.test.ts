import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ModuleEntry, PackageResolver } from '../../resolver'
import { generateEntityIds } from '../entity-ids'

let tmpDir: string

function createTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'entity-ids-test-'))
}

type TreeSnapshotEntry =
  | { type: 'directory'; mode: number }
  | { type: 'file'; mode: number; contents: string }
  | { type: 'symlink'; mode: number; target: string }
  | { type: 'other'; mode: number }

function snapshotTree(root: string): Record<string, TreeSnapshotEntry> {
  const snapshot: Record<string, TreeSnapshotEntry> = {}
  if (!fs.existsSync(root)) return snapshot

  function visit(current: string, relative: string): void {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const entryPath = path.join(current, entry.name)
      const relativePath = relative ? path.join(relative, entry.name) : entry.name
      const stats = fs.lstatSync(entryPath)
      const mode = stats.mode & 0o7777
      if (stats.isSymbolicLink()) {
        snapshot[relativePath] = {
          type: 'symlink',
          mode,
          target: fs.readlinkSync(entryPath),
        }
      } else if (stats.isDirectory()) {
        snapshot[relativePath] = { type: 'directory', mode }
        visit(entryPath, relativePath)
      } else if (stats.isFile()) {
        snapshot[relativePath] = {
          type: 'file',
          mode,
          contents: fs.readFileSync(entryPath, 'utf8'),
        }
      } else {
        snapshot[relativePath] = { type: 'other', mode }
      }
    }
  }

  visit(root, '')
  return snapshot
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

function createAcmeStandaloneMockResolver(
  tmpRoot: string,
  enabled: ModuleEntry[],
  packageName = '@acme/orders',
): PackageResolver {
  const outputDir = path.join(tmpRoot, '.mercato', 'generated')
  const packageRoot = path.join(tmpRoot, 'node_modules', ...packageName.split('/'))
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
      pkgBase: path.join(packageRoot, 'dist', 'modules', entry.id),
    }),
    getModuleImportBase: (entry: ModuleEntry) => ({
      appBase: `@/modules/${entry.id}`,
      pkgBase: `${packageName}/modules/${entry.id}`,
    }),
    getPackageOutputDir: (name: string) =>
      name === '@app' ? outputDir : path.join(packageRoot, 'generated'),
    getPackageRoot: (from?: string) => (from === '@app' ? tmpRoot : packageRoot),
    isWorkspacePackage: () => false,
  }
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

  it('does not write generated output into installed packages in a mixed workspace', async () => {
    const installedRoot = path.join(tmpDir, 'node_modules', '@open-mercato', 'core')
    const installedGeneratedRoot = path.join(installedRoot, 'dist', 'generated')
    const installedIdsFile = path.join(installedGeneratedRoot, 'entities.ids.generated.js')
    const installedOrganizationFile = path.join(installedGeneratedRoot, 'entities', 'organization', 'index.js')
    fs.mkdirSync(path.dirname(installedIdsFile), { recursive: true })
    fs.mkdirSync(path.dirname(installedOrganizationFile), { recursive: true })
    fs.writeFileSync(path.join(installedRoot, 'package.json'), JSON.stringify({ name: '@open-mercato/core', version: '0.0.0' }))
    fs.writeFileSync(
      installedIdsFile,
      'const M = { "directory": "directory" }, E = { "directory": { "organization": "directory:organization" } };\nexport { M, E }\n',
    )
    fs.writeFileSync(
      installedOrganizationFile,
      'const id = "id", name = "name", tenant = "tenant";\nexport { id, name, tenant }\n',
    )
    const installedModulesDir = path.join(installedRoot, 'dist', 'modules')
    fs.mkdirSync(path.join(installedModulesDir, 'directory'), { recursive: true })
    fs.writeFileSync(path.join(installedModulesDir, 'directory', 'index.js'), '')
    const installedBefore = snapshotTree(installedRoot)

    const workspacePackageRoot = path.join(tmpDir, 'packages', 'orders')
    const workspaceModulesDir = path.join(workspacePackageRoot, 'src', 'modules')
    const workspaceEntitiesFile = path.join(workspaceModulesDir, 'orders', 'data', 'entities.ts')
    fs.mkdirSync(path.dirname(workspaceEntitiesFile), { recursive: true })
    fs.writeFileSync(workspaceEntitiesFile, 'export class SalesOrder { id!: string\n totalGross!: number\n}\n')
    fs.writeFileSync(path.join(workspacePackageRoot, 'package.json'), JSON.stringify({ name: '@acme/orders', version: '1.0.0' }))

    const outputDir = path.join(tmpDir, 'app', '.mercato', 'generated')
    fs.mkdirSync(outputDir, { recursive: true })
    const resolver: PackageResolver = {
      isMonorepo: () => true,
      getRootDir: () => tmpDir,
      getAppDir: () => path.join(tmpDir, 'app'),
      getOutputDir: () => outputDir,
      getModulesConfigPath: () => path.join(tmpDir, 'app', 'src', 'modules.ts'),
      discoverPackages: () => [],
      loadEnabledModules: () => [
        { id: 'directory', from: '@open-mercato/core' },
        { id: 'orders', from: '@acme/orders' },
      ],
      getModulePaths: (entry: ModuleEntry) => ({
        appBase: path.join(tmpDir, 'app', 'src', 'modules', entry.id),
        pkgBase: entry.from === '@open-mercato/core'
          ? path.join(installedModulesDir, entry.id)
          : path.join(workspaceModulesDir, entry.id),
      }),
      getModuleImportBase: (entry: ModuleEntry) => ({
        appBase: `@/modules/${entry.id}`,
        pkgBase: `${entry.from || '@open-mercato/core'}/modules/${entry.id}`,
      }),
      getPackageOutputDir: (packageName: string) => packageName === '@app'
        ? outputDir
        : packageName === '@open-mercato/core'
          ? path.join(installedRoot, 'generated')
          : path.join(workspacePackageRoot, 'generated'),
      getPackageRoot: (from?: string) => from === '@open-mercato/core' ? installedRoot : workspacePackageRoot,
      isWorkspacePackage: (packageName: string) => packageName === '@acme/orders',
    }

    const result = await generateEntityIds({ resolver, quiet: true })

    expect(result.errors).toEqual([])
    expect(snapshotTree(installedRoot)).toEqual(installedBefore)
    const consolidated = fs.readFileSync(path.join(outputDir, 'entities.ids.generated.ts'), 'utf8')
    expect(consolidated).toContain('"organization": "directory:organization"')
    expect(consolidated).toContain('"sales_order": "orders:sales_order"')
    expect(fs.readFileSync(
      path.join(workspacePackageRoot, 'generated', 'entities.ids.generated.ts'),
      'utf8',
    )).toContain('"sales_order": "orders:sales_order"')
  })

  it('uses populated dist generated metadata when the source placeholder is empty', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@acme/orders' }
    const packageRoot = path.join(tmpDir, 'node_modules', '@acme', 'orders')
    const sourceGeneratedRoot = path.join(packageRoot, 'generated')
    const distGeneratedRoot = path.join(packageRoot, 'dist', 'generated')
    const sourceIdsFile = path.join(sourceGeneratedRoot, 'entities.ids.generated.ts')
    const distIdsFile = path.join(distGeneratedRoot, 'entities.ids.generated.js')
    const orderFieldsFile = path.join(distGeneratedRoot, 'entities', 'order', 'index.js')
    const orderItemFieldsFile = path.join(distGeneratedRoot, 'entities', 'order_item', 'index.js')

    fs.mkdirSync(path.dirname(sourceIdsFile), { recursive: true })
    fs.mkdirSync(path.dirname(distIdsFile), { recursive: true })
    fs.mkdirSync(path.dirname(orderFieldsFile), { recursive: true })
    fs.mkdirSync(path.dirname(orderItemFieldsFile), { recursive: true })
    fs.writeFileSync(sourceIdsFile, '')
    fs.writeFileSync(
      distIdsFile,
      `export const E = {
  "orders": {
    "order": "orders:order",
    "order_item": "orders:order_item"
  }
}
`,
    )
    fs.writeFileSync(
      orderFieldsFile,
      `export const id = 'id'
export const totalGross = 'total_gross'
`,
    )
    fs.writeFileSync(
      orderItemFieldsFile,
      `export const id = 'id'
export const name = 'name'
`,
    )
    const packageBefore = snapshotTree(packageRoot)

    const resolver = createAcmeStandaloneMockResolver(tmpDir, [moduleEntry])
    const result = await generateEntityIds({ resolver, quiet: true })

    expect(result.errors).toEqual([])
    const outputDir = resolver.getOutputDir()
    const consolidated = fs.readFileSync(path.join(outputDir, 'entities.ids.generated.ts'), 'utf8')
    expect(consolidated).toContain('"order": "orders:order"')
    expect(consolidated).toContain('"order_item": "orders:order_item"')
    const registry = fs.readFileSync(path.join(outputDir, 'entity-fields-registry.ts'), 'utf8')
    expect(registry).toContain('"order": {')
    expect(registry).toContain('"total_gross": "total_gross"')
    expect(registry).toContain('"order_item": {')
    expect(registry).toContain('"name": "name"')
    expect(snapshotTree(packageRoot)).toEqual(packageBefore)
  })

  it('prefers populated dist generated metadata over populated source metadata', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@acme/orders' }
    const packageRoot = path.join(tmpDir, 'node_modules', '@acme', 'orders')
    const sourceGeneratedRoot = path.join(packageRoot, 'generated')
    const distGeneratedRoot = path.join(packageRoot, 'dist', 'generated')
    const sourceIdsFile = path.join(sourceGeneratedRoot, 'entities.ids.generated.ts')
    const sourceOrderFieldsFile = path.join(sourceGeneratedRoot, 'entities', 'source_order', 'index.ts')
    const distIdsFile = path.join(distGeneratedRoot, 'entities.ids.generated.js')
    const distOrderFieldsFile = path.join(distGeneratedRoot, 'entities', 'order', 'index.js')

    fs.mkdirSync(path.dirname(sourceIdsFile), { recursive: true })
    fs.mkdirSync(path.dirname(sourceOrderFieldsFile), { recursive: true })
    fs.mkdirSync(path.dirname(distIdsFile), { recursive: true })
    fs.mkdirSync(path.dirname(distOrderFieldsFile), { recursive: true })
    fs.writeFileSync(
      sourceIdsFile,
      `export const E = {
  "orders": {
    "source_order": "orders:source_order"
  }
}
`,
    )
    fs.writeFileSync(sourceOrderFieldsFile, "export const sourceField = 'source_field'\n")
    fs.writeFileSync(
      distIdsFile,
      `export const E = {
  "orders": {
    "order": "orders:order",
    "order_item": "orders:order_item"
  }
}
`,
    )
    fs.writeFileSync(distOrderFieldsFile, "export const distField = 'dist_field'\n")
    const packageBefore = snapshotTree(packageRoot)

    const resolver = createAcmeStandaloneMockResolver(tmpDir, [moduleEntry])
    const result = await generateEntityIds({ resolver, quiet: true })

    expect(result.errors).toEqual([])
    const outputDir = resolver.getOutputDir()
    const consolidated = fs.readFileSync(path.join(outputDir, 'entities.ids.generated.ts'), 'utf8')
    expect(consolidated).toContain('"order": "orders:order"')
    expect(consolidated).toContain('"order_item": "orders:order_item"')
    expect(consolidated).not.toContain('source_order')
    const registry = fs.readFileSync(path.join(outputDir, 'entity-fields-registry.ts'), 'utf8')
    expect(registry).toContain('"dist_field": "dist_field"')
    expect(registry).not.toContain('source_field')
    expect(snapshotTree(packageRoot)).toEqual(packageBefore)
  })

  it('rejects truncated dist ids metadata and falls back to valid dist js metadata', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@acme/orders' }
    const packageRoot = path.join(tmpDir, 'node_modules', '@acme', 'orders')
    const distGeneratedRoot = path.join(packageRoot, 'dist', 'generated')
    const truncatedIdsFile = path.join(distGeneratedRoot, 'entities.ids.generated.ts')
    const validIdsFile = path.join(distGeneratedRoot, 'entities.ids.generated.js')
    const fieldsFile = path.join(distGeneratedRoot, 'entities', 'order', 'index.js')

    fs.mkdirSync(path.dirname(truncatedIdsFile), { recursive: true })
    fs.mkdirSync(path.dirname(validIdsFile), { recursive: true })
    fs.mkdirSync(path.dirname(fieldsFile), { recursive: true })
    fs.mkdirSync(path.join(packageRoot, 'empty-dir'), { recursive: true })
    fs.writeFileSync(truncatedIdsFile, 'export const E = { "orders": { "stale": "orders:stale"')
    fs.writeFileSync(validIdsFile, 'export const E = { "orders": { "order": "orders:order" } }\n')
    fs.writeFileSync(fieldsFile, "export const id = 'id'\nexport const totalGross = 'total_gross'\n")
    fs.symlinkSync(
      path.join('dist', 'generated', 'entities.ids.generated.js'),
      path.join(packageRoot, 'current-ids.js'),
    )
    const packageBefore = snapshotTree(packageRoot)

    const resolver = createAcmeStandaloneMockResolver(tmpDir, [moduleEntry])
    const result = await generateEntityIds({ resolver, quiet: true })

    expect(result.errors).toEqual([])
    const outputDir = resolver.getOutputDir()
    const consolidated = fs.readFileSync(path.join(outputDir, 'entities.ids.generated.ts'), 'utf8')
    expect(consolidated).toContain('"order": "orders:order"')
    expect(consolidated).not.toContain('stale')
    const registry = fs.readFileSync(path.join(outputDir, 'entity-fields-registry.ts'), 'utf8')
    expect(registry).toContain('"total_gross": "total_gross"')
    expect(snapshotTree(packageRoot)).toEqual(packageBefore)
  })

  it('falls back to source metadata when dist only contains another module', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@acme/orders' }
    const packageRoot = path.join(tmpDir, 'node_modules', '@acme', 'orders')
    const sourceGeneratedRoot = path.join(packageRoot, 'generated')
    const distGeneratedRoot = path.join(packageRoot, 'dist', 'generated')
    const distIdsFile = path.join(distGeneratedRoot, 'entities.ids.generated.ts')
    const distOrderFieldsFile = path.join(distGeneratedRoot, 'entities', 'order', 'index.js')
    const sourceIdsFile = path.join(sourceGeneratedRoot, 'entities.ids.generated.ts')
    const sourceOrderFieldsFile = path.join(sourceGeneratedRoot, 'entities', 'order', 'index.ts')
    const sourceOrderItemFieldsFile = path.join(sourceGeneratedRoot, 'entities', 'order_item', 'index.ts')

    fs.mkdirSync(path.dirname(distIdsFile), { recursive: true })
    fs.mkdirSync(path.dirname(distOrderFieldsFile), { recursive: true })
    fs.mkdirSync(path.dirname(sourceIdsFile), { recursive: true })
    fs.mkdirSync(path.dirname(sourceOrderFieldsFile), { recursive: true })
    fs.mkdirSync(path.dirname(sourceOrderItemFieldsFile), { recursive: true })
    fs.writeFileSync(distIdsFile, 'export const E = { "shipments": { "shipment": "shipments:shipment" } }\n')
    fs.writeFileSync(distOrderFieldsFile, "export const distField = 'dist_field'\n")
    fs.writeFileSync(
      sourceIdsFile,
      `export const E = {
  "orders": {
    "order": "orders:order",
    "order_item": "orders:order_item"
  }
}
`,
    )
    fs.writeFileSync(sourceOrderFieldsFile, "export const sourceField = 'source_field'\n")
    fs.writeFileSync(sourceOrderItemFieldsFile, "export const itemField = 'item_field'\n")
    const packageBefore = snapshotTree(packageRoot)

    const resolver = createAcmeStandaloneMockResolver(tmpDir, [moduleEntry])
    const result = await generateEntityIds({ resolver, quiet: true })

    expect(result.errors).toEqual([])
    const outputDir = resolver.getOutputDir()
    const consolidated = fs.readFileSync(path.join(outputDir, 'entities.ids.generated.ts'), 'utf8')
    expect(consolidated).toContain('"order": "orders:order"')
    expect(consolidated).toContain('"order_item": "orders:order_item"')
    expect(consolidated).not.toContain('shipment')
    const registry = fs.readFileSync(path.join(outputDir, 'entity-fields-registry.ts'), 'utf8')
    expect(registry).toContain('"source_field": "source_field"')
    expect(registry).toContain('"item_field": "item_field"')
    expect(registry).not.toContain('dist_field')
    expect(snapshotTree(packageRoot)).toEqual(packageBefore)
  })

  it('does not borrow entity fields from the fallback root when the selected root lacks field files', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@acme/orders' }
    const packageRoot = path.join(tmpDir, 'node_modules', '@acme', 'orders')
    const sourceGeneratedRoot = path.join(packageRoot, 'generated')
    const distGeneratedRoot = path.join(packageRoot, 'dist', 'generated')
    const distIdsFile = path.join(distGeneratedRoot, 'entities.ids.generated.js')
    const sourceIdsFile = path.join(sourceGeneratedRoot, 'entities.ids.generated.ts')
    const sourceOrderFieldsFile = path.join(sourceGeneratedRoot, 'entities', 'order', 'index.ts')

    fs.mkdirSync(path.dirname(distIdsFile), { recursive: true })
    fs.mkdirSync(path.dirname(sourceIdsFile), { recursive: true })
    fs.mkdirSync(path.dirname(sourceOrderFieldsFile), { recursive: true })
    fs.writeFileSync(distIdsFile, 'export const E = { "orders": { "order": "orders:order" } }\n')
    fs.writeFileSync(
      sourceIdsFile,
      `export const E = {
  "orders": {
    "order": "orders:order",
    "source_order": "orders:source_order"
  }
}
`,
    )
    fs.writeFileSync(sourceOrderFieldsFile, "export const fallbackField = 'fallback_field'\n")
    const packageBefore = snapshotTree(packageRoot)

    const resolver = createAcmeStandaloneMockResolver(tmpDir, [moduleEntry])
    const result = await generateEntityIds({ resolver, quiet: true })

    expect(result.errors).toEqual([])
    const outputDir = resolver.getOutputDir()
    const consolidated = fs.readFileSync(path.join(outputDir, 'entities.ids.generated.ts'), 'utf8')
    expect(consolidated).toContain('"order": "orders:order"')
    expect(consolidated).not.toContain('source_order')
    const registry = fs.readFileSync(path.join(outputDir, 'entity-fields-registry.ts'), 'utf8')
    expect(registry).toMatch(/"order":\s*\{\s*\}/)
    expect(registry).not.toContain('fallback_field')
    expect(snapshotTree(packageRoot)).toEqual(packageBefore)
  })

  it('falls back to valid index.js fields when same-root index.ts is malformed', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@acme/orders' }
    const packageRoot = path.join(tmpDir, 'node_modules', '@acme', 'orders')
    const distGeneratedRoot = path.join(packageRoot, 'dist', 'generated')
    const idsFile = path.join(distGeneratedRoot, 'entities.ids.generated.js')
    const malformedTsFile = path.join(distGeneratedRoot, 'entities', 'order', 'index.ts')
    const validJsFile = path.join(distGeneratedRoot, 'entities', 'order', 'index.js')

    fs.mkdirSync(path.dirname(idsFile), { recursive: true })
    fs.mkdirSync(path.dirname(malformedTsFile), { recursive: true })
    fs.mkdirSync(path.dirname(validJsFile), { recursive: true })
    fs.writeFileSync(idsFile, 'export const E = { "orders": { "order": "orders:order" } }\n')
    fs.writeFileSync(malformedTsFile, "export const id = 'id'\nexport const broken = {\n")
    fs.writeFileSync(
      validJsFile,
      `export const id = 'id'
export const name = 'name'
`,
    )
    const packageBefore = snapshotTree(packageRoot)

    const resolver = createAcmeStandaloneMockResolver(tmpDir, [moduleEntry])
    const result = await generateEntityIds({ resolver, quiet: true })

    expect(result.errors).toEqual([])
    const outputDir = resolver.getOutputDir()
    const consolidated = fs.readFileSync(path.join(outputDir, 'entities.ids.generated.ts'), 'utf8')
    expect(consolidated).toContain('"order": "orders:order"')
    const registry = fs.readFileSync(path.join(outputDir, 'entity-fields-registry.ts'), 'utf8')
    expect(registry).toContain('"id": "id"')
    expect(registry).toContain('"name": "name"')
    expect(snapshotTree(packageRoot)).toEqual(packageBefore)
  })

  it('preserves a valid empty index.ts field list instead of falling back to index.js', async () => {
    const moduleEntry: ModuleEntry = { id: 'orders', from: '@acme/orders' }
    const packageRoot = path.join(tmpDir, 'node_modules', '@acme', 'orders')
    const distGeneratedRoot = path.join(packageRoot, 'dist', 'generated')
    const idsFile = path.join(distGeneratedRoot, 'entities.ids.generated.js')
    const emptyTsFile = path.join(distGeneratedRoot, 'entities', 'order', 'index.ts')
    const validJsFile = path.join(distGeneratedRoot, 'entities', 'order', 'index.js')

    fs.mkdirSync(path.dirname(idsFile), { recursive: true })
    fs.mkdirSync(path.dirname(emptyTsFile), { recursive: true })
    fs.mkdirSync(path.dirname(validJsFile), { recursive: true })
    fs.writeFileSync(idsFile, 'export const E = { "orders": { "order": "orders:order" } }\n')
    fs.writeFileSync(emptyTsFile, '')
    fs.writeFileSync(validJsFile, "export const jsOnly = 'js_only'\n")
    const packageBefore = snapshotTree(packageRoot)

    const resolver = createAcmeStandaloneMockResolver(tmpDir, [moduleEntry])
    const result = await generateEntityIds({ resolver, quiet: true })

    expect(result.errors).toEqual([])
    const outputDir = resolver.getOutputDir()
    const registry = fs.readFileSync(path.join(outputDir, 'entity-fields-registry.ts'), 'utf8')
    expect(registry).toMatch(/"order":\s*\{\s*\}/)
    expect(registry).not.toContain('js_only')
    expect(snapshotTree(packageRoot)).toEqual(packageBefore)
  })
})
