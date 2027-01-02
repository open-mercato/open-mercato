import fs from 'node:fs'
import path from 'node:path'
import { resolveModuleIdentity, type ModuleIdentity } from '@open-mercato/shared/modules/module-locators'
import { extractModuleRequiresFromSource } from './generators/module-registry'
import { MODULE_CODE_EXTENSIONS, resolveStandaloneSourceMirrorBase } from './generators/scanner'
import { discoverModulesInPackage } from './module-package'
import { createResolver, type ModuleEntry, type PackageResolver } from './resolver'

export type IndexedModule = ModuleIdentity & {
  packageName: string
  version: string | null
  roots: string[]
  enabled: boolean
  requires: string[]
  optionalRequires: string[]
  notAnalyzed?: string
}

function existingDirectories(paths: string[]): string[] {
  return [...new Set(paths)].filter((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isDirectory())
}

function moduleIndexFile(roots: string[]): string | undefined {
  return roots.flatMap((root) => MODULE_CODE_EXTENSIONS.map((extension) => path.join(root, `index${extension}`)))
    .find((candidate) => fs.existsSync(candidate))
}

function readModule(resolver: PackageResolver, entry: ModuleEntry, enabled: boolean): IndexedModule {
  const packageName = entry.from ?? '@open-mercato/core'
  const packageRoot = resolver.getPackageRoot(packageName)
  const { appBase, pkgBase } = resolver.getModulePaths(entry)
  // The static fact readers only understand TypeScript sources, and compiled output has no i18n files.
  const packageBase = resolveStandaloneSourceMirrorBase(pkgBase) ?? pkgBase
  const roots = existingDirectories(packageName === '@app' ? [appBase] : [appBase, packageBase])
  const indexFile = moduleIndexFile(roots)
  const requires = indexFile ? extractModuleRequiresFromSource(indexFile) : null
  const optionalRequires = indexFile ? extractModuleRequiresFromSource(indexFile, 'optionalRequires') : null
  const notAnalyzed = !indexFile
    ? 'module index source is unavailable'
    : requires?.status === 'unresolvable'
      ? requires.reason
      : optionalRequires?.status === 'unresolvable'
        ? optionalRequires.reason
        : undefined
  let version: string | null = null
  try {
    const manifest: { version?: unknown } = JSON.parse(fs.readFileSync(path.join(
      packageName === '@app' ? resolver.getAppDir() : packageRoot, 'package.json',
    ), 'utf8'))
    if (typeof manifest.version === 'string') version = manifest.version
  } catch {
    // Module diagnostics remain available even if package version metadata is absent.
  }
  return {
    id: entry.id,
    packageName,
    version,
    roots,
    enabled,
    locators: [...new Set([entry.locator, entry.packageName, packageName].filter((locator): locator is string => !!locator && locator !== '@app'))],
    requires: requires?.status === 'declared' ? requires.requires : [],
    optionalRequires: optionalRequires?.status === 'declared' ? optionalRequires.requires : [],
    ...(notAnalyzed ? { notAnalyzed } : {}),
  }
}

export function buildModuleIndex(resolver: PackageResolver = createResolver(), includeInactive = true): IndexedModule[] {
  const enabled = resolver.loadEnabledModules()
  const result = enabled.map((entry) => readModule(resolver, entry, true))
  if (!includeInactive) return result

  const keys = new Set(result.map((entry) => `${entry.packageName}:${entry.id}`))
  const appModules = path.join(resolver.getAppDir(), 'src', 'modules')
  if (fs.existsSync(appModules)) {
    const enabledIds = new Set(enabled.map((entry) => entry.id))
    for (const entry of fs.readdirSync(appModules, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || enabledIds.has(entry.name)) continue
      result.push(readModule(resolver, { id: entry.name, from: '@app' }, false))
    }
  }

  const packages = new Map(resolver.discoverPackages().map((pkg) => [pkg.name, pkg.path]))
  const appManifest = path.join(resolver.getAppDir(), 'package.json')
  try {
    const manifest: { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> } =
      JSON.parse(fs.readFileSync(appManifest, 'utf8'))
    for (const packageName of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
      if (!packages.has(packageName)) packages.set(packageName, resolver.getPackageRoot(packageName))
    }
  } catch {
    // Missing app package metadata does not prevent inspecting known installed packages.
  }

  for (const [packageName, packageRoot] of packages) {
    for (const entry of discoverModulesInPackage(packageRoot)) {
      if (keys.has(`${packageName}:${entry.moduleId}`)) continue
      result.push(readModule(resolver, { id: entry.moduleId, from: packageName }, false))
    }
  }
  return result.sort((left, right) => left.id.localeCompare(right.id) || left.packageName.localeCompare(right.packageName))
}

export function resolveIndexedModule(requirement: string, modules: IndexedModule[]): IndexedModule | undefined {
  // The enabled instance takes precedence over any other installed provider for the same id.
  const activeFirst = [...modules.filter((entry) => entry.enabled), ...modules.filter((entry) => !entry.enabled)]
  return resolveModuleIdentity(requirement, activeFirst)
}

export function missingModuleRequirements(
  entry: IndexedModule,
  modules: IndexedModule[],
): Array<{ requirement: string; path: string[] }> {
  const visited = new Set([entry.id])
  const missing = new Map<string, string[]>()

  function visit(source: IndexedModule, trail: string[]): void {
    for (const requirement of source.requires) {
      const target = resolveIndexedModule(requirement, modules)
      const nextTrail = [...trail, target?.id ?? requirement]
      if ((!target || !target.enabled) && !missing.has(requirement)) missing.set(requirement, nextTrail)
      if (!target || visited.has(target.id)) continue
      visited.add(target.id)
      visit(target, nextTrail)
    }
  }

  visit(entry, [entry.id])
  return [...missing].map(([requirement, path]) => ({ requirement, path }))
}

export function inactiveModuleDependencies(modules: IndexedModule[]): Array<{ source: IndexedModule; target: string }> {
  return modules.filter((module) => module.enabled).flatMap((source) => source.optionalRequires
    .filter((target) => !resolveIndexedModule(target, modules)?.enabled)
    .map((target) => ({ source, target })))
}
