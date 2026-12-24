import type { Module } from '@open-mercato/shared/modules/registry'
import { tryGetModules as tryGetRegisteredModules } from '@open-mercato/shared/lib/modules/registry'

/**
 * Built-in role keys seeded by `auth` bootstrap (`DEFAULT_ROLE_NAMES`).
 * Always reserved even when the runtime module registry has not been populated
 * (for example in isolated unit tests).
 */
export const BASELINE_RESERVED_ROLE_NAMES: ReadonlySet<string> = new Set([
  'superadmin',
  'admin',
  'employee',
])

/**
 * Technical role-name prefixes reserved for non-interactive execution principals
 * (`provisionExecutionPrincipal` and enterprise `agent_orchestrator`).
 *
 * Interactive role CRUD and human role assignment must never claim these prefixes
 * so a role manager cannot pre-create or hijack a workflow/agent principal role
 * and inherit features granted to it later (#13927).
 */
export const RESERVED_EXECUTION_PRINCIPAL_ROLE_PREFIXES = ['principal:', 'agent:'] as const

/**
 * Normalizes a role name or seeded role key for case- and whitespace-insensitive
 * comparison (`trim().toLowerCase()`). Returns `null` for non-string or blank values.
 */
export function normalizeSeededRoleKey(name: string | null | undefined): string | null {
  if (typeof name !== 'string') return null
  const normalized = name.trim().toLowerCase()
  return normalized.length > 0 ? normalized : null
}

/**
 * True when `name` uses a reserved execution-principal prefix (`principal:` or `agent:`).
 * Comparison is case-insensitive and ignores leading/trailing whitespace.
 */
export function isReservedExecutionPrincipalRoleName(name: string | undefined | null): boolean {
  const normalized = normalizeSeededRoleKey(name)
  if (!normalized) return false
  return RESERVED_EXECUTION_PRINCIPAL_ROLE_PREFIXES.some((prefix) => normalized.startsWith(prefix))
}

type ModuleWithDefaultRoleFeatures = Pick<Module, 'setup'>

/**
 * Collects every normalized role name reserved by platform bootstrap and enabled
 * modules' `setup.defaultRoleFeatures` declarations.
 *
 * Uses the runtime app module registry (`tryGetModules`) when `modules` is omitted.
 */
export function collectReservedRoleNames(
  modules?: readonly ModuleWithDefaultRoleFeatures[] | null,
): Set<string> {
  const reserved = new Set<string>(BASELINE_RESERVED_ROLE_NAMES)
  const resolvedModules = modules ?? tryGetRegisteredModules() ?? []
  for (const mod of resolvedModules) {
    const roleFeatures = mod?.setup?.defaultRoleFeatures
    if (!roleFeatures || typeof roleFeatures !== 'object') continue
    for (const [roleName, features] of Object.entries(roleFeatures)) {
      if (!Array.isArray(features)) continue
      const normalized = normalizeSeededRoleKey(roleName)
      if (normalized) reserved.add(normalized)
    }
  }
  return reserved
}

/**
 * True when `name` matches any built-in or enabled-module declared default role name
 * (case- and whitespace-insensitive), or a reserved execution-principal prefix.
 * Custom roles MUST NOT be created with or renamed to a reserved name.
 */
export function isReservedRoleName(
  name: string | null | undefined,
  modules?: readonly ModuleWithDefaultRoleFeatures[] | null,
): boolean {
  const normalized = normalizeSeededRoleKey(name)
  if (!normalized) return false
  return collectReservedRoleNames(modules).has(normalized) || isReservedExecutionPrincipalRoleName(normalized)
}
