import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ModuleEntry, PackageResolver } from '../../resolver'
import { generateEntityIds } from '../entity-ids'

let tmpDir: string

function createTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'entity-ids-test-'))
}

function snapshotTree(root: string): Record<string, string> {
  if (!fs.existsSync(root)) return {}
  const snapshot: Record<string, string> = {}
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const entryPath = path.join(root, entry.name)
    if (entry.isDirectory()) {
      for (const [relativePath, contents] of Object.entries(snapshotTree(entryPath))) {
        snapshot[path.join(entry.name, relativePath)] = contents
      }
    } else if (entry.isFile()) {
      snapshot[entry.name] = fs.readFileSync(entryPath, 'utf8')
    }
  }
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
})
