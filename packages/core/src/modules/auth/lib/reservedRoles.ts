const RESERVED_ROLE_NAMES = new Set(['superadmin', 'admin'])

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
 * True when `name` uses a reserved execution-principal prefix (`principal:` or `agent:`).
 * Comparison is case-insensitive and ignores leading/trailing whitespace.
 */
export function isReservedExecutionPrincipalRoleName(name: string | undefined | null): boolean {
  if (typeof name !== 'string') return false
  const normalized = name.trim().toLowerCase()
  if (!normalized) return false
  return RESERVED_EXECUTION_PRINCIPAL_ROLE_PREFIXES.some((prefix) => normalized.startsWith(prefix))
}

/**
 * True when `name` is reserved and must not be created or renamed to via role CRUD
 * (built-in `superadmin`/`admin` or execution-principal prefixes `principal:`/`agent:`).
 */
export function isReservedRoleName(name: string | undefined | null): boolean {
  if (typeof name !== 'string') return false
  const normalized = name.trim().toLowerCase()
  if (!normalized) return false
  return RESERVED_ROLE_NAMES.has(normalized) || isReservedExecutionPrincipalRoleName(normalized)
}
