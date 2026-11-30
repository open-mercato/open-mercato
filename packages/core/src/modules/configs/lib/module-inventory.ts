import { resolveModuleRequirement } from '@open-mercato/shared/modules/module-locators'
import type { Module } from '@open-mercato/shared/modules/registry'
import type { ModulesResponse } from '../api/openapi'

export function buildModuleInventory(modules: readonly Module[]): ModulesResponse {
  const entries = modules.map(({ id, info }) => ({
    id,
    locators: info?.locator ? [info.locator] : [],
    title: info?.title ?? null,
    requires: [...new Set(info?.requires ?? [])].sort((left, right) => left.localeCompare(right)),
    optionalRequires: [...new Set(info?.optionalRequires ?? [])].sort((left, right) => left.localeCompare(right)),
  }))
  const requiredBy = new Map<string, string[]>()
  for (const entry of entries) {
    const targets = new Set(entry.requires.map((requirement) => resolveModuleRequirement(requirement, entries)))
    for (const target of targets) {
      if (!target) continue
      const dependents = requiredBy.get(target) ?? []
      dependents.push(entry.id)
      requiredBy.set(target, dependents)
    }
  }

  return {
    modules: entries.map(({ id, title, requires, optionalRequires }) => ({
      id,
      title,
      requires,
      optionalRequires,
      requiredBy: (requiredBy.get(id) ?? []).sort((left, right) => left.localeCompare(right)),
      inactiveOptional: optionalRequires
        .filter((requirement) => !resolveModuleRequirement(requirement, entries))
        .map((moduleId) => ({ moduleId, capabilityKey: `${id}.optionalRequires.${moduleId}` })),
    })).sort((left, right) => left.id.localeCompare(right.id)),
  }
}
