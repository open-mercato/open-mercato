/**
 * Workflows Module - Event Trigger Service
 *
 * Core service for evaluating and processing workflow event triggers.
 * Handles pattern matching, filter evaluation, context mapping, and workflow starting.
 */

import type { EntityManager } from '@mikro-orm/core'
import type { EntityManager as PostgreSqlEntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { CacheService } from '@open-mercato/cache'
import { matchEventPattern } from '@open-mercato/shared/lib/events/patterns'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { testLinearRegex } from '@open-mercato/shared/lib/regex/linear'
import { withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import {
  WorkflowEventTrigger,
  WorkflowDefinition,
  WorkflowInstance,
  type TriggerFilterCondition,
  type TriggerContextMapping,
  type WorkflowEventTriggerConfig,
  type WorkflowDefinitionTrigger,
} from '../data/entities'
import { startWorkflow, executeWorkflow } from './workflow-executor'
import { getAllCodeWorkflows } from './code-registry'
import { codeWorkflowUuid } from './find-definition'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('workflows').child({ component: 'event-trigger' })

// ============================================================================
// Types
// ============================================================================

export interface EventTriggerContext {
  eventName: string
  payload: Record<string, unknown>
  tenantId: string
  organizationId: string
}

export interface ProcessTriggersResult {
  triggered: number
  skipped: number
  errors: Array<{ triggerId: string; error: string }>
  instances: Array<{ triggerId: string; instanceId: string }>
}

/**
 * Unified trigger interface for both legacy (entity) and embedded (definition) triggers
 */
export interface UnifiedTrigger {
  id: string  // For legacy: entity ID, for embedded: `${definitionId}:${triggerId}`
  triggerId: string
  name: string
  description?: string | null
  eventPattern: string
  config: WorkflowEventTriggerConfig | null
  enabled: boolean
  priority: number
  workflowDefinitionId: string
  workflowId: string
  workflowVersion: number
  source: 'legacy' | 'embedded' | 'code'
  tenantId: string
  organizationId: string
}

interface CachedTriggers {
  triggers: UnifiedTrigger[]
  cachedAt: number
}

// Cache TTL: 5 minutes
const TRIGGER_CACHE_TTL = 5 * 60 * 1000

// ============================================================================
// Pattern Matching
// ============================================================================

// ============================================================================
// Filter Evaluation
// ============================================================================

const MAX_WORKFLOW_REGEX_PATTERN_LENGTH = 200
const MAX_WORKFLOW_REGEX_INPUT_LENGTH = 10_000

/**
 * Get a nested value from an object using dot notation.
 */
function getNestedValue(obj: unknown, path: string): unknown {
  if (obj === null || obj === undefined) return undefined

  const parts = path.split('.')
  let current: unknown = obj

  for (const part of parts) {
    if (current === null || current === undefined) return undefined
    if (typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[part]
  }

  return current
}

function getQuantifierEnd(pattern: string, index: number): number | null {
  const char = pattern[index]
  if (char === '*' || char === '+' || char === '?') return index
  if (char !== '{') return null

  const closeIndex = pattern.indexOf('}', index + 1)
  if (closeIndex === -1) return null

  const body = pattern.slice(index + 1, closeIndex)
  return /^[0-9]+(?:,[0-9]*)?$/.test(body) ? closeIndex : null
}

interface RegexGroupFrame {
  hasAlternation: boolean
  hasQuantifier: boolean
}

function isSafeWorkflowRegexPattern(pattern: string): boolean {
  if (pattern.length > MAX_WORKFLOW_REGEX_PATTERN_LENGTH) return false

  const groupStack: RegexGroupFrame[] = [{ hasAlternation: false, hasQuantifier: false }]
  let inCharClass = false
  let lastClosedGroup: RegexGroupFrame | null = null
  let lastAtomWasQuantified = false

  // Hand-written single-pass lexer: `index` is intentionally advanced inside the
  // loop body (escape pairs, `(?:` prefixes, multi-char quantifiers, lazy `?`) on
  // top of the `index += 1` update clause. Do not "simplify" these in-body writes.
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]

    if (char === '\\') {
      const next = pattern[index + 1]
      if (!inCharClass && (/[1-9]/.test(next ?? '') || (next === 'k' && pattern[index + 2] === '<'))) {
        return false
      }
      index += 1
      lastClosedGroup = null
      lastAtomWasQuantified = false
      continue
    }

    if (inCharClass) {
      if (char === ']') {
        inCharClass = false
        lastAtomWasQuantified = false
      }
      lastClosedGroup = null
      continue
    }

    if (char === '[') {
      inCharClass = true
      lastClosedGroup = null
      lastAtomWasQuantified = false
      continue
    }

    if (char === '(') {
      if (pattern[index + 1] === '?') {
        if (pattern[index + 2] !== ':') return false
        index += 2
      }

      groupStack.push({ hasAlternation: false, hasQuantifier: false })
      lastClosedGroup = null
      lastAtomWasQuantified = false
      continue
    }

    if (char === ')') {
      if (groupStack.length === 1) return false
      lastClosedGroup = groupStack.pop()!
      lastAtomWasQuantified = false
      continue
    }

    if (char === '|') {
      groupStack[groupStack.length - 1].hasAlternation = true
      lastClosedGroup = null
      lastAtomWasQuantified = false
      continue
    }

    const quantifierEnd = getQuantifierEnd(pattern, index)
    if (quantifierEnd !== null) {
      if (lastAtomWasQuantified) return false
      if (lastClosedGroup?.hasAlternation || lastClosedGroup?.hasQuantifier) return false

      groupStack[groupStack.length - 1].hasQuantifier = true
      lastClosedGroup = null
      lastAtomWasQuantified = true
      index = quantifierEnd

      if (pattern[index + 1] === '?') {
        index += 1
      }

      continue
    }

    lastClosedGroup = null
    lastAtomWasQuantified = false
  }

  return groupStack.length === 1 && !inCharClass
}

/**
 * Evaluate a single filter condition against the event payload.
 */
function evaluateCondition(condition: TriggerFilterCondition, payload: Record<string, unknown>): boolean {
  const value = getNestedValue(payload, condition.field)
  const expected = condition.value

  switch (condition.operator) {
    case 'eq':
      return value === expected

    case 'neq':
      return value !== expected

    case 'gt':
      return typeof value === 'number' && typeof expected === 'number' && value > expected

    case 'gte':
      return typeof value === 'number' && typeof expected === 'number' && value >= expected

    case 'lt':
      return typeof value === 'number' && typeof expected === 'number' && value < expected

    case 'lte':
      return typeof value === 'number' && typeof expected === 'number' && value <= expected

    case 'contains':
      if (typeof value === 'string' && typeof expected === 'string') {
        return value.includes(expected)
      }
      if (Array.isArray(value)) {
        return value.includes(expected)
      }
      return false

    case 'startsWith':
      return typeof value === 'string' && typeof expected === 'string' && value.startsWith(expected)

    case 'endsWith':
      return typeof value === 'string' && typeof expected === 'string' && value.endsWith(expected)

    case 'in':
      return Array.isArray(expected) && expected.includes(value)

    case 'notIn':
      return Array.isArray(expected) && !expected.includes(value)

    case 'exists':
      return value !== undefined && value !== null

    case 'notExists':
      return value === undefined || value === null

    case 'regex':
      if (typeof value !== 'string' || typeof expected !== 'string') return false
      if (value.length > MAX_WORKFLOW_REGEX_INPUT_LENGTH) return false
      if (!isSafeWorkflowRegexPattern(expected)) return false
      {
        const result = testLinearRegex(expected, value, {
          maxPatternLength: MAX_WORKFLOW_REGEX_PATTERN_LENGTH,
          maxInputLength: MAX_WORKFLOW_REGEX_INPUT_LENGTH,
        })
        return result.ok ? result.matched : false
      }

    default:
      return false
  }
}

/**
 * Evaluate all filter conditions against the event payload.
 * All conditions must pass (AND logic).
 */
export function evaluateFilterConditions(
  conditions: TriggerFilterCondition[] | undefined,
  payload: Record<string, unknown>
): boolean {
  if (!conditions || conditions.length === 0) return true

  return conditions.every(condition => evaluateCondition(condition, payload))
}

// ============================================================================
// Context Mapping
// ============================================================================

/**
 * Map event payload to workflow initial context.
 */
export function mapEventToContext(
  mapping: TriggerContextMapping[] | undefined,
  payload: Record<string, unknown>
): Record<string, unknown> {
  const context: Record<string, unknown> = {}

  if (!mapping || mapping.length === 0) return context

  for (const item of mapping) {
    const value = getNestedValue(payload, item.sourceExpression)
    context[item.targetKey] = value !== undefined ? value : item.defaultValue
  }

  return context
}

// ============================================================================
// Trigger Loading with Caching
// ============================================================================

// In-memory cache for triggers (per tenant/org).
// Park the Map on globalThis so the same compiled module loaded under two
// paths (a Next.js server chunk vs. a worker resolving the file through a
// different import root) shares one cache. Without this,
// `invalidateTriggerCache(...)` called from the PUT /api/workflows/definitions
// route clears its own copy while the wildcard event-trigger subscriber keeps
// reading a stale copy populated before the trigger was added — newly added
// triggers stay invisible for up to TRIGGER_CACHE_TTL. Mirrors the same
// workaround used by the modules registry and `getDiRegistrars()`.
const GLOBAL_TRIGGER_CACHE_KEY = '__openMercatoWorkflowTriggerCache__'

function getTriggerCache(): Map<string, CachedTriggers> {
  const existing = (globalThis as any)[GLOBAL_TRIGGER_CACHE_KEY] as
    | Map<string, CachedTriggers>
    | undefined
  if (existing) return existing
  const created = new Map<string, CachedTriggers>()
  ;(globalThis as any)[GLOBAL_TRIGGER_CACHE_KEY] = created
  return created
}

function getCacheKey(tenantId: string, organizationId: string): string {
  return `${tenantId}:${organizationId}`
}

/**
 * Load legacy triggers from WorkflowEventTrigger entity table.
 * For backward compatibility with existing triggers.
 */
async function loadLegacyTriggers(
  em: EntityManager,
  tenantId: string,
  organizationId: string
): Promise<UnifiedTrigger[]> {
  const postgresEm = em as unknown as PostgreSqlEntityManager
  const legacyTriggers = await findWithDecryption(
    postgresEm,
    WorkflowEventTrigger,
    {
      tenantId,
      organizationId,
      enabled: true,
      deletedAt: null,
    },
    {
      orderBy: { priority: 'DESC', createdAt: 'ASC' },
    },
    { tenantId, organizationId },
  )

  // Get definitions for these triggers to get workflowId
  const definitionIds = [...new Set(legacyTriggers.map(t => t.workflowDefinitionId))]
  const definitions = definitionIds.length > 0 ? await findWithDecryption(postgresEm, WorkflowDefinition, {
    id: { $in: definitionIds },
    tenantId,
    organizationId,
    enabled: true,
    deletedAt: null,
  }, {}, { tenantId, organizationId }) : []
  const definitionMap = new Map(definitions.map(d => [d.id, d]))

  return legacyTriggers
    .filter(t => definitionMap.has(t.workflowDefinitionId))
    .map(t => {
      const def = definitionMap.get(t.workflowDefinitionId)!
      return {
        id: t.id,
        triggerId: t.id,
        name: t.name,
        description: t.description,
        eventPattern: t.eventPattern,
        config: t.config ?? null,
        enabled: t.enabled,
        priority: t.priority,
        workflowDefinitionId: t.workflowDefinitionId,
        workflowId: def.workflowId,
        workflowVersion: def.version,
        source: 'legacy' as const,
        tenantId: t.tenantId,
        organizationId: t.organizationId,
      }
    })
}

/**
 * Load embedded triggers from workflow definitions.
 * New triggers are embedded directly in the definition JSONB.
 *
 * Also returns the set of every non-deleted DB definition's `workflowId` — even
 * those with no triggers — so the caller can let a materialized (customized)
 * definition suppress its code-registry counterpart regardless of whether the
 * customization kept any triggers (#4425).
 *
 * Versions of a workflow coexist as separate rows, and publishing copies the
 * triggers into the new row while the previous one stays enabled for the
 * instances and pinned callers still running it. Triggers are therefore taken
 * only from the database row an unpinned start resolves to
 * (`findWorkflowDefinition`): the highest enabled, published version. Projecting every enabled row would
 * start one instance per version for a single event.
 */
async function loadEmbeddedTriggers(
  em: EntityManager,
  tenantId: string,
  organizationId: string
): Promise<{ triggers: UnifiedTrigger[]; workflowIds: Set<string> }> {
  const postgresEm = em as unknown as PostgreSqlEntityManager
  // Load all definitions so disabled customizations still shadow their code
  // counterpart. Only the resolved version of each workflow contributes
  // embedded triggers below.
  const definitions = await findWithDecryption(
    postgresEm,
    WorkflowDefinition,
    {
      tenantId,
      organizationId,
      deletedAt: null,
    },
    {},
    { tenantId, organizationId },
  )

  const triggers: UnifiedTrigger[] = []
  const workflowIds = new Set<string>()
  const resolvedVersions = new Map<string, WorkflowDefinition>()

  for (const def of definitions) {
    workflowIds.add(def.workflowId)
    if (!def.enabled || def.lifecycle !== 'published') continue

    const resolved = resolvedVersions.get(def.workflowId)
    if (!resolved || def.version > resolved.version) {
      resolvedVersions.set(def.workflowId, def)
    }
  }

  for (const def of resolvedVersions.values()) {
    const embeddedTriggers = def.definition?.triggers as WorkflowDefinitionTrigger[] | undefined
    if (!embeddedTriggers || embeddedTriggers.length === 0) continue

    for (const trigger of embeddedTriggers) {
      if (!trigger.enabled) continue

      triggers.push({
        id: `${def.id}:${trigger.triggerId}`,
        triggerId: trigger.triggerId,
        name: trigger.name,
        description: trigger.description ?? null,
        eventPattern: trigger.eventPattern,
        config: trigger.config ?? null,
        enabled: trigger.enabled,
        priority: trigger.priority,
        workflowDefinitionId: def.id,
        workflowId: def.workflowId,
        workflowVersion: def.version,
        source: 'embedded' as const,
        tenantId,
        organizationId,
      })
    }
  }

  return { triggers, workflowIds }
}

/**
 * Project triggers declared on code-defined workflows into UnifiedTriggers.
 *
 * Code workflows live only in the in-memory registry, so their `triggers`
 * arrays never reached the DB-backed loaders — a code-declared trigger was inert
 * until an operator ran `POST …/code:<id>/customize` to materialize the
 * definition into a `workflow_definitions` row (#4425). This projects them
 * directly. It is synchronous (no DB) and scoped to the caller's tenant/org via
 * the deterministic virtual definition id, matching what `startWorkflow`
 * persists as the instance's `definitionId` so the concurrency limit counts
 * correctly.
 *
 * `dbBackedWorkflowIds` are workflowIds already contributed by the legacy or
 * embedded (DB) sources; a code workflow whose id appears there is skipped so a
 * customized DB override wins and its trigger is not double-registered.
 */
export function loadCodeTriggers(
  tenantId: string,
  organizationId: string,
  dbBackedWorkflowIds: Set<string>,
): UnifiedTrigger[] {
  const triggers: UnifiedTrigger[] = []

  for (const codeDef of getAllCodeWorkflows()) {
    if (!codeDef.enabled) continue
    if (dbBackedWorkflowIds.has(codeDef.workflowId)) continue

    const embeddedTriggers = codeDef.definition?.triggers
    if (!embeddedTriggers || embeddedTriggers.length === 0) continue

    const definitionId = codeWorkflowUuid(codeDef.workflowId)
    for (const trigger of embeddedTriggers) {
      if (!trigger.enabled) continue

      triggers.push({
        id: `code:${codeDef.workflowId}:${trigger.triggerId}`,
        triggerId: trigger.triggerId,
        name: trigger.name,
        description: trigger.description ?? null,
        eventPattern: trigger.eventPattern,
        config: (trigger.config ?? null) as WorkflowEventTriggerConfig | null,
        enabled: trigger.enabled,
        priority: trigger.priority,
        workflowDefinitionId: definitionId,
        workflowId: codeDef.workflowId,
        workflowVersion: codeDef.version,
        source: 'code' as const,
        tenantId,
        organizationId,
      })
    }
  }

  return triggers
}

/**
 * Load all enabled triggers for a tenant/organization with caching.
 * Merges legacy (entity), embedded (definition), and code-registry triggers;
 * a DB-backed source for a given workflowId takes precedence over its code
 * trigger so `customize` semantics are preserved.
 */
export async function loadTriggersForTenant(
  em: EntityManager,
  tenantId: string,
  organizationId: string,
  cacheService?: CacheService
): Promise<UnifiedTrigger[]> {
  const cacheKey = getCacheKey(tenantId, organizationId)
  const cache = getTriggerCache()

  // Check in-memory cache
  const cached = cache.get(cacheKey)
  if (cached && Date.now() - cached.cachedAt < TRIGGER_CACHE_TTL) {
    return cached.triggers
  }

  // Load from both DB sources
  const [legacyTriggers, embedded] = await Promise.all([
    loadLegacyTriggers(em, tenantId, organizationId),
    loadEmbeddedTriggers(em, tenantId, organizationId),
  ])
  const embeddedTriggers = embedded.triggers

  // Project code-registry triggers, letting any DB-backed definition for the
  // same workflowId win (preserves `customize` override semantics — including
  // a customization that removed its triggers).
  const dbBackedWorkflowIds = new Set<string>([
    ...embedded.workflowIds,
    ...legacyTriggers.map((t) => t.workflowId),
  ])
  const codeTriggers = loadCodeTriggers(tenantId, organizationId, dbBackedWorkflowIds)

  // Merge and sort by priority (higher first)
  const allTriggers = [...legacyTriggers, ...embeddedTriggers, ...codeTriggers]
    .sort((a, b) => b.priority - a.priority)

  // Update cache
  cache.set(cacheKey, {
    triggers: allTriggers,
    cachedAt: Date.now(),
  })

  return allTriggers
}

/**
 * Invalidate trigger cache for a tenant/organization.
 * Call this when:
 * - Legacy triggers are created/updated/deleted
 * - Workflow definitions with embedded triggers are created/updated/deleted
 */
export function invalidateTriggerCache(tenantId: string, organizationId?: string): void {
  const cache = getTriggerCache()
  if (organizationId) {
    // Invalidate specific org
    const cacheKey = getCacheKey(tenantId, organizationId)
    cache.delete(cacheKey)
  } else {
    // Invalidate all orgs for tenant
    for (const key of cache.keys()) {
      if (key.startsWith(`${tenantId}:`)) {
        cache.delete(key)
      }
    }
  }
}

// ============================================================================
// Trigger Matching
// ============================================================================

/**
 * Find all triggers that match an event.
 */
export async function findMatchingTriggers(
  em: EntityManager,
  context: EventTriggerContext
): Promise<UnifiedTrigger[]> {
  const triggers = await loadTriggersForTenant(
    em,
    context.tenantId,
    context.organizationId
  )

  return triggers.filter(trigger => {
    // Check event pattern
    if (!matchEventPattern(context.eventName, trigger.eventPattern)) {
      return false
    }

    // Check filter conditions
    if (!evaluateFilterConditions(trigger.config?.filterConditions, context.payload)) {
      return false
    }

    return true
  })
}

// ============================================================================
// Trigger Processing
// ============================================================================

// Open debounce windows for triggers configured with `debounceMs`, keyed by
// tenant/org/trigger/entity and holding the timestamp each window closes at.
// Parked on globalThis for the same reason as the trigger cache above: the
// compiled module can be loaded under two import roots (a Next.js server chunk
// vs. a worker), and a module-local Map would debounce each copy separately —
// halving the effective window whenever both copies see the same event stream.
// The state is still per process: a deployment running several app or worker
// processes debounces independently in each one, so the guard bounds trigger
// storms per process rather than cluster-wide.
const GLOBAL_TRIGGER_DEBOUNCE_KEY = '__openMercatoWorkflowTriggerDebounce__'

// Cap on tracked keys so a long-lived worker cannot grow the Map without bound;
// mirrors the prune step in query_index's `markAutoReindexScheduled`.
const TRIGGER_DEBOUNCE_MAX_KEYS = 5000

type GlobalWithTriggerDebounce = typeof globalThis & {
  [GLOBAL_TRIGGER_DEBOUNCE_KEY]?: Map<string, number>
}

function getTriggerDebounceState(): Map<string, number> {
  const globalScope = globalThis as GlobalWithTriggerDebounce
  if (!globalScope[GLOBAL_TRIGGER_DEBOUNCE_KEY]) {
    globalScope[GLOBAL_TRIGGER_DEBOUNCE_KEY] = new Map<string, number>()
  }
  return globalScope[GLOBAL_TRIGGER_DEBOUNCE_KEY]
}

// Entries store their own expiry rather than their start, so pruning never has
// to assume one shared window length: `debounceMs` is per trigger and ranges
// from 0 to the validator's one-hour ceiling, and expiring a one-hour window
// because a 100 ms trigger happened to run the prune would silently reopen it.
function pruneTriggerDebounceState(state: Map<string, number>, now: number): void {
  if (state.size < TRIGGER_DEBOUNCE_MAX_KEYS) return

  for (const [key, expiresAt] of state) {
    if (expiresAt <= now) state.delete(key)
  }

  if (state.size < TRIGGER_DEBOUNCE_MAX_KEYS) return

  const oldestKey = state.keys().next().value
  if (oldestKey !== undefined) state.delete(oldestKey)
}

/**
 * Resolve the debounce window a trigger/event pair shares, or `null` when the
 * trigger has no debounce configured.
 *
 * The key includes the event payload's `id` so the window is per trigger *and*
 * per entity — rapid updates to two different records still start two
 * workflows. Tenant and organization are part of the key because code-defined
 * triggers reuse one id across every tenant.
 */
function resolveTriggerDebounceWindow(
  trigger: UnifiedTrigger,
  payload: Record<string, unknown>,
): { key: string; debounceMs: number } | null {
  const debounceMs = trigger.config?.debounceMs

  if (!debounceMs || debounceMs <= 0) return null

  // Accept numeric ids too: falling back to the shared `*` bucket would collapse
  // every record under one key and suppress workflows for unrelated entities.
  const rawPayloadId = payload?.id
  const payloadId =
    typeof rawPayloadId === 'string' ? rawPayloadId
    : typeof rawPayloadId === 'number' ? String(rawPayloadId)
    : null

  return { key: `${trigger.tenantId}:${trigger.organizationId}:${trigger.id}:${payloadId ?? '*'}`, debounceMs }
}

/**
 * Check whether this event falls inside the trigger's debounce window, opening
 * a fresh window when it does not.
 *
 * Leading-edge semantics: the first event fires the workflow and opens the
 * window; repeats inside it are dropped. This matches the two other
 * `debounceMs` implementations in the codebase (`markAutoReindexScheduled` in
 * query_index, `NotificationDispatcher.shouldDebounce` in the UI package) and
 * needs no timer that would have to survive a process restart.
 *
 * The window is opened here rather than after the workflow starts so that
 * nothing awaits between reading and writing it — two events racing through
 * `processEventTriggers` must not both observe an empty window. An attempt that
 * does not go on to start a workflow closes its window again via
 * `releaseTriggerDebounceWindow`, so only a real start keeps one open.
 */
function shouldDebounceTrigger(trigger: UnifiedTrigger, payload: Record<string, unknown>): boolean {
  const debounceWindow = resolveTriggerDebounceWindow(trigger, payload)

  if (!debounceWindow) return false

  const state = getTriggerDebounceState()
  const now = Date.now()
  const expiresAt = state.get(debounceWindow.key)

  if (expiresAt !== undefined && now < expiresAt) return true

  pruneTriggerDebounceState(state, now)
  state.delete(debounceWindow.key)
  state.set(debounceWindow.key, now + debounceWindow.debounceMs)
  return false
}

/**
 * Close a window `shouldDebounceTrigger` opened for an event that never started
 * a workflow — the concurrency limit blocked it, or mapping/starting threw.
 * Leaving it open would let one blocked or failed attempt suppress every later
 * event for the same record until the window elapsed, which at the validator's
 * one-hour ceiling means an hour of silently dropped starts.
 */
function releaseTriggerDebounceWindow(trigger: UnifiedTrigger, payload: Record<string, unknown>): void {
  const debounceWindow = resolveTriggerDebounceWindow(trigger, payload)

  if (!debounceWindow) return

  getTriggerDebounceState().delete(debounceWindow.key)
}

/**
 * Clear all debounce windows. Test-only seam — production code relies on the
 * windows expiring on their own.
 */
export function resetTriggerDebounceState(): void {
  getTriggerDebounceState().clear()
}

const TRIGGER_CONCURRENCY_LOCK_NAMESPACE = 'workflows_event_trigger_concurrency'
const TRIGGER_CONCURRENCY_LOCK_MAX_HOLDERS = 4

function buildConcurrencyLockKey(trigger: UnifiedTrigger): string {
  return `${TRIGGER_CONCURRENCY_LOCK_NAMESPACE}:${trigger.tenantId}:${trigger.organizationId}:${trigger.workflowDefinitionId}`
}

/**
 * Check if max concurrent instances limit is reached.
 */
async function checkConcurrencyLimit(
  em: EntityManager,
  trigger: UnifiedTrigger
): Promise<boolean> {
  const maxInstances = trigger.config?.maxConcurrentInstances

  if (!maxInstances || maxInstances <= 0) return true // No limit

<<<<<<< HEAD
  // Count running instances for this trigger's workflow definition
=======
  // Count active instances for this trigger's workflow definition
>>>>>>> f58bd30b4a (fix(workflows): enforce event trigger maxConcurrentInstances under concurrency (#13994) (#14506))
  const runningCount = await em.count(WorkflowInstance, {
    definitionId: trigger.workflowDefinitionId,
    status: { $in: ['RUNNING', 'WAITING_FOR_ACTIVITIES'] },
    tenantId: trigger.tenantId,
    organizationId: trigger.organizationId,
    deletedAt: null,
  })

  return runningCount < maxInstances
}

/**
 * Process all matching triggers for an event and start workflows.
 */
export async function processEventTriggers(
  em: EntityManager,
  container: AwilixContainer,
  context: EventTriggerContext
): Promise<ProcessTriggersResult> {
  const result: ProcessTriggersResult = {
    triggered: 0,
    skipped: 0,
    errors: [],
    instances: [],
  }

  // Find matching triggers
  const triggers = await findMatchingTriggers(em, context)

  if (triggers.length === 0) {
    return result
  }

  // Process each trigger (definitions already validated during loading)
  for (const trigger of triggers) {
    let startedWorkflow = false
    try {
      // Check debounce window before any DB work
      if (shouldDebounceTrigger(trigger, context.payload)) {
        logger.debug('Skipping trigger: inside debounce window', { triggerId: trigger.id, triggerName: trigger.name, debounceMs: trigger.config?.debounceMs })
        result.skipped++
        continue
      }

      // Check concurrency limit
      const canStart = await checkConcurrencyLimit(em, trigger)
      if (!canStart) {
        logger.debug('Skipping trigger: max concurrent instances reached', { triggerId: trigger.id, triggerName: trigger.name })
        releaseTriggerDebounceWindow(trigger, context.payload)
        result.skipped++
        continue
      }

      // Map event payload to workflow context
      const mappedContext = mapEventToContext(trigger.config?.contextMapping, context.payload)

      // Extract entity info from payload for metadata
      const payloadId = context.payload?.id as string | undefined
      const payloadEntityType = context.payload?.entityType as string | undefined

      // Include event metadata and payload in context
      const initialContext = {
        // Include raw event payload fields (e.g., id, organizationId, tenantId)
        ...context.payload,
        // Override with explicit mappings if provided
        ...mappedContext,
        __trigger: {
          triggerId: trigger.id,
          triggerName: trigger.name,
          eventName: context.eventName,
          eventPayload: context.payload,
          triggeredAt: new Date().toISOString(),
          source: trigger.source,
        },
      }

<<<<<<< HEAD
      // Start workflow
      const instance = await startWorkflow(em, {
=======
      const startOptions = {
>>>>>>> f58bd30b4a (fix(workflows): enforce event trigger maxConcurrentInstances under concurrency (#13994) (#14506))
        workflowId: trigger.workflowId,
        version: trigger.workflowVersion,
        initialContext,
        metadata: {
          initiatedBy: `trigger:${trigger.id}`,
          // Include entityId and entityType for widget discovery
          entityId: payloadId,
          entityType: payloadEntityType || trigger.config?.entityType,
          labels: {
            trigger_id: trigger.id,
            trigger_name: trigger.name,
            event_name: context.eventName,
            trigger_source: trigger.source,
          },
        },
        tenantId: context.tenantId,
        organizationId: context.organizationId,
<<<<<<< HEAD
      })

=======
      }

      // Start workflow. When maxConcurrentInstances is configured, serialize the
      // active-run count and start insert under a transaction-level advisory lock
      // per workflow definition and organization so concurrent events cannot
      // observe a stale count and exceed the limit.
      const hasConcurrencyLimit =
        typeof trigger.config?.maxConcurrentInstances === 'number' &&
        trigger.config.maxConcurrentInstances > 0

      const instance = hasConcurrencyLimit
        ? await withAdvisoryXactLock(
            em as unknown as PostgreSqlEntityManager,
            buildConcurrencyLockKey(trigger),
            async (txEm) => {
              const canStart = await checkConcurrencyLimit(txEm, trigger)
              if (!canStart) return null
              return startWorkflow(
                txEm,
                { ...startOptions, deferLifecycleEventsUntilCommit: true },
                container,
              )
            },
            { maxConcurrentHolders: TRIGGER_CONCURRENCY_LOCK_MAX_HOLDERS },
          )
        : await startWorkflow(em, startOptions, container)

      if (!instance) {
        logger.debug('Skipping trigger: max concurrent instances reached', { triggerId: trigger.id, triggerName: trigger.name })
        releaseTriggerDebounceWindow(trigger, context.payload)
        result.skipped++
        continue
      }
>>>>>>> f58bd30b4a (fix(workflows): enforce event trigger maxConcurrentInstances under concurrency (#13994) (#14506))
      startedWorkflow = true
      result.triggered++
      result.instances.push({
        triggerId: trigger.id,
        instanceId: instance.id,
      })

      // Execute workflow asynchronously (don't wait)
      executeWorkflow(
        em.fork(),
        container,
        instance.id,
        undefined
      ).catch(err => {
        logger.error('Error executing workflow', { instanceId: instance.id, err })
      })

    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      logger.error('Error processing trigger', { triggerId: trigger.id, triggerName: trigger.name, err: error })
      if (!startedWorkflow) releaseTriggerDebounceWindow(trigger, context.payload)
      result.errors.push({
        triggerId: trigger.id,
        error: errorMessage,
      })
    }
  }

  return result
}
