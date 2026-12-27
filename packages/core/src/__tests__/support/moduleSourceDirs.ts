import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const packagesRoot = resolve(__dirname, '..', '..', '..', '..')

export const coreModulesRoot = join(packagesRoot, 'core', 'src', 'modules')

export const MOVED_CORE_MODULE_PACKAGES = [
  'cart',
  'promotions',
  'ecommerce',
  'customer-groups',
  'availability',
  'assisted-selling',
  'inbox-ops',
  'ledger',
] as const

function isDirectory(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory()
}

export function movedCoreModuleRoots(): string[] {
  return MOVED_CORE_MODULE_PACKAGES.map((packageDir) => {
    const root = join(packagesRoot, packageDir, 'src', 'modules')
    if (!isDirectory(root)) throw new Error(`[internal] moved module package root not found: ${root}`)
    return root
  })
}

export function coreAndMovedModuleRoots(): string[] {
  return [coreModulesRoot, ...movedCoreModuleRoots()]
}

export function moduleSourceDir(moduleId: string): string {
  const coreDir = join(coreModulesRoot, moduleId)
  if (isDirectory(coreDir)) return coreDir
  const candidates = readdirSync(packagesRoot)
    .map((packageDir) => join(packagesRoot, packageDir, 'src', 'modules', moduleId))
    .filter(isDirectory)
  if (candidates.length !== 1) {
    throw new Error(`[internal] expected exactly one package to own module "${moduleId}", found ${candidates.length}`)
  }
  return candidates[0]
}
