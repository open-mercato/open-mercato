import {
  RENAMED_MODULES,
  findRenamedModule,
  type RenamedModule,
  type RenamedModuleManifest,
} from '@open-mercato/shared/lib/modules/renamed-modules'
import type { ModuleEntry } from './resolver'

const CORE_PACKAGE = '@open-mercato/core'

function isRedirectableSource(from: string | undefined, rename: RenamedModule): boolean {
  return from === undefined || from === rename.package || from === CORE_PACKAGE
}

export type RenamedModuleRedirect = {
  rename: RenamedModule
  droppedAsDuplicate: boolean
}

export function resolveRenamedModuleEntries(
  entries: readonly ModuleEntry[],
  manifest: RenamedModuleManifest = RENAMED_MODULES,
): { entries: ModuleEntry[]; redirects: RenamedModuleRedirect[] } {
  const declaredIds = new Set(entries.map((entry) => entry.id))
  const redirects: RenamedModuleRedirect[] = []
  const resolved: ModuleEntry[] = []
  for (const entry of entries) {
    const rename = findRenamedModule(entry.id, manifest)
    if (!rename || !isRedirectableSource(entry.from, rename)) {
      resolved.push(entry)
      continue
    }
    if (declaredIds.has(rename.to)) {
      redirects.push({ rename, droppedAsDuplicate: true })
      continue
    }
    redirects.push({ rename, droppedAsDuplicate: false })
    resolved.push({ ...entry, id: rename.to, from: rename.package })
  }
  return { entries: resolved, redirects }
}

export function renamedModuleDeprecationMessage({ rename, droppedAsDuplicate }: RenamedModuleRedirect): string {
  const activation = `{ id: '${rename.to}', from: '${rename.package}' }`
  if (droppedAsDuplicate) {
    return `[deprecated] Module "${rename.from}" was renamed to "${rename.to}" in ${rename.since}, and src/modules.ts lists both ids. The "${rename.from}" entry is ignored; remove it.`
  }
  return `[deprecated] Module "${rename.from}" was renamed to "${rename.to}" in ${rename.since}. Update src/modules.ts to ${activation}. The "${rename.from}" alias will be removed in ${rename.earliestRemoval} or later.`
}

const warnedRenamedModuleIds = new Set<string>()

export function redirectRenamedModules(
  entries: readonly ModuleEntry[],
  manifest: RenamedModuleManifest = RENAMED_MODULES,
): ModuleEntry[] {
  const resolved = resolveRenamedModuleEntries(entries, manifest)
  for (const redirect of resolved.redirects) {
    if (warnedRenamedModuleIds.has(redirect.rename.from)) continue
    warnedRenamedModuleIds.add(redirect.rename.from)
    console.warn(renamedModuleDeprecationMessage(redirect))
  }
  return resolved.entries
}
