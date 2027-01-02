import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import { deferAfterTransactionCommit } from '@open-mercato/shared/lib/db/afterCommit'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { parseDecryptedFieldValue } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { AiAgentHttpCallSettings } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-call-contract'
import { AgentDefinition, type AgentDefinitionResultKind } from '../../data/entities'
import type { AgentType } from '../../data/validators'
import { isReservedCustomAgentId } from './agentDefinitionSource'
import {
  buildDegradedStaleAgentEntry,
  compileAgentDefinition,
  isAgentDefinitionStaleError,
  type CompileAgentDefinitionDeps,
} from './compileAgentDefinition'
import {
  ensureAgentsLoaded,
  getAgentEntry,
  listAgentEntries,
  type AgentAttachmentLimits,
  type AgentFact,
  type AgentRegistryEntry,
} from './defineAgent'
import type { AiAgentAcceptedMediaType } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-agent-definition'
import type { JsonSchemaNode } from './outcomeSchema'

const logger = createLogger('agent_orchestrator').child({ component: 'agent-registry' })

export const AGENT_REGISTRY_DI_KEY = 'agentRegistry' as const

export const AGENT_REGISTRY_LIST_CACHE_TTL_MS = 300_000
export const AGENT_REGISTRY_ITEM_CACHE_TTL_MS = 60_000

export interface AgentRegistryScope {
  tenantId: string
  organizationId: string
}

/**
 * Non-sensitive, JSON-serializable metadata cached in `@open-mercato/cache`.
 * Never holds decrypted `instructions`, `sampleInput`, or compiled Zod schemas.
 */
export interface CachedAgentDefinitionMeta {
  id: string
  agentId: string
  slug: string
  version: number
  lifecycle: 'published'
  definitionHash: string
  label: string
  description: string
  agentType: AgentType
  resultKind: AgentDefinitionResultKind
  tools: string[]
  skills: string[]
  allowedActions: string[] | null
  facts: AgentFact[] | null
  outcomeSchema: JsonSchemaNode
  defaultProvider: string | null
  defaultModel: string | null
  modelSettings: AiAgentHttpCallSettings | null
  maxSteps: number | null
  requiredFeatures: string[]
  acceptedMediaTypes: AiAgentAcceptedMediaType[] | null
  attachmentLimits: AgentAttachmentLimits | null
  updatedAt: string
}

export interface AgentRegistryGetOptions {
  /**
   * When true, execution and authoring callers receive full sensitive fields
   * (`instructions`, `sampleInput`) directly via `findOneWithDecryption`
   * without reading from or populating the non-sensitive metadata cache.
   * Defaults to `false`.
   */
  includeSensitive?: boolean
  /**
   * When true, non-execution readers receive a degraded `stale: true` entry
   * instead of throwing if a persisted UI agent references a removed tool or
   * skill. Defaults to `true` when `includeSensitive` is false, and `false`
   * when `includeSensitive` is true.
   */
  allowStale?: boolean
}

export interface AgentRegistryService {
  /**
   * Resolves a published agent (static code/file first, then org-scoped DB
   * published row).
   */
  get(
    id: string,
    scope: AgentRegistryScope,
    options?: AgentRegistryGetOptions,
  ): Promise<AgentRegistryEntry | undefined>
  /**
   * Resolves the active draft of a UI-defined agent directly via
   * `findOneWithDecryption` (never cached; Playground / authoring only; always
   * throws `AgentDefinitionStaleError` if stale).
   */
  getDraft(id: string, scope: AgentRegistryScope): Promise<AgentRegistryEntry | undefined>
  /**
   * Lists all published agents visible to the organization (static code/file
   * + org-scoped DB published metadata). Isolates per-entry compilation errors
   * so one stale DB agent returns `stale: true` instead of breaking the list.
   */
  list(scope: AgentRegistryScope): Promise<AgentRegistryEntry[]>
  /**
   * Invalidates org-scoped cache entries via `deleteByTags` / `delete` after
   * any definition mutation. Errors are logged and reported via `reportError`,
   * never throwing to fail an already-committed write.
   */
  invalidate(scope: AgentRegistryScope, agentId?: string): Promise<void>
}

export type CreateAgentRegistryServiceDeps = {
  /** Lazy getter so DI registration never opens a DB connection or timer. */
  getEm?: () => EntityManager | null
  /** Lazy getter for optional DI `@open-mercato/cache` strategy. */
  getCache?: () => CacheStrategy | null
  /** Optional compiler dependency overrides for unit testing. */
  compileDeps?: CompileAgentDefinitionDeps
}

const NON_SENSITIVE_FIELDS = [
  'id',
  'agentId',
  'slug',
  'version',
  'lifecycle',
  'definitionHash',
  'label',
  'description',
  'agentType',
  'resultKind',
  'tools',
  'skills',
  'allowedActions',
  'facts',
  'outcomeSchema',
  'defaultProvider',
  'defaultModel',
  'modelSettings',
  'maxSteps',
  'requiredFeatures',
  'acceptedMediaTypes',
  'attachmentLimits',
  'updatedAt',
] as const

export function agentRegistryListCacheKey(scope: AgentRegistryScope): string {
  return `ao:agent_def:list:${scope.tenantId}:${scope.organizationId}`
}

export function agentRegistryItemCacheKey(scope: AgentRegistryScope, agentId: string): string {
  return `ao:agent_def:item:${scope.tenantId}:${scope.organizationId}:${agentId}`
}

export function agentRegistryCacheTags(scope: AgentRegistryScope, agentId?: string): string[] {
  const tags = [
    `tenant:${scope.tenantId}`,
    `org:${scope.organizationId}`,
    `ao:agent_definitions:${scope.organizationId}`,
  ]
  if (agentId) {
    tags.push(`ao:agent_definition:${scope.organizationId}:${agentId}`)
  }
  return tags
}

function toIsoString(value: Date | string | null | undefined): string {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') return value
  return new Date(0).toISOString()
}

function toCachedMeta(row: Pick<
  AgentDefinition,
  | 'id'
  | 'agentId'
  | 'slug'
  | 'version'
  | 'definitionHash'
  | 'label'
  | 'description'
  | 'agentType'
  | 'resultKind'
  | 'tools'
  | 'skills'
  | 'allowedActions'
  | 'facts'
  | 'outcomeSchema'
  | 'defaultProvider'
  | 'defaultModel'
  | 'modelSettings'
  | 'maxSteps'
  | 'requiredFeatures'
  | 'acceptedMediaTypes'
  | 'attachmentLimits'
  | 'updatedAt'
>): CachedAgentDefinitionMeta {
  return {
    id: row.id,
    agentId: row.agentId,
    slug: row.slug,
    version: row.version,
    lifecycle: 'published',
    definitionHash: row.definitionHash,
    label: row.label,
    description: row.description,
    agentType: row.agentType,
    resultKind: row.resultKind,
    tools: Array.isArray(row.tools) ? [...row.tools] : [],
    skills: Array.isArray(row.skills) ? [...row.skills] : [],
    allowedActions: Array.isArray(row.allowedActions) ? [...row.allowedActions] : null,
    facts: Array.isArray(row.facts) ? (row.facts as AgentFact[]) : null,
    outcomeSchema: (row.outcomeSchema ?? {}) as JsonSchemaNode,
    defaultProvider: row.defaultProvider ?? null,
    defaultModel: row.defaultModel ?? null,
    modelSettings: (row.modelSettings ?? null) as AiAgentHttpCallSettings | null,
    maxSteps: row.maxSteps ?? null,
    requiredFeatures: Array.isArray(row.requiredFeatures) ? [...row.requiredFeatures] : [],
    acceptedMediaTypes: Array.isArray(row.acceptedMediaTypes) && row.acceptedMediaTypes.length > 0
      ? ([...row.acceptedMediaTypes] as AiAgentAcceptedMediaType[])
      : null,
    attachmentLimits: row.attachmentLimits ? ({ ...row.attachmentLimits } as AgentAttachmentLimits) : null,
    updatedAt: toIsoString(row.updatedAt),
  }
}

function normalizeSampleInput(raw: unknown): unknown {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') {
    return parseDecryptedFieldValue(raw)
  }
  return raw
}

function errorReasonOf(err: unknown): string {
  if (isAgentDefinitionStaleError(err) && typeof err.reason === 'string' && err.reason.length > 0) {
    return err.reason
  }
  return err instanceof Error ? err.message : String(err)
}

function reportRegistryError(
  error: unknown,
  code: string,
  attributes: Record<string, string | number | boolean>,
): void {
  try {
    getTelemetryRuntime()?.reportError(error, {
      module: 'agent_orchestrator',
      code,
      attributes,
    })
  } catch (telemetryErr) {
    logger.warn('agentRegistry telemetry reportError failed', {
      code,
      error: telemetryErr instanceof Error ? telemetryErr.message : String(telemetryErr),
    })
  }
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

/**
 * Schedules org-scoped `agentRegistry.invalidate(scope, agentId)` to run
 * strictly after the active DB transaction commits (never on rollback).
 */
export async function scheduleAgentRegistryInvalidation(
  em: EntityManager,
  registry: Pick<AgentRegistryService, 'invalidate'>,
  scope: AgentRegistryScope,
  agentId?: string,
): Promise<void> {
  await deferAfterTransactionCommit(em, async () => {
    await registry.invalidate(scope, agentId)
  })
}

export function createAgentRegistryService(deps: CreateAgentRegistryServiceDeps = {}): AgentRegistryService {
  const compileDeps = deps.compileDeps

  async function compileMetaEntry(
    meta: CachedAgentDefinitionMeta,
    allowStale: boolean,
  ): Promise<AgentRegistryEntry> {
    try {
      const compiled = await compileAgentDefinition(meta, {
        mode: 'runtime',
        includeSensitive: false,
        deps: compileDeps,
      })
      return compiled.entry
    } catch (err) {
      if (!allowStale) throw err
      const reason = errorReasonOf(err)
      logger.warn('UI-defined agent failed runtime metadata compilation; returning degraded stale entry', {
        agentId: meta.agentId,
        version: meta.version,
        reason,
      })
      reportRegistryError(err, 'agent_orchestrator.agent_definition_stale', {
        agentId: meta.agentId,
        version: meta.version,
      })
      return buildDegradedStaleAgentEntry(meta, reason)
    }
  }

  async function compileFullRow(
    row: AgentDefinition,
    allowStale: boolean,
  ): Promise<AgentRegistryEntry> {
    const sampleInput = normalizeSampleInput(row.sampleInput)
    try {
      const compiled = await compileAgentDefinition(
        {
          slug: row.slug,
          agentId: row.agentId,
          version: row.version,
          definitionHash: row.definitionHash,
          label: row.label,
          description: row.description,
          agentType: row.agentType,
          resultKind: row.resultKind,
          instructions: row.instructions,
          tools: Array.isArray(row.tools) ? row.tools : [],
          skills: Array.isArray(row.skills) ? row.skills : [],
          allowedActions: Array.isArray(row.allowedActions) ? row.allowedActions : null,
          facts: Array.isArray(row.facts) ? row.facts : null,
          outcomeSchema: (row.outcomeSchema ?? {}) as JsonSchemaNode,
          defaultProvider: row.defaultProvider ?? null,
          defaultModel: row.defaultModel ?? null,
          modelSettings: (row.modelSettings ?? null) as AiAgentHttpCallSettings | null,
          maxSteps: row.maxSteps ?? null,
          sampleInput,
          requiredFeatures: Array.isArray(row.requiredFeatures) ? row.requiredFeatures : [],
          acceptedMediaTypes: Array.isArray(row.acceptedMediaTypes) ? row.acceptedMediaTypes : null,
          attachmentLimits: row.attachmentLimits ?? null,
        },
        {
          mode: 'runtime',
          includeSensitive: true,
          deps: compileDeps,
        },
      )
      return compiled.entry
    } catch (err) {
      if (!allowStale) throw err
      const reason = errorReasonOf(err)
      logger.warn('UI-defined agent failed full runtime compilation; returning degraded stale entry for allowStale caller', {
        agentId: row.agentId,
        version: row.version,
        reason,
      })
      reportRegistryError(err, 'agent_orchestrator.agent_definition_stale', {
        agentId: row.agentId,
        version: row.version,
      })
      return buildDegradedStaleAgentEntry(toCachedMeta(row), reason, {
        instructions: row.instructions,
        sampleInput,
      })
    }
  }

  return {
    async get(
      id: string,
      scope: AgentRegistryScope,
      options?: AgentRegistryGetOptions,
    ): Promise<AgentRegistryEntry | undefined> {
      const staticEntry = await getStaticAgent(id)
      if (staticEntry) return staticEntry
      if (!isReservedCustomAgentId(id)) return undefined
      if (!scope.tenantId || !scope.organizationId) return undefined

      const em = deps.getEm?.() ?? null
      if (!em) return undefined

      const includeSensitive = options?.includeSensitive === true
      const allowStale = options?.allowStale ?? !includeSensitive

      if (includeSensitive) {
        const row = await findOneWithDecryption(
          em,
          AgentDefinition,
          {
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            agentId: id,
            lifecycle: 'published',
            deletedAt: null,
          },
          undefined,
          { tenantId: scope.tenantId, organizationId: scope.organizationId },
        )
        if (!row) return undefined
        return compileFullRow(row, allowStale)
      }

      const cache = deps.getCache?.() ?? null
      const key = agentRegistryItemCacheKey(scope, id)
      let meta: CachedAgentDefinitionMeta | null = null
      if (cache) {
        try {
          const cached = await cache.get(key)
          if (cached && typeof cached === 'object' && !Array.isArray(cached)) {
            meta = cached as CachedAgentDefinitionMeta
          }
        } catch (err) {
          logger.warn('agentRegistry item cache read failed; falling back to DB', {
            agentId: id,
            error: err instanceof Error ? err.message : String(err),
          })
          reportRegistryError(err, 'agent_orchestrator.agent_registry_cache_read_failed', {
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            agentId: id,
          })
        }
      }

      if (!meta) {
        const row = await em.findOne(
          AgentDefinition,
          {
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            agentId: id,
            lifecycle: 'published',
            deletedAt: null,
          },
          { fields: NON_SENSITIVE_FIELDS },
        )
        if (!row) return undefined
        meta = toCachedMeta(row)
        if (cache) {
          try {
            await cache.set(key, meta, {
              ttl: AGENT_REGISTRY_ITEM_CACHE_TTL_MS,
              tags: agentRegistryCacheTags(scope, id),
            })
          } catch (err) {
            logger.warn('agentRegistry item cache write failed', {
              agentId: id,
              error: err instanceof Error ? err.message : String(err),
            })
            reportRegistryError(err, 'agent_orchestrator.agent_registry_cache_write_failed', {
              tenantId: scope.tenantId,
              organizationId: scope.organizationId,
              agentId: id,
            })
          }
        }
      }

      return compileMetaEntry(meta, allowStale)
    },

    async getDraft(id: string, scope: AgentRegistryScope): Promise<AgentRegistryEntry | undefined> {
      await loadStaticRegistry()
      if (!isReservedCustomAgentId(id)) return undefined
      if (!scope.tenantId || !scope.organizationId) return undefined

      const em = deps.getEm?.() ?? null
      if (!em) return undefined

      const row = await findOneWithDecryption(
        em,
        AgentDefinition,
        {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          agentId: id,
          lifecycle: 'draft',
          deletedAt: null,
        },
        undefined,
        { tenantId: scope.tenantId, organizationId: scope.organizationId },
      )
      if (!row) return undefined
      return compileFullRow(row, false)
    },

    async list(scope: AgentRegistryScope): Promise<AgentRegistryEntry[]> {
      const staticEntries = await listStaticAgents()
      if (!scope.tenantId || !scope.organizationId) return staticEntries

      const em = deps.getEm?.() ?? null
      if (!em) return staticEntries

      const cache = deps.getCache?.() ?? null
      const key = agentRegistryListCacheKey(scope)
      let metas: CachedAgentDefinitionMeta[] | null = null
      if (cache) {
        try {
          const cached = await cache.get(key)
          if (Array.isArray(cached)) {
            metas = cached as CachedAgentDefinitionMeta[]
          }
        } catch (err) {
          logger.warn('agentRegistry list cache read failed; falling back to DB', {
            error: err instanceof Error ? err.message : String(err),
          })
          reportRegistryError(err, 'agent_orchestrator.agent_registry_cache_read_failed', {
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
          })
        }
      }

      if (!metas) {
        const rows = await em.find(
          AgentDefinition,
          {
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            lifecycle: 'published',
            deletedAt: null,
          },
          {
            fields: NON_SENSITIVE_FIELDS,
            orderBy: { updatedAt: 'desc' },
          },
        )
        metas = rows.map((row) => toCachedMeta(row))
        if (cache) {
          try {
            await cache.set(key, metas, {
              ttl: AGENT_REGISTRY_LIST_CACHE_TTL_MS,
              tags: agentRegistryCacheTags(scope),
            })
          } catch (err) {
            logger.warn('agentRegistry list cache write failed', {
              error: err instanceof Error ? err.message : String(err),
            })
            reportRegistryError(err, 'agent_orchestrator.agent_registry_cache_write_failed', {
              tenantId: scope.tenantId,
              organizationId: scope.organizationId,
            })
          }
        }
      }

      const uiEntries = await Promise.all(metas.map((meta) => compileMetaEntry(meta, true)))
      return [...staticEntries, ...uiEntries]
    },

    async invalidate(scope: AgentRegistryScope, agentId?: string): Promise<void> {
      const cache = deps.getCache?.() ?? null
      if (!cache) return
      const tags = [
        `ao:agent_definitions:${scope.organizationId}`,
        ...(agentId ? [`ao:agent_definition:${scope.organizationId}:${agentId}`] : []),
      ]
      try {
        if (typeof cache.deleteByTags === 'function') {
          await cache.deleteByTags(tags)
        }
        if (typeof cache.delete === 'function') {
          await cache.delete(agentRegistryListCacheKey(scope))
          if (agentId) {
            await cache.delete(agentRegistryItemCacheKey(scope, agentId))
          }
        }
      } catch (error) {
        logger.warn('agentRegistry cache invalidation failed', {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          agentId: agentId ?? null,
          error: error instanceof Error ? error.message : String(error),
        })
        reportRegistryError(error, 'agent_orchestrator.agent_registry_cache_invalidation_failed', {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          ...(agentId ? { agentId } : {}),
        })
      }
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
