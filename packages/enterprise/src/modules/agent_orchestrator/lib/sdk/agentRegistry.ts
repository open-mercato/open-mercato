import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import {
  ensureAgentsLoaded,
  getAgentEntry,
  listAgentEntries,
  type AgentRegistryEntry,
} from './defineAgent'

export const AGENT_REGISTRY_DI_KEY = 'agentRegistry' as const

export interface AgentRegistryScope {
  tenantId: string
  organizationId: string
}

export interface AgentRegistryGetOptions {
  /**
   * When true, execution and authoring callers receive full sensitive fields
   * (`instructions`, `sampleInput`) without reading from the non-sensitive
   * metadata cache. Defaults to `false`.
   */
  includeSensitive?: boolean
  /**
   * When true, non-execution readers receive a degraded entry instead of
   * throwing if a persisted UI agent references a removed tool or skill.
   * Defaults to `true` when `includeSensitive` is false, and `false` when
   * `includeSensitive` is true.
   */
  allowStale?: boolean
}

export interface AgentRegistryService {
  /**
   * Resolves a published agent (static code/file first, then org-scoped DB
   * published row in Phase 1+).
   */
  get(
    id: string,
    scope: AgentRegistryScope,
    options?: AgentRegistryGetOptions,
  ): Promise<AgentRegistryEntry | undefined>
  /**
   * Resolves the active draft of a UI-defined agent (Playground / authoring).
   * Phase 0 wraps static entries only and always returns `undefined`.
   */
  getDraft(id: string, scope: AgentRegistryScope): Promise<AgentRegistryEntry | undefined>
  /**
   * Lists all published agents visible to the organization (static code/file
   * + org-scoped DB published entries in Phase 1+).
   */
  list(scope: AgentRegistryScope): Promise<AgentRegistryEntry[]>
  /**
   * Invalidates org-scoped cache entries after any definition mutation.
   * Phase 0 no-op; Phase 1 wires DI cache eviction.
   */
  invalidate(scope: AgentRegistryScope, agentId?: string): Promise<void>
}

export type CreateAgentRegistryServiceDeps = {
  /** Lazy getter so DI registration never opens a DB connection or timer. */
  getEm?: () => EntityManager | null
  /** Lazy getter for optional DI `@open-mercato/cache` strategy. */
  getCache?: () => CacheStrategy | null
}

async function loadStaticRegistry(): Promise<void> {
  if (typeof ensureAgentsLoaded === 'function') {
    await ensureAgentsLoaded()
  }
}

/**
 * Static-only fallback for callers running without a single organization scope
 * (e.g. "All organizations" selection or unscoped workflow bridge lookups).
 */
export async function getStaticAgent(id: string): Promise<AgentRegistryEntry | undefined> {
  await loadStaticRegistry()
  return getAgentEntry(id)
}

/**
 * Static-only fallback for listing agents without a single organization scope.
 */
export async function listStaticAgents(): Promise<AgentRegistryEntry[]> {
  await loadStaticRegistry()
  return listAgentEntries()
}

export function createAgentRegistryService(_deps: CreateAgentRegistryServiceDeps = {}): AgentRegistryService {
  return {
    async get(
      id: string,
      _scope: AgentRegistryScope,
      _options?: AgentRegistryGetOptions,
    ): Promise<AgentRegistryEntry | undefined> {
      return getStaticAgent(id)
    },
    async getDraft(_id: string, _scope: AgentRegistryScope): Promise<AgentRegistryEntry | undefined> {
      await loadStaticRegistry()
      return undefined
    },
    async list(_scope: AgentRegistryScope): Promise<AgentRegistryEntry[]> {
      return listStaticAgents()
    },
    async invalidate(_scope: AgentRegistryScope, _agentId?: string): Promise<void> {
      // Phase 0 wraps static entries only; Phase 1 wires org-scoped cache invalidation.
    },
  }
}

const defaultStaticAgentRegistry: AgentRegistryService = createAgentRegistryService()

type ResolvableContainer = {
  resolve: (name: string, options?: { allowUnregistered?: boolean }) => unknown
}

function isAgentRegistryService(value: unknown): value is AgentRegistryService {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<AgentRegistryService>
  return (
    typeof candidate.get === 'function' &&
    typeof candidate.getDraft === 'function' &&
    typeof candidate.list === 'function' &&
    typeof candidate.invalidate === 'function'
  )
}

/**
 * Resolves `agentRegistry` from a DI container when registered, or returns
 * `null` when absent (e.g. minimal mock containers in unit tests).
 */
export function tryResolveAgentRegistry(
  container: ResolvableContainer | null | undefined,
): AgentRegistryService | null {
  if (!container || typeof container.resolve !== 'function') return null
  try {
    const resolved = container.resolve(AGENT_REGISTRY_DI_KEY, { allowUnregistered: true })
    return isAgentRegistryService(resolved) ? resolved : null
  } catch {
    return null
  }
}

/**
 * Resolves the DI-registered `agentRegistry`, falling back to the static-only
 * implementation when a container does not register `agentRegistry`.
 */
export function resolveAgentRegistry(
  container: ResolvableContainer | null | undefined,
): AgentRegistryService {
  return tryResolveAgentRegistry(container) ?? defaultStaticAgentRegistry
}
