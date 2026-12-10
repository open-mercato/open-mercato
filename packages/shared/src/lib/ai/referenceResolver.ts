/**
 * The reference resolver contract behind the agent orchestrator's
 * `reference_exists` output-integrity rule (spec
 * `2026-10-21-output-integrity-guardrails` → Rule kinds → `reference_exists`).
 *
 * The type lives in `shared` so OSS and app modules can register resolvers
 * without depending on the enterprise package; the orchestrator resolves them
 * soft-optionally from DI under `agentReferenceResolver:<resolverId>`.
 *
 * A resolver MUST be read-only, filter every lookup by the given scope, read
 * through `findWithDecryption`, and answer the whole batch in one indexed
 * lookup. When the scope carries a `principal`, a resolver that gates its
 * records per user MUST answer `not_found` for records the principal cannot
 * read. Ids are compared exactly; a resolver that canonicalises ids (case,
 * prefixes) MUST document it. The returned map is keyed by `ReferenceLookup.id`.
 */
export type ReferenceResolverScope = {
  tenantId: string
  organizationId: string
  /**
   * The identity the agent run acts as. Its tools read records as this
   * principal, so a resolver whose records carry per-record access rules MUST
   * evaluate them for it and answer `not_found` (without a version) for a ref
   * the principal cannot read. Optional and additive: when it is absent, a
   * resolver treats the lookup as a service call without a user (deny
   * protected records).
   */
  principal?: ReferenceResolverPrincipal
}

export type ReferenceResolverPrincipal = {
  /** A user id, or `null` when the run acts as no user. */
  userId: string | null
  /**
   * Set when the run's tools act through an API key (for example a per-run
   * session key); the tools then read as that key, on behalf of `userId`.
   */
  apiKeyId?: string | null
}

export type ReferenceLookup = { id: string; version?: string | null }

export type ReferenceResolution =
  | { status: 'exists'; version?: string | null }
  | { status: 'not_found' }
  | { status: 'version_mismatch'; currentVersion?: string | null }

export type AgentReferenceResolver = {
  id: string
  contractVersion: 1
  resolve(refs: ReferenceLookup[], scope: ReferenceResolverScope): Promise<Map<string, ReferenceResolution>>
}

export const AGENT_REFERENCE_RESOLVER_DI_PREFIX = 'agentReferenceResolver:'

export function agentReferenceResolverDiKey(resolverId: string): string {
  return `${AGENT_REFERENCE_RESOLVER_DI_PREFIX}${resolverId}`
}
