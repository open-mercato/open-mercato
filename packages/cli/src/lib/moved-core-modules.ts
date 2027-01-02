import fs from 'node:fs'
import path from 'node:path'
import type { ModuleEntry, PackageResolver } from './resolver'

const CORE_PACKAGE = '@open-mercato/core'

export const MOVED_CORE_MODULES: Readonly<Record<string, string>> = Object.freeze({
  cart: '@open-mercato/cart',
  inbox_ops: '@open-mercato/inbox-ops',
  promotions: '@open-mercato/promotions',
  ecommerce: '@open-mercato/ecommerce',
  customer_groups: '@open-mercato/customer-groups',
  availability: '@open-mercato/availability',
  assisted_selling: '@open-mercato/assisted-selling',
  ledger: '@open-mercato/ledger',
  sales_invoices_gl_posting: '@open-mercato/ledger',
})

export type MovedCoreModuleLocator = Pick<PackageResolver, 'getModulePaths' | 'getPackageRoot'>

export type MovedCoreModuleRedirect = {
  moduleId: string
  packageName: string
  installed: boolean
}

export function findMovedCoreModuleRedirect(
  entry: ModuleEntry,
  locator: MovedCoreModuleLocator,
): MovedCoreModuleRedirect | null {
  if (!Object.hasOwn(MOVED_CORE_MODULES, entry.id)) return null
  if ((entry.from ?? CORE_PACKAGE) !== CORE_PACKAGE) return null
  if (fs.existsSync(locator.getModulePaths({ id: entry.id, from: CORE_PACKAGE }).pkgBase)) return null
  const packageName = MOVED_CORE_MODULES[entry.id]
  return {
    moduleId: entry.id,
    packageName,
    installed: fs.existsSync(path.join(locator.getPackageRoot(packageName), 'package.json')),
  }
}

export function resolveMovedCoreModuleEntries(
  entries: readonly ModuleEntry[],
  locator: MovedCoreModuleLocator,
): { entries: ModuleEntry[]; redirects: MovedCoreModuleRedirect[] } {
  const redirects: MovedCoreModuleRedirect[] = []
  const resolved = entries.map((entry) => {
    const redirect = findMovedCoreModuleRedirect(entry, locator)
    if (!redirect) return entry
    redirects.push(redirect)
    return { ...entry, from: redirect.packageName }
  })
  return { entries: resolved, redirects }
}

function activationHint({ moduleId, packageName }: MovedCoreModuleRedirect): string {
  return `{ id: '${moduleId}', from: '${packageName}' }`
}

export function movedCoreModuleDeprecationMessage(redirect: MovedCoreModuleRedirect): string {
  return `[deprecated] Module "${redirect.moduleId}" moved to ${redirect.packageName}. Update src/modules.ts to ${activationHint(redirect)} and add ${redirect.packageName} to package.json. The ${CORE_PACKAGE} alias will be removed in a future minor release.`
}

export function movedCoreModuleMissingPackageMessage(redirect: MovedCoreModuleRedirect): string {
  return `Module "${redirect.moduleId}" moved from ${CORE_PACKAGE} to ${redirect.packageName}, which is not installed. Install ${redirect.packageName} (yarn add ${redirect.packageName}) and update src/modules.ts to ${activationHint(redirect)}.`
}

export function movedCoreModuleInstallHint(moduleId: string): string | null {
  if (!Object.hasOwn(MOVED_CORE_MODULES, moduleId)) return null
  const packageName = MOVED_CORE_MODULES[moduleId]
  return `Install ${packageName} (yarn add ${packageName}), then run yarn mercato module enable ${packageName} --module ${moduleId}`
}

const warnedMovedCoreModuleIds = new Set<string>()

export function redirectMovedCoreModules(
  entries: readonly ModuleEntry[],
  locator: MovedCoreModuleLocator,
): ModuleEntry[] {
  const resolved = resolveMovedCoreModuleEntries(entries, locator)
  const missing = resolved.redirects.find((redirect) => !redirect.installed)
  if (missing) throw new Error(`[resolver] ${movedCoreModuleMissingPackageMessage(missing)}`)
  for (const redirect of resolved.redirects) {
    if (warnedMovedCoreModuleIds.has(redirect.moduleId)) continue
    warnedMovedCoreModuleIds.add(redirect.moduleId)
    console.warn(movedCoreModuleDeprecationMessage(redirect))
  }
  return resolved.entries
}
