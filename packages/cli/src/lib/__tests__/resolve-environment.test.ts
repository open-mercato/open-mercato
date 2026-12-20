import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { realpathSync } from 'node:fs'
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises'
import { createResolver, resolveEnvironment } from '../resolver'

const normalizePath = (p: string) => p.replace(/\\/g, '/')

async function makeDir(root: string, ...segments: string[]): Promise<string> {
  const dir = path.join(root, ...segments)
  await mkdir(dir, { recursive: true })
  return dir
}

async function linkDirectory(target: string, linkPath: string): Promise<void> {
  try {
    await symlink(target, linkPath, 'dir')
  } catch (error) {
    const isWindowsPermissionIssue =
      process.platform === 'win32'
      && error instanceof Error
      && 'code' in error
      && (error as NodeJS.ErrnoException).code === 'EPERM'

    if (!isWindowsPermissionIssue) {
      throw error
    }

    await symlink(target, linkPath, 'junction')
  }
}

function mockSymlinkedPackageLayout(tempRoot: string, packagesCore: string): jest.SpyInstance[] {
  const corePkgPath = path.join(tempRoot, 'node_modules', '@open-mercato', 'core')
  const realExistsSync = fs.existsSync
  const realLstatSync = fs.lstatSync
  const realRealpathSync = fs.realpathSync

  return [
    jest.spyOn(fs, 'existsSync').mockImplementation((targetPath: fs.PathLike) => {
      if (String(targetPath) === corePkgPath) {
        return true
      }
      return realExistsSync(targetPath)
    }),
    jest.spyOn(fs, 'lstatSync').mockImplementation((targetPath: fs.PathLike, options?: { bigint?: boolean }) => {
      if (String(targetPath) === corePkgPath) {
        return {
          isSymbolicLink: () => true,
        } as fs.Stats
      }
      return realLstatSync(targetPath, options as { bigint?: boolean })
    }),
    jest.spyOn(fs, 'realpathSync').mockImplementation((targetPath: fs.PathLike, options?: BufferEncoding | fs.RealpathSyncOptions) => {
      if (String(targetPath) === corePkgPath) {
        return packagesCore
      }
      return realRealpathSync(targetPath, options as BufferEncoding & fs.RealpathSyncOptions)
    }),
  ]
}

describe('resolveEnvironment', () => {
  let tempRoot = ''

  beforeEach(async () => {
    // realpathSync resolves macOS /var -> /private/var symlink so comparisons are stable
    tempRoot = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'om-resolve-env-')))
  })

  afterEach(async () => {
    if (tempRoot) {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  describe('standalone — local node_modules', () => {
    it('returns standalone mode with rootDir = cwd when @open-mercato/core is a real directory at cwd', async () => {
      await makeDir(tempRoot, 'node_modules', '@open-mercato', 'core')

      const env = resolveEnvironment(tempRoot)

      expect(env.mode).toBe('standalone')
      expect(normalizePath(env.rootDir)).toBe(normalizePath(tempRoot))
      expect(normalizePath(env.appDir)).toBe(normalizePath(tempRoot))
    })

    it('resolves packageRoot under node_modules in standalone mode', async () => {
      await makeDir(tempRoot, 'node_modules', '@open-mercato', 'core')

      const env = resolveEnvironment(tempRoot)

      expect(normalizePath(env.packageRoot('@open-mercato/core'))).toBe(
        normalizePath(path.join(tempRoot, 'node_modules', '@open-mercato', 'core')),
      )
    })

    // In local mode (cwd === nodeModulesRoot), appDir === cwd.
    // apps/ subdirectory detection only fires in the hoisted case — see hoisted tests below.
    it('sets appDir to cwd even when apps/mercato subdirectory exists', async () => {
      await makeDir(tempRoot, 'node_modules', '@open-mercato', 'core')
      await makeDir(tempRoot, 'apps', 'mercato')

      const env = resolveEnvironment(tempRoot)

      expect(env.mode).toBe('standalone')
      expect(normalizePath(env.appDir)).toBe(normalizePath(tempRoot))
    })
  })

  describe('standalone — hoisted node_modules', () => {
    it('returns standalone mode with rootDir set to parent when @open-mercato/core is hoisted', async () => {
      // Structure: tempRoot/node_modules/@open-mercato/core (real dir)
      //            tempRoot/myapp/ (the cwd)
      await makeDir(tempRoot, 'node_modules', '@open-mercato', 'core')
      const childDir = await makeDir(tempRoot, 'myapp')

      const env = resolveEnvironment(childDir)

      expect(env.mode).toBe('standalone')
      expect(normalizePath(env.rootDir)).toBe(normalizePath(tempRoot))
      // appDir falls back to childDir since no apps/ found at rootDir
      expect(normalizePath(env.appDir)).toBe(normalizePath(childDir))
    })

    it('detects apps/mercato as appDir when hoisted and apps/mercato exists at rootDir', async () => {
      // Structure: tempRoot/node_modules/@open-mercato/core (real dir)
      //            tempRoot/apps/mercato/ (app directory)
      //            tempRoot/myapp/ (the cwd — simulates running CLI from a sub-directory)
      await makeDir(tempRoot, 'node_modules', '@open-mercato', 'core')
      await makeDir(tempRoot, 'apps', 'mercato')
      const childDir = await makeDir(tempRoot, 'myapp')

      const env = resolveEnvironment(childDir)

      expect(env.mode).toBe('standalone')
      expect(normalizePath(env.rootDir)).toBe(normalizePath(tempRoot))
      expect(normalizePath(env.appDir)).toBe(normalizePath(path.join(tempRoot, 'apps', 'mercato')))
    })

    it('resolves packageRoot under hoisted node_modules', async () => {
      await makeDir(tempRoot, 'node_modules', '@open-mercato', 'core')
      const childDir = await makeDir(tempRoot, 'myapp')

      const env = resolveEnvironment(childDir)

      expect(normalizePath(env.packageRoot('@open-mercato/core'))).toBe(
        normalizePath(path.join(tempRoot, 'node_modules', '@open-mercato', 'core')),
      )
    })
  })

  describe('monorepo — symlinked node_modules', () => {
    it('returns monorepo mode when @open-mercato/core is a symlink', async () => {
      // Structure: tempRoot/packages/core (real source)
      //            tempRoot/node_modules/@open-mercato/core -> ../../packages/core (symlink)
      const packagesCore = await makeDir(tempRoot, 'packages', 'core')
      const nmOpen = await makeDir(tempRoot, 'node_modules', '@open-mercato')
      const linkPath = path.join(nmOpen, 'core')
      let fsSpies: jest.SpyInstance[] = []
      try {
        await linkDirectory(packagesCore, linkPath)
      } catch (error) {
        const err = error as NodeJS.ErrnoException
        const canMockFilesystemShape = process.platform === 'win32' && err.code === 'EPERM'
        if (!canMockFilesystemShape) {
          throw error
        }
        fsSpies = mockSymlinkedPackageLayout(tempRoot, packagesCore)
      }

      const env = resolveEnvironment(tempRoot)

      expect(env.mode).toBe('monorepo')
      expect(normalizePath(env.rootDir)).toBe(normalizePath(tempRoot))

      for (const spy of fsSpies) {
        spy.mockRestore()
      }
    })

    it('resolves packageRoot under packages/ in monorepo mode', async () => {
      const packagesCore = await makeDir(tempRoot, 'packages', 'core')
      const nmOpen = await makeDir(tempRoot, 'node_modules', '@open-mercato')
      const linkPath = path.join(nmOpen, 'core')
      let fsSpies: jest.SpyInstance[] = []
      try {
        await linkDirectory(packagesCore, linkPath)
      } catch (error) {
        const err = error as NodeJS.ErrnoException
        const canMockFilesystemShape = process.platform === 'win32' && err.code === 'EPERM'
        if (!canMockFilesystemShape) {
          throw error
        }
        fsSpies = mockSymlinkedPackageLayout(tempRoot, packagesCore)
      }

      const env = resolveEnvironment(tempRoot)

      expect(normalizePath(env.packageRoot('@open-mercato/core'))).toBe(
        normalizePath(path.join(tempRoot, 'packages', 'core')),
      )

      for (const spy of fsSpies) {
        spy.mockRestore()
      }
    })
  })

  describe('monorepo — materialized workspace node_modules', () => {
    it('prefers checked-out package sources when the workspace package is a real directory', async () => {
      await makeDir(tempRoot, 'node_modules', '@open-mercato', 'core')
      await makeDir(tempRoot, 'packages', 'core', 'src', 'modules')
      await makeDir(tempRoot, 'apps', 'mercato')
      const packageDir = await makeDir(tempRoot, 'packages', 'create-app')

      const env = resolveEnvironment(packageDir)

      expect(env.mode).toBe('monorepo')
      expect(normalizePath(env.rootDir)).toBe(normalizePath(tempRoot))
      expect(normalizePath(env.appDir)).toBe(normalizePath(path.join(tempRoot, 'apps', 'mercato')))
      expect(normalizePath(env.packageRoot('@open-mercato/core'))).toBe(
        normalizePath(path.join(tempRoot, 'packages', 'core')),
      )
    })
  })

  describe('monorepo — private module workspaces with installed core', () => {
    function writeFixture(relativePath: string, contents: string): void {
      const target = path.join(tempRoot, relativePath)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, contents)
    }

    function writeRootManifest(workspaces?: unknown): void {
      const manifest: Record<string, unknown> = { name: 'acme-root', private: true }
      if (workspaces !== undefined) {
        manifest.workspaces = workspaces
      }
      writeFixture('package.json', JSON.stringify(manifest, null, 2))
    }

    async function installRealCore(): Promise<void> {
      await makeDir(tempRoot, 'node_modules', '@open-mercato', 'core')
      writeFixture(
        'node_modules/@open-mercato/core/package.json',
        JSON.stringify({ name: '@open-mercato/core', version: '0.0.0' }),
      )
    }

    function writeWebApp(
      modulesSource = "export const enabledModules = [{ id: 'orders', from: '@acme/orders' }]\n",
    ): void {
      writeFixture('apps/web/package.json', JSON.stringify({ name: '@acme/web', private: true }))
      writeFixture('apps/web/src/modules.ts', modulesSource)
    }

    function writeWorkspacePackage(
      packageDir = 'packages/orders',
      withModules = true,
      packageName = '@acme/orders',
    ): void {
      writeFixture(
        `${packageDir}/package.json`,
        JSON.stringify(
          {
            name: packageName,
            version: '1.0.0',
            exports: { './package.json': './package.json' },
          },
          null,
          2,
        ),
      )
      if (withModules) {
        writeFixture(`${packageDir}/src/modules/orders/index.ts`, "export const metadata = { name: 'orders' }\n")
      }
    }

    async function linkWorkspacePackage(packageDir: string, linkRelativePath: string): Promise<void> {
      const linkPath = path.join(tempRoot, linkRelativePath)
      await mkdir(path.dirname(linkPath), { recursive: true })
      await linkDirectory(path.join(tempRoot, packageDir), linkPath)
    }

    it('detects a monorepo when an installed core package coexists with a configured workspace module package', async () => {
      writeRootManifest(['apps/*', 'packages/*'])
      await installRealCore()
      writeWorkspacePackage()
      writeWebApp()
      await linkWorkspacePackage('packages/orders', 'node_modules/@acme/orders')

      const appDir = path.join(tempRoot, 'apps', 'web')
      const env = resolveEnvironment(appDir)

      expect(env.mode).toBe('monorepo')
      expect(normalizePath(env.rootDir)).toBe(normalizePath(tempRoot))
      expect(normalizePath(env.appDir)).toBe(normalizePath(appDir))

      const resolver = createResolver(appDir)
      expect(resolver.isMonorepo()).toBe(true)
      expect(normalizePath(resolver.getPackageRoot('@acme/orders'))).toBe(
        normalizePath(path.join(tempRoot, 'packages', 'orders')),
      )
      expect(normalizePath(resolver.getModulePaths({ id: 'orders', from: '@acme/orders' }).pkgBase)).toBe(
        normalizePath(path.join(tempRoot, 'packages', 'orders', 'src', 'modules', 'orders')),
      )
    })

    it('supports object-form workspaces with a packages list', async () => {
      writeRootManifest({ packages: ['packages/*'] })
      await installRealCore()
      writeWorkspacePackage()
      writeWebApp()

      const env = resolveEnvironment(path.join(tempRoot, 'apps', 'web'))

      expect(env.mode).toBe('monorepo')
      expect(normalizePath(env.rootDir)).toBe(normalizePath(tempRoot))
    })

    it('uses the invoking app config and keeps generation scoped to that app', async () => {
      writeRootManifest(['apps/*', 'packages/*'])
      await installRealCore()
      writeWorkspacePackage()
      writeWebApp()
      writeFixture('apps/app/src/modules.ts', "export const enabledModules = [{ id: 'other', from: '@app' }]\n")

      const appDir = path.join(tempRoot, 'apps', 'web')
      const resolver = createResolver(path.join(appDir, 'src'))
      expect(resolver.isMonorepo()).toBe(true)
      expect(resolver.getAppDir()).toBe(appDir)
      expect(resolver.getOutputDir()).toBe(path.join(appDir, '.mercato', 'generated'))
      expect(resolveEnvironment(tempRoot).mode).toBe('standalone')
    })

    it('does not use a sibling app config when the invoking app has no config', async () => {
      writeRootManifest(['apps/*', 'packages/*'])
      await installRealCore()
      writeWorkspacePackage()
      writeFixture('apps/app/src/modules.ts', "export const enabledModules = [{ id: 'orders', from: '@acme/orders' }]\n")
      writeFixture('apps/web/package.json', JSON.stringify({ name: '@acme/web' }))

      expect(resolveEnvironment(path.join(tempRoot, 'apps', 'web')).mode).toBe('standalone')
    })

    it('supports nested workspace package patterns', async () => {
      const packageDir = 'external/official-modules/packages/orders'
      writeRootManifest(['apps/*', 'external/official-modules/packages/*'])
      await installRealCore()
      writeWorkspacePackage(packageDir)
      writeWebApp()
      await linkWorkspacePackage(packageDir, 'node_modules/@acme/orders')

      const appDir = path.join(tempRoot, 'apps', 'web')
      const env = resolveEnvironment(appDir)

      expect(env.mode).toBe('monorepo')
      expect(normalizePath(env.rootDir)).toBe(normalizePath(tempRoot))

      const resolver = createResolver(appDir)
      expect(normalizePath(resolver.getModulePaths({ id: 'orders', from: '@acme/orders' }).pkgBase)).toBe(
        normalizePath(path.join(tempRoot, 'external', 'official-modules', 'packages', 'orders', 'src', 'modules', 'orders')),
      )
    })

    it('stays standalone when the configured workspace package has no src/modules', async () => {
      writeRootManifest(['apps/*', 'packages/*'])
      await installRealCore()
      writeWorkspacePackage('packages/orders', false)
      writeWebApp()

      const env = resolveEnvironment(path.join(tempRoot, 'apps', 'web'))

      expect(env.mode).toBe('standalone')
    })

    it('stays standalone when the app modules.ts does not reference the workspace package', async () => {
      writeRootManifest(['apps/*', 'packages/*'])
      await installRealCore()
      writeWorkspacePackage()
      writeWebApp("export const enabledModules = [{ id: 'customers', from: '@open-mercato/core' }]\n")

      const env = resolveEnvironment(path.join(tempRoot, 'apps', 'web'))

      expect(env.mode).toBe('standalone')
    })

    it('ignores the @app/empty owner when detecting workspace packages', async () => {
      writeRootManifest(['packages/*'])
      await installRealCore()
      writeWorkspacePackage('packages/empty', true, '@app/empty')
      writeWebApp("export const enabledModules = [{ id: 'empty', from: '@app/empty' }]\n")

      expect(resolveEnvironment(path.join(tempRoot, 'apps', 'web')).mode).toBe('standalone')
    })

    it('stays standalone when the configured package is not a declared workspace package', async () => {
      writeRootManifest(['apps/*'])
      await installRealCore()
      writeWorkspacePackage()
      writeWebApp()

      const env = resolveEnvironment(path.join(tempRoot, 'apps', 'web'))

      expect(env.mode).toBe('standalone')
    })

    it('stays standalone when the root package.json has no workspaces field', async () => {
      writeRootManifest()
      await installRealCore()
      writeWorkspacePackage()
      writeWebApp()

      const env = resolveEnvironment(path.join(tempRoot, 'apps', 'web'))

      expect(env.mode).toBe('standalone')
    })

    it('stays standalone without throwing when the root package.json is malformed', async () => {
      writeFixture('package.json', '{ "name": "acme-root", "workspaces": [')
      await installRealCore()
      writeWorkspacePackage()
      writeWebApp()

      const appDir = path.join(tempRoot, 'apps', 'web')
      expect(() => resolveEnvironment(appDir)).not.toThrow()
      expect(resolveEnvironment(appDir).mode).toBe('standalone')
    })

    it('detects a monorepo when invoked from the workspace root', async () => {
      writeRootManifest(['apps/*', 'packages/*'])
      await installRealCore()
      writeWorkspacePackage()
      writeWebApp()

      const env = resolveEnvironment(tempRoot)

      expect(env.mode).toBe('monorepo')
      expect(normalizePath(env.rootDir)).toBe(normalizePath(tempRoot))
      expect(normalizePath(env.appDir)).toBe(normalizePath(path.join(tempRoot, 'apps', 'web')))
    })

    it('stays standalone without throwing when the root package.json is missing', async () => {
      await installRealCore()
      writeWorkspacePackage()
      writeWebApp()

      const appDir = path.join(tempRoot, 'apps', 'web')
      expect(() => resolveEnvironment(appDir)).not.toThrow()
      expect(resolveEnvironment(appDir).mode).toBe('standalone')
    })

    it('stays standalone when the app has no src/modules.ts', async () => {
      writeRootManifest(['apps/*', 'packages/*'])
      await installRealCore()
      writeWorkspacePackage()
      writeFixture('apps/web/package.json', JSON.stringify({ name: '@acme/web', private: true }))

      const env = resolveEnvironment(path.join(tempRoot, 'apps', 'web'))

      expect(env.mode).toBe('standalone')
    })

    it('stays standalone without throwing when a matched workspace package has no package.json', async () => {
      writeRootManifest(['apps/*', 'packages/*'])
      await installRealCore()
      writeFixture('packages/orders/src/modules/orders/index.ts', "export const metadata = { name: 'orders' }\n")
      writeWebApp()

      const appDir = path.join(tempRoot, 'apps', 'web')
      expect(() => resolveEnvironment(appDir)).not.toThrow()
      expect(resolveEnvironment(appDir).mode).toBe('standalone')
    })

    it('stays standalone without throwing when a matched workspace package has malformed package.json', async () => {
      writeRootManifest(['apps/*', 'packages/*'])
      await installRealCore()
      writeFixture('packages/orders/package.json', '{ "name": "@acme/orders",')
      writeFixture('packages/orders/src/modules/orders/index.ts', "export const metadata = { name: 'orders' }\n")
      writeWebApp()

      const appDir = path.join(tempRoot, 'apps', 'web')
      expect(() => resolveEnvironment(appDir)).not.toThrow()
      expect(resolveEnvironment(appDir).mode).toBe('standalone')
    })

    it('stays standalone when only an unrelated workspace package has src/modules', async () => {
      writeRootManifest(['apps/*', 'packages/*'])
      await installRealCore()
      writeWorkspacePackage('packages/other', true, '@other/pkg')
      writeWebApp()

      const env = resolveEnvironment(path.join(tempRoot, 'apps', 'web'))

      expect(env.mode).toBe('standalone')
    })

    it('supports exact directory workspace entries', async () => {
      writeRootManifest(['packages/orders'])
      await installRealCore()
      writeWorkspacePackage()
      writeWebApp()

      const env = resolveEnvironment(path.join(tempRoot, 'apps', 'web'))

      expect(env.mode).toBe('monorepo')
      expect(normalizePath(env.rootDir)).toBe(normalizePath(tempRoot))
    })

    it('supports mid-segment wildcard workspace patterns', async () => {
      writeRootManifest(['apps/*', 'packages/*-modules'])
      await installRealCore()
      writeWorkspacePackage('packages/orders-modules')
      writeWebApp()

      const env = resolveEnvironment(path.join(tempRoot, 'apps', 'web'))

      expect(env.mode).toBe('monorepo')
      expect(normalizePath(env.rootDir)).toBe(normalizePath(tempRoot))
    })

    it('supports recursive workspace patterns', async () => {
      writeRootManifest(['apps/*', 'packages/**'])
      await installRealCore()
      writeWorkspacePackage('packages/group/orders')
      writeWebApp()

      const env = resolveEnvironment(path.join(tempRoot, 'apps', 'web'))

      expect(env.mode).toBe('monorepo')
      expect(normalizePath(env.rootDir)).toBe(normalizePath(tempRoot))
    })

    it('stays standalone when a negated workspace pattern excludes the configured package', async () => {
      writeRootManifest(['packages/*', '!packages/orders'])
      await installRealCore()
      writeWorkspacePackage()
      writeWebApp()

      const env = resolveEnvironment(path.join(tempRoot, 'apps', 'web'))

      expect(env.mode).toBe('standalone')
    })

    it('stays standalone without throwing for traversal and absolute workspace patterns', async () => {
      writeRootManifest(['../outside/*', '/abs/*', 'packages/../packages/*'])
      await installRealCore()
      writeWorkspacePackage()
      writeWebApp()

      const appDir = path.join(tempRoot, 'apps', 'web')
      expect(() => resolveEnvironment(appDir)).not.toThrow()
      expect(resolveEnvironment(appDir).mode).toBe('standalone')
    })
  })

  describe('no @open-mercato packages present', () => {
    it('falls back to standalone mode with rootDir = cwd', async () => {
      const env = resolveEnvironment(tempRoot)

      expect(env.mode).toBe('standalone')
      expect(normalizePath(env.rootDir)).toBe(normalizePath(tempRoot))
      expect(normalizePath(env.appDir)).toBe(normalizePath(tempRoot))
    })
  })
})
