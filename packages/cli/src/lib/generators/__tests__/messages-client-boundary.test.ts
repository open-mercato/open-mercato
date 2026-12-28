import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ModuleEntry, PackageResolver } from '../../resolver'
import { generateModuleRegistry } from '../module-registry'

describe('messages.client.generated.ts isomorphic message-objects boundary', () => {
  let tmpDir: string
  let outputDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'messages-client-boundary-'))
    outputDir = path.join(tmpDir, 'app', '.mercato', 'generated')
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  function touchFile(filePath: string, content: string): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, content, 'utf8')
  }

  function pkgModulePath(modId: string, ...segments: string[]): string {
    return path.join(tmpDir, 'packages', 'core', 'src', 'modules', modId, ...segments)
  }

  function createMockResolver(enabled: ModuleEntry[]): PackageResolver {
    return {
      isMonorepo: () => true,
      getRootDir: () => tmpDir,
      getAppDir: () => path.join(tmpDir, 'app'),
      getOutputDir: () => outputDir,
      getModulesConfigPath: () => path.join(tmpDir, 'app', 'src', 'modules.ts'),
      discoverPackages: () => [],
      loadEnabledModules: () => enabled,
      getModulePaths: (entry: ModuleEntry) => ({
        appBase: path.join(tmpDir, 'app', 'src', 'modules', entry.id),
        pkgBase: path.join(tmpDir, 'packages', 'core', 'src', 'modules', entry.id),
      }),
      getModuleImportBase: (entry: ModuleEntry) => ({
        appBase: `@/modules/${entry.id}`,
        pkgBase: `${entry.from}/modules/${entry.id}`,
      }),
      getPackageOutputDir: () => path.join(tmpDir, 'packages', 'core', 'generated'),
      getPackageRoot: () => path.join(tmpDir, 'packages', 'core'),
    } as unknown as PackageResolver
  }

  it('uses the browser preview for a module extracted into its own package', async () => {
    touchFile(pkgModulePath('inbox_ops', 'index.ts'), "export const metadata = { title: 'Inbox' }")
    touchFile(pkgModulePath('inbox_ops', 'message-objects.ts'), 'export const messageObjectTypes = []')
    touchFile(pkgModulePath('inbox_ops', 'message-objects.client.ts'), "'use client'\nexport const messageObjectTypes = []")
    await generateModuleRegistry({
      resolver: createMockResolver([{ id: 'inbox_ops', from: '@open-mercato/inbox-ops' }]),
      quiet: true,
    })
    const client = fs.readFileSync(path.join(outputDir, 'messages.client.generated.ts'), 'utf8')
    const server = fs.readFileSync(path.join(outputDir, 'message-objects.generated.ts'), 'utf8')
    expect(client).toContain('"@open-mercato/inbox-ops/modules/inbox_ops/message-objects.client"')
    expect(client).not.toContain('"@open-mercato/inbox-ops/modules/inbox_ops/message-objects"')
    expect(server).toContain('"@open-mercato/inbox-ops/modules/inbox_ops/message-objects"')
  })

  it('prefers message-objects.client.ts in messages.client.generated.ts while keeping message-objects.ts on the server', async () => {
    touchFile(
      pkgModulePath('inbox_ops', 'index.ts'),
      `export const metadata = { title: 'Inbox Ops' }\n`,
    )
    touchFile(
      pkgModulePath('inbox_ops', 'message-objects.ts'),
      `export const messageObjectTypes = [{ module: 'inbox_ops', entityType: 'inbox_email', labelKey: 'inbox_ops.title', icon: 'mail-open', actions: [] }]\nexport default messageObjectTypes\n`,
    )
    touchFile(
      pkgModulePath('inbox_ops', 'message-objects.client.ts'),
      `'use client'\nexport const messageObjectTypes = [{ module: 'inbox_ops', entityType: 'inbox_email', labelKey: 'inbox_ops.title', icon: 'mail-open', actions: [] }]\nexport default messageObjectTypes\n`,
    )

    touchFile(
      pkgModulePath('legacy_mod', 'index.ts'),
      `export const metadata = { title: 'Legacy' }\n`,
    )
    touchFile(
      pkgModulePath('legacy_mod', 'message-objects.ts'),
      `export const messageObjectTypes = [{ module: 'legacy_mod', entityType: 'item', labelKey: 'legacy.item', icon: 'box', actions: [] }]\nexport default messageObjectTypes\n`,
    )

    touchFile(
      pkgModulePath('client_only_mod', 'index.ts'),
      `export const metadata = { title: 'Client Only' }\n`,
    )
    touchFile(
      pkgModulePath('client_only_mod', 'message-objects.client.ts'),
      `'use client'\nexport const messageObjectTypes = [{ module: 'client_only_mod', entityType: 'card', labelKey: 'client_only.card', icon: 'mail', actions: [] }]\nexport default messageObjectTypes\n`,
    )

    const enabled: ModuleEntry[] = [
      { id: 'inbox_ops', from: '@open-mercato/core' },
      { id: 'legacy_mod', from: '@open-mercato/core' },
      { id: 'client_only_mod', from: '@open-mercato/core' },
    ]
    await generateModuleRegistry({ resolver: createMockResolver(enabled), quiet: true })

    const serverGenerated = fs.readFileSync(path.join(outputDir, 'message-objects.generated.ts'), 'utf8')
    const clientGenerated = fs.readFileSync(path.join(outputDir, 'messages.client.generated.ts'), 'utf8')

    // Server registry imports server message-objects.ts only (never .client.ts)
    expect(serverGenerated).toContain('"@open-mercato/core/modules/inbox_ops/message-objects"')
    expect(serverGenerated).not.toContain('inbox_ops/message-objects.client')
    expect(serverGenerated).toContain('"@open-mercato/core/modules/legacy_mod/message-objects"')
    expect(serverGenerated).not.toContain('client_only_mod')

    // Client registry prefers message-objects.client.ts when present and falls back to message-objects.ts otherwise
    expect(clientGenerated).toContain('"@open-mercato/core/modules/inbox_ops/message-objects.client"')
    expect(clientGenerated).not.toContain('"@open-mercato/core/modules/inbox_ops/message-objects"')
    expect(clientGenerated).toContain('"@open-mercato/core/modules/legacy_mod/message-objects"')
    expect(clientGenerated).toContain('"@open-mercato/core/modules/client_only_mod/message-objects.client"')
  })
})
