import type { EntityManager } from '@mikro-orm/core'
import type { EntityManager as PostgreSqlEntityManager } from '@mikro-orm/postgresql'
import { runWithCacheTenant, type CacheStrategy } from '@open-mercato/cache'
import type { EventBus } from '@open-mercato/events'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { BusinessRule, RuleExecutionLog, type RuleType } from '../data/entities'
import * as ruleEvaluator from './rule-evaluator'
import * as actionExecutor from './action-executor'
import type { RuleEvaluationContext } from './rule-evaluator'
import type { ActionContext, ActionExecutionDeps, ActionExecutionOutcome } from './action-executor'
import type { RbacService } from '../../auth/services/rbacService'
import { ruleEngineContextSchema, ruleDiscoveryOptionsSchema, directRuleExecutionContextSchema, ruleIdExecutionContextSchema } from '../data/validators'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  getCurrentRuleTriggerChain,
  runWithRuleTriggerChain,
  type RuleTriggerChainState,
  validateRuleTriggerGuard,
} from './trigger-guard'

const logger = createLogger('business_rules').child({ component: 'rule-engine' })

/**
 * Constants
 */
const DEFAULT_ENTITY_ID = 'unknown'
const RULE_TYPE_GUARD = 'GUARD'
const EXECUTION_RESULT_ERROR = 'ERROR'
const EXECUTION_RESULT_SUCCESS = 'SUCCESS'
const EXECUTION_RESULT_FAILURE = 'FAILURE'

/**
 * Execution limits
 */
const MAX_RULES_PER_EXECUTION = 100
const MAX_SINGLE_RULE_TIMEOUT_MS = 30000  // 30 seconds
const MAX_TOTAL_EXECUTION_TIMEOUT_MS = 60000  // 60 seconds
const RULE_DISCOVERY_CACHE_TTL = 5 * 60 * 1000

/**
 * Rule execution context
 */
export interface RuleEngineContext {
  entityType: string
  entityId?: string
  eventType?: string
  data: any
  user?: {
    id?: string
    email?: string
    role?: string
    [key: string]: any
  }
  tenant?: {
    id?: string
    [key: string]: any
  }
  organization?: {
    id?: string
    [key: string]: any
  }
  tenantId: string
  organizationId: string
  executedBy?: string
  dryRun?: boolean
  /**
   * Evaluate the conditions but do NOT run the rule's success/failure actions.
   * When `dryRun` is true, actions are also skipped to prevent live side effects
   * while execution logs and failure notifications are suppressed.
   */
  skipActions?: boolean
  [key: string]: any
}

/**
 * Single rule execution result
 */
export interface RuleExecutionResult {
  rule: BusinessRule
  conditionResult: boolean
  actionsExecuted: ActionExecutionOutcome | null
  executionTime: number
  error?: string
  logId?: string  // Database log ID (if logged)
}

/**
 * Overall rule engine result
 */
export interface RuleEngineResult {
  allowed: boolean
  executedRules: RuleExecutionResult[]
  totalExecutionTime: number
  errors?: string[]
  logIds?: string[]
}

/**
 * Rule discovery options
 */
export interface RuleDiscoveryOptions {
  entityType: string
  eventType?: string
  tenantId: string
  organizationId: string
  ruleType?: RuleType
}

type CachedRuleDiscovery = {
  ruleIds: string[]
}

export type RuleDiscoveryCache = Pick<CacheStrategy, 'get' | 'set' | 'deleteByTags'>

export type RuleDiscoveryCacheOptions = {
  cache?: RuleDiscoveryCache | null
}

function normalizeCachePart(value: string | null | undefined): string {
  return encodeURIComponent(value?.trim() || '*')
}

function getRuleDiscoveryCacheKey(options: RuleDiscoveryOptions): string {
  return [
    normalizeCachePart(options.tenantId),
    normalizeCachePart(options.organizationId),
    normalizeCachePart(options.entityType),
    normalizeCachePart(options.eventType),
    normalizeCachePart(options.ruleType),
  ].join(':')
}

function isCachedRuleDiscovery(value: unknown): value is CachedRuleDiscovery {
  if (!value || typeof value !== 'object') return false
  const ruleIds = (value as CachedRuleDiscovery).ruleIds
  return Array.isArray(ruleIds) && ruleIds.every((entry) => typeof entry === 'string')
}

export function isRuleDiscoveryCache(value: unknown): value is RuleDiscoveryCache {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<RuleDiscoveryCache>
  return (
    typeof candidate.get === 'function'
    && typeof candidate.set === 'function'
    && typeof candidate.deleteByTags === 'function'
  )
}

export function resolveBusinessRuleDiscoveryCache(resolve: (token: string) => unknown): RuleDiscoveryCache | null {
  try {
    const cache = resolve('cache')
    return isRuleDiscoveryCache(cache) ? cache : null
  } catch {
    return null
  }
}

export function resolveBusinessRuleRbacService(resolve: (token: string) => unknown): RbacService | undefined {
  try {
    const rbacService = resolve('rbacService')
    return rbacService ? rbacService as RbacService : undefined
  } catch {
    return undefined
  }
}

export function resolveBusinessRuleEventBus(resolve: (token: string) => unknown): Pick<EventBus, 'emitEvent'> | null {
  try {
    const bus = resolve('eventBus') as Partial<EventBus> | null | undefined
    return bus && typeof bus.emitEvent === 'function' ? (bus as Pick<EventBus, 'emitEvent'>) : null
  } catch {
    return null
  }
}

function getRuleDiscoveryCacheTags(options: Pick<RuleDiscoveryOptions, 'organizationId'>): string[] {
  return [
    'business_rules:discovery',
    `business_rules:discovery:organization:${options.organizationId}`,
  ]
}

async function getCachedRuleDiscovery(
  cache: RuleDiscoveryCache | null | undefined,
  options: RuleDiscoveryOptions,
): Promise<CachedRuleDiscovery | null> {
  if (!cache) return null

  let value: unknown
  try {
    value = await runWithCacheTenant(options.tenantId, () =>
      cache.get(getRuleDiscoveryCacheKey(options))
    )
  } catch (error) {
    logger.warn('Failed to read rule discovery cache', { err: error })
    return null
  }

  return isCachedRuleDiscovery(value) ? value : null
}

async function cacheRuleDiscovery(
  cache: RuleDiscoveryCache | null | undefined,
  options: RuleDiscoveryOptions,
  rules: BusinessRule[],
): Promise<void> {
  if (!cache) return

  const ruleIds = rules
    .map((rule) => rule.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)

  if (ruleIds.length !== rules.length) return

  try {
    await runWithCacheTenant(options.tenantId, () =>
      cache.set(
        getRuleDiscoveryCacheKey(options),
        { ruleIds },
        {
          ttl: RULE_DISCOVERY_CACHE_TTL,
          tags: getRuleDiscoveryCacheTags(options),
        },
      )
    )
  } catch (error) {
    logger.warn('Failed to write rule discovery cache', { err: error })
  }
}

export async function invalidateBusinessRuleDiscoveryCache(
  cache: RuleDiscoveryCache | null | undefined,
  tenantId?: string | null,
  organizationId?: string | null,
): Promise<void> {
  if (!cache) return

  const normalizedTenantId = tenantId?.trim()
  const normalizedOrganizationId = organizationId?.trim()

  if (!normalizedTenantId) {
    return
  }

  const tags = normalizedOrganizationId
    ? [`business_rules:discovery:organization:${normalizedOrganizationId}`]
    : ['business_rules:discovery']

  try {
    await runWithCacheTenant(normalizedTenantId, () => cache.deleteByTags(tags))
  } catch (error) {
    logger.warn('Failed to invalidate rule discovery cache', { err: error })
  }
}

export type RuleEngineExecutionOptions = {
  eventBus?: Pick<EventBus, 'emitEvent'> | null
  cache?: RuleDiscoveryCache | null
  rbacService?: RbacService
  signal?: AbortSignal
  triggerChain?: RuleTriggerChainState
}

type RuleExecutionFailedPayload = {
  ruleId: string
  ruleRecordId?: string
  ruleName: string
  entityType?: string | null
  errorMessage?: string | null
  tenantId: string
  organizationId?: string | null
}

/**
 * Direct rule execution context (for executing a specific rule by ID)
 */
export interface DirectRuleExecutionContext {
  ruleId: string  // Database UUID of the rule
  data: any
  user?: {
    id?: string
    email?: string
    role?: string
    [key: string]: any
  }
  tenantId: string
  organizationId: string
  executedBy?: string
  dryRun?: boolean
  /** See `RuleEngineContext.skipActions`. */
  skipActions?: boolean
  // Optional for logging (falls back to rule's entityType)
  entityType?: string
  entityId?: string
  eventType?: string
}

/**
 * Direct rule execution result
 */
export interface DirectRuleExecutionResult {
  success: boolean
  ruleId: string
  ruleName: string
  conditionResult: boolean
  actionsExecuted: ActionExecutionOutcome | null
  executionTime: number
  error?: string
  logId?: string
}

/**
 * Context for executing a rule by its string rule_id identifier
 * Unlike DirectRuleExecutionContext which uses database UUID,
 * this uses the string identifier (e.g., "workflow_checkout_inventory_available")
 */
export interface RuleIdExecutionContext {
  ruleId: string  // String identifier (e.g., "workflow_checkout_inventory_available")
  data: any
  user?: {
    id?: string
    email?: string
    role?: string
    [key: string]: any
  }
  tenantId: string
  organizationId: string
  executedBy?: string
  dryRun?: boolean
  /** See `RuleEngineContext.skipActions`. */
  skipActions?: boolean
  entityType?: string
  entityId?: string
  eventType?: string
}

/**
 * Execute an async function with an AbortController-backed timeout so timed-out
 * loops and in-flight HTTP calls stop deterministically instead of continuing
 * detached against a shared EntityManager.
 */
async function withAbortableTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  errorMessage: string,
  parentSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController()
  let timeoutId: ReturnType<typeof setTimeout> | undefined

  const onParentAbort = () => {
    controller.abort(
      parentSignal?.reason instanceof Error
        ? parentSignal.reason
        : new Error(`${errorMessage} (aborted)`),
    )
  }

  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort()
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }
  }

  const timeoutError = new Error(`${errorMessage} (timeout: ${timeoutMs}ms)`)
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      controller.abort(timeoutError)
      reject(timeoutError)
    }, timeoutMs)
  })

  const innerPromise = fn(controller.signal)
  // Prevent unhandled rejection if innerPromise settles after timeoutPromise rejects.
  innerPromise.catch(() => undefined)

  try {
    return await Promise.race([innerPromise, timeoutPromise])
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId)
    if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort)
  }
}

function summarizeActionErrors(actionsExecuted: ActionExecutionOutcome): string | null {
  const failedActions = actionsExecuted.results.filter((r) => !r.success)
  const hasActionFailure =
    failedActions.length > 0 || (actionsExecuted.errors != null && actionsExecuted.errors.length > 0)
  if (!hasActionFailure) return null

  if (actionsExecuted.errors && actionsExecuted.errors.length > 0) {
    return actionsExecuted.errors.join('; ')
  }
  return failedActions
    .map((r) =>
      r.error
        ? `Action ${r.action.type}: ${r.error}`
        : `Action ${r.action.type} failed`,
    )
    .join('; ')
}

/**
 * Execute all applicable rules for the given context
 */
export async function executeRules(
  em: EntityManager,
  context: RuleEngineContext,
  options: RuleEngineExecutionOptions = {}
): Promise<RuleEngineResult> {
  // Validate input
  const validation = ruleEngineContextSchema.safeParse(context)
  if (!validation.success) {
    const validationErrors = validation.error.issues.map(e => `${e.path.join('.')}: ${e.message}`)
    return {
      allowed: false,
      executedRules: [],
      totalExecutionTime: 0,
      errors: validationErrors,
    }
  }

  const startTime = Date.now()
  const executedRules: RuleExecutionResult[] = []
  const errors: string[] = []
  const logIds: string[] = []

  try {
    // Discover applicable rules
    const rules = await findApplicableRules(em, {
      entityType: context.entityType,
      eventType: context.eventType,
      tenantId: context.tenantId,
      organizationId: context.organizationId,
    }, { cache: options.cache })

    // Check rule count limit
    if (rules.length > MAX_RULES_PER_EXECUTION) {
      errors.push(
        `Rule count limit exceeded: ${rules.length} rules found, maximum is ${MAX_RULES_PER_EXECUTION}`
      )
      return {
        allowed: false,
        executedRules: [],
        totalExecutionTime: Date.now() - startTime,
        errors,
      }
    }

    // Rules already sorted by database query (priority DESC, ruleId ASC)
    // Execute each rule with an abortable total timeout
    await withAbortableTimeout(
      async (totalSignal) => {
        for (const rule of rules) {
          if (totalSignal.aborted) break

          try {
            const ruleResult = await executeSingleRule(em, rule, context, {
              ...options,
              signal: totalSignal,
            })
            if (totalSignal.aborted) break
            executedRules.push(ruleResult)

            if (ruleResult.logId) {
              logIds.push(ruleResult.logId)
            }

            if (ruleResult.error) {
              errors.push(
                `Rule execution failed [ruleId=${rule.ruleId}, type=${rule.ruleType}, entityType=${context.entityType}]: ${ruleResult.error}`
              )
            }
          } catch (error) {
            if (totalSignal.aborted) break
            const errorMessage = error instanceof Error ? error.message : String(error)
            logger.error('Unexpected error in rule execution', {
              ruleId: rule.ruleId,
              ruleType: rule.ruleType,
              entityType: context.entityType,
              err: error,
            })
            getTelemetryRuntime()?.reportError(error, {
              module: 'business_rules',
              code: 'business_rules.rule_execution_unexpected_error',
              attributes: { ruleId: rule.ruleId, entityType: context.entityType },
            })
            errors.push(
              `Unexpected error in rule execution [ruleId=${rule.ruleId}, type=${rule.ruleType}]: ${errorMessage}`
            )

            if (!context.dryRun) {
              await emitRuleExecutionFailed(options.eventBus, {
                ruleId: rule.ruleId,
                ruleRecordId: rule.id,
                ruleName: rule.ruleName,
                entityType: context.entityType ?? null,
                errorMessage,
                tenantId: context.tenantId,
                organizationId: context.organizationId ?? null,
              }, context)
            }

            executedRules.push({
              rule,
              conditionResult: false,
              actionsExecuted: null,
              executionTime: 0,
              error: errorMessage,
            })
          }
        }
<<<<<<< HEAD

        if (ruleResult.error) {
          errors.push(
            `Rule execution failed [ruleId=${rule.ruleId}, type=${rule.ruleType}, entityType=${context.entityType}]: ${ruleResult.error}`
          )
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error)
        errors.push(
          `Unexpected error in rule execution [ruleId=${rule.ruleId}, type=${rule.ruleType}]: ${errorMessage}`
        )

        if (!context.dryRun) {
          await emitRuleExecutionFailed(options.eventBus, {
            ruleId: rule.ruleId,
            ruleName: rule.ruleName,
            entityType: context.entityType ?? null,
            errorMessage,
            tenantId: context.tenantId,
            organizationId: context.organizationId ?? null,
          })
        }

        executedRules.push({
          rule,
          conditionResult: false,
          actionsExecuted: null,
          executionTime: 0,
          error: errorMessage,
        })
      }
      }
    })()

    // Execute with timeout
    await withTimeout(
      executionPromise,
=======
      },
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
      MAX_TOTAL_EXECUTION_TIMEOUT_MS,
      `Total rule execution timeout [entityType=${context.entityType}]`,
      options.signal,
    )

    // Determine overall allowed status
    // For GUARD rules: all must pass for operation to be allowed
    const guardRules = executedRules.filter((r) => r.rule.ruleType === RULE_TYPE_GUARD)
    const allowed = guardRules.length === 0 || guardRules.every((r) => r.conditionResult)

    const totalExecutionTime = Date.now() - startTime

    return {
      allowed,
      executedRules,
      totalExecutionTime,
      errors: errors.length > 0 ? errors : undefined,
      logIds: logIds.length > 0 ? logIds : undefined,
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    logger.error('Critical rule engine error', {
      entityType: context.entityType,
      entityId: context.entityId || DEFAULT_ENTITY_ID,
      err: error,
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'business_rules',
      code: 'business_rules.rule_engine_critical_error',
      attributes: { entityType: context.entityType },
    })
    errors.push(
      `Critical rule engine error [entityType=${context.entityType}, entityId=${context.entityId || DEFAULT_ENTITY_ID}]: ${errorMessage}`
    )

    const totalExecutionTime = Date.now() - startTime

    return {
      allowed: false,
      executedRules,
      totalExecutionTime,
      errors,
    }
  }
}

/**
 * Execute a single rule
 */
export async function executeSingleRule(
  em: EntityManager,
  rule: BusinessRule,
  context: RuleEngineContext,
  options: RuleEngineExecutionOptions = {}
): Promise<RuleExecutionResult> {
  const startTime = Date.now()
  const triggerChain = options.triggerChain ?? getCurrentRuleTriggerChain()

  const triggerGuard = validateRuleTriggerGuard(triggerChain, rule.ruleId)
  if (!triggerGuard.allowed) {
    const executionTime = Date.now() - startTime
    const guardError = new Error(triggerGuard.message)
    logger.error('Rule execution blocked by trigger guard', {
      ruleId: rule.ruleId,
      reason: triggerGuard.reason,
      depth: triggerChain.depth,
      chain: triggerChain.chain,
    })
    getTelemetryRuntime()?.reportError(guardError, {
      module: 'business_rules',
      code: triggerGuard.reason === 'cycle_detected'
        ? 'business_rules.trigger_cycle_detected'
        : 'business_rules.trigger_depth_exceeded',
      attributes: { ruleId: rule.ruleId, depth: triggerChain.depth },
    })
    return {
      rule,
      conditionResult: false,
      actionsExecuted: null,
      executionTime,
      error: triggerGuard.message,
    }
  }

  try {
    // Wrap execution in an abortable single-rule timeout
    return await withAbortableTimeout(
      async (ruleSignal) => runWithRuleTriggerChain(triggerChain, async () => {
        if (ruleSignal.aborted) {
          throw ruleSignal.reason instanceof Error ? ruleSignal.reason : new Error('Rule execution aborted')
        }

        // Build evaluation context
        const evalContext: RuleEvaluationContext = {
          entityType: context.entityType,
          entityId: context.entityId,
          eventType: context.eventType,
          user: context.user,
          tenant: context.tenant,
          organization: context.organization,
        }

        // Evaluate rule conditions
        const result = await ruleEvaluator.evaluateSingleRule(rule, context.data, evalContext)

        if (ruleSignal.aborted) {
          throw ruleSignal.reason instanceof Error ? ruleSignal.reason : new Error('Rule execution aborted')
        }

        // Check if evaluation completed (not just if conditions passed)
        if (!result.evaluationCompleted) {
          const executionTime = Date.now() - startTime
          const evalError = result.error ?? 'Rule evaluation did not complete'
          getTelemetryRuntime()?.reportError(new Error(evalError), {
            module: 'business_rules',
            code: 'business_rules.rule_evaluation_failed',
            attributes: { ruleId: rule.ruleId, entityType: context.entityType },
          })

          let logId: string | undefined

          // Log failure if not dry run
          if (!context.dryRun && !ruleSignal.aborted) {
            logId = await logRuleExecution(em, {
              rule,
              context,
              conditionResult: false,
              actionsExecuted: null,
              executionTime,
              error: result.error,
            })

            await emitRuleExecutionFailed(options.eventBus, {
              ruleId: rule.ruleId,
              ruleRecordId: rule.id,
              ruleName: rule.ruleName,
              entityType: context.entityType ?? null,
              errorMessage: result.error ?? null,
              tenantId: context.tenantId,
              organizationId: context.organizationId ?? null,
            }, context)
          }

          return {
            rule,
            conditionResult: false,
            actionsExecuted: null,
            executionTime,
            error: result.error,
            logId,
          }
        }

        // Evaluation completed successfully - determine which actions to execute
        const actions = result.conditionsPassed ? rule.successActions : rule.failureActions

        let actionsExecuted: ActionExecutionOutcome | null = null

        // Never execute side-effecting actions during dryRun or when skipActions is set
        if (actions && Array.isArray(actions) && actions.length > 0 && !context.skipActions && !context.dryRun) {
          // Build plain-data action context strictly free of DI/ORM services
          const actionContext: ActionContext = {
            ...evalContext,
            data: context.data,
            ruleId: rule.ruleId,
            ruleName: rule.ruleName,
            tenantId: context.tenantId,
<<<<<<< HEAD
            organizationId: context.organizationId ?? null,
          })
=======
            organizationId: context.organizationId,
            executedBy: context.executedBy ?? context.user?.id ?? null,
          }

          const actionDeps: ActionExecutionDeps = {
            em: em as unknown as PostgreSqlEntityManager,
            ruleAuthorId: rule.updatedBy ?? rule.createdBy ?? null,
            rbacService: options.rbacService,
            signal: ruleSignal,
            triggerChain,
            cache: options.cache ?? null,
          }

          // Execute actions
          actionsExecuted = await actionExecutor.executeActions(actions, actionContext, actionDeps)
        }

        if (ruleSignal.aborted) {
          throw ruleSignal.reason instanceof Error ? ruleSignal.reason : new Error('Rule execution aborted')
        }

        const executionTime = Date.now() - startTime
        const actionError = actionsExecuted ? summarizeActionErrors(actionsExecuted) : null

        if (actionError) {
          getTelemetryRuntime()?.reportError(new Error(actionError), {
            module: 'business_rules',
            code: 'business_rules.action_execution_failed',
            attributes: { ruleId: rule.ruleId, entityType: context.entityType },
          })
        }

        let logId: string | undefined

        // Log execution if not dry run
        if (!context.dryRun && !ruleSignal.aborted) {
          logId = await logRuleExecution(em, {
            rule,
            context,
            conditionResult: result.conditionsPassed,
            actionsExecuted,
            executionTime,
          })

          if (actionError) {
            await emitRuleExecutionFailed(options.eventBus, {
              ruleId: rule.ruleId,
              ruleRecordId: rule.id,
              ruleName: rule.ruleName,
              entityType: context.entityType ?? null,
              errorMessage: actionError,
              tenantId: context.tenantId,
              organizationId: context.organizationId ?? null,
            }, context)
          }
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
        }

        return {
          rule,
          conditionResult: result.conditionsPassed,
          actionsExecuted,
          executionTime,
          ...(actionError ? { error: actionError } : {}),
          logId,
        }
      }),
      MAX_SINGLE_RULE_TIMEOUT_MS,
      `Single rule execution timeout [ruleId=${rule.ruleId}]`,
      options.signal,
    )
  } catch (error) {
    const executionTime = Date.now() - startTime
    const errorMessage = error instanceof Error ? error.message : String(error)
    const enhancedError = `Failed to execute rule [ruleId=${rule.ruleId}, entityType=${context.entityType}]: ${errorMessage}`

    logger.error('Failed to execute business rule', {
      ruleId: rule.ruleId,
      entityType: context.entityType,
      err: error,
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'business_rules',
      code: 'business_rules.single_rule_execution_failed',
      attributes: { ruleId: rule.ruleId, entityType: context.entityType },
    })

    let logId: string | undefined

    // Log error if not dry run and parent execution was not aborted
    if (!context.dryRun && !options.signal?.aborted) {
      logId = await logRuleExecution(em, {
        rule,
        context,
        conditionResult: false,
        actionsExecuted: null,
        executionTime,
        error: enhancedError,
      })

      await emitRuleExecutionFailed(options.eventBus, {
        ruleId: rule.ruleId,
        ruleRecordId: rule.id,
        ruleName: rule.ruleName,
        entityType: context.entityType ?? null,
        errorMessage: enhancedError,
        tenantId: context.tenantId,
        organizationId: context.organizationId ?? null,
      })
    }

    return {
      rule,
      conditionResult: false,
      actionsExecuted: null,
      executionTime,
      error: enhancedError,
      logId,
    }
  }
}

/**
 * Find all applicable rules for the given criteria
 */
export async function findApplicableRules(
  em: EntityManager,
  options: RuleDiscoveryOptions,
  cacheOptions: RuleDiscoveryCacheOptions = {},
): Promise<BusinessRule[]> {
  // Validate input
  ruleDiscoveryOptionsSchema.parse(options)

  const { entityType, eventType, tenantId, organizationId, ruleType } = options
  const baseWhere = {
    entityType,
    tenantId,
    organizationId,
    enabled: true,
    deletedAt: null,
    ...(eventType ? { $or: [{ eventType }, { eventType: null }] } : {}),
    ...(ruleType ? { ruleType } : {}),
  }

  const decryptScope = { tenantId, organizationId }
  const pgEm = em as unknown as PostgreSqlEntityManager
  const cached = await getCachedRuleDiscovery(cacheOptions.cache, options)
  let rules: BusinessRule[]

  if (cached) {
    if (cached.ruleIds.length === 0) {
      rules = []
    } else {
      const cachedRules = await findWithDecryption<BusinessRule>(
        pgEm,
        BusinessRule,
        {
          ...baseWhere,
          id: { $in: cached.ruleIds },
        },
        {
          orderBy: { priority: 'DESC', ruleId: 'ASC' },
          limit: MAX_RULES_PER_EXECUTION + 1,
        },
        decryptScope,
      )
      const byId = new Map(cachedRules.map((rule) => [rule.id, rule]))
      rules = cached.ruleIds
        .map((id) => byId.get(id))
        .filter((rule): rule is BusinessRule => Boolean(rule))
    }
  } else {
    rules = await findWithDecryption<BusinessRule>(
      pgEm,
      BusinessRule,
      baseWhere,
      {
        orderBy: { priority: 'DESC', ruleId: 'ASC' },
        limit: MAX_RULES_PER_EXECUTION + 1,
      },
      decryptScope,
    )

    await cacheRuleDiscovery(cacheOptions.cache, options, rules)
  }

  // Filter by effective date range
  const now = new Date()
  return rules.filter((rule) => {
    if (rule.effectiveFrom && rule.effectiveFrom > now) {
      return false
    }
    if (rule.effectiveTo && rule.effectiveTo < now) {
      return false
    }
    return true
  })
}

/**
 * Execute a specific rule by its database UUID
 * This bypasses the entityType/eventType discovery mechanism and directly executes the rule
 */
export async function executeRuleById(
  em: EntityManager,
  context: DirectRuleExecutionContext,
  options: RuleEngineExecutionOptions = {}
): Promise<DirectRuleExecutionResult> {
  const startTime = Date.now()

  // Validate input
  const validation = directRuleExecutionContextSchema.safeParse(context)
  if (!validation.success) {
    const validationErrors = validation.error.issues.map(e => `${e.path.join('.')}: ${e.message}`)
    return {
      success: false,
      ruleId: context.ruleId,
      ruleName: 'Unknown',
      conditionResult: false,
      actionsExecuted: null,
      executionTime: Date.now() - startTime,
      error: `Validation failed: ${validationErrors.join(', ')}`,
    }
  }

  // Fetch rule by ID with tenant/org validation and decryption
  const rule = await findOneWithDecryption(
    em as unknown as PostgreSqlEntityManager,
    BusinessRule,
    {
      id: context.ruleId,
      tenantId: context.tenantId,
      organizationId: context.organizationId,
      deletedAt: null,
    },
    undefined,
    { tenantId: context.tenantId, organizationId: context.organizationId },
  )

  if (!rule) {
    return {
      success: false,
      ruleId: context.ruleId,
      ruleName: 'Unknown',
      conditionResult: false,
      actionsExecuted: null,
      executionTime: Date.now() - startTime,
      error: 'Rule not found',
    }
  }

  if (!rule.enabled) {
    return {
      success: false,
      ruleId: rule.ruleId,
      ruleName: rule.ruleName,
      conditionResult: false,
      actionsExecuted: null,
      executionTime: Date.now() - startTime,
      error: 'Rule is disabled',
    }
  }

  // Check effective date range
  const now = new Date()
  if (rule.effectiveFrom && rule.effectiveFrom > now) {
    return {
      success: false,
      ruleId: rule.ruleId,
      ruleName: rule.ruleName,
      conditionResult: false,
      actionsExecuted: null,
      executionTime: Date.now() - startTime,
      error: `Rule is not yet effective (starts ${rule.effectiveFrom.toISOString()})`,
    }
  }
  if (rule.effectiveTo && rule.effectiveTo < now) {
    return {
      success: false,
      ruleId: rule.ruleId,
      ruleName: rule.ruleName,
      conditionResult: false,
      actionsExecuted: null,
      executionTime: Date.now() - startTime,
      error: `Rule has expired (ended ${rule.effectiveTo.toISOString()})`,
    }
  }

  // Build RuleEngineContext (use provided entityType or fall back to rule's)
  const engineContext: RuleEngineContext = {
    entityType: context.entityType || rule.entityType,
    entityId: context.entityId,
    eventType: context.eventType || rule.eventType || undefined,
    data: context.data,
    user: context.user,
    tenantId: context.tenantId,
    organizationId: context.organizationId,
    executedBy: context.executedBy,
    dryRun: context.dryRun,
    skipActions: context.skipActions,
  }

  // Execute via existing executeSingleRule
  const result = await executeSingleRule(em, rule, engineContext, options)

  return {
    success: !result.error,
    ruleId: rule.ruleId,
    ruleName: rule.ruleName,
    conditionResult: result.conditionResult,
    actionsExecuted: result.actionsExecuted,
    executionTime: result.executionTime,
    error: result.error,
    logId: result.logId,
  }
}

/**
 * Execute a rule by its string rule_id identifier
 * Looks up rule by rule_id (string column) + tenant_id (unique constraint)
 * This is useful for workflow conditions that reference rules by their string identifiers
 */
export async function executeRuleByRuleId(
  em: EntityManager,
  context: RuleIdExecutionContext,
  options: RuleEngineExecutionOptions = {}
): Promise<DirectRuleExecutionResult> {
  const startTime = Date.now()

  // Validate input
  const validation = ruleIdExecutionContextSchema.safeParse(context)
  if (!validation.success) {
    const validationErrors = validation.error.issues.map(e => `${e.path.join('.')}: ${e.message}`)
    return {
      success: false,
      ruleId: context.ruleId || 'unknown',
      ruleName: 'Unknown',
      conditionResult: false,
      actionsExecuted: null,
      executionTime: Date.now() - startTime,
      error: `Validation failed: ${validationErrors.join(', ')}`,
    }
  }

  // Fetch rule by rule_id (string identifier) + tenant/org with decryption
  const rule = await findOneWithDecryption(
    em as unknown as PostgreSqlEntityManager,
    BusinessRule,
    {
      ruleId: context.ruleId,  // String identifier column
      tenantId: context.tenantId,
      organizationId: context.organizationId,
      deletedAt: null,
    },
    undefined,
    { tenantId: context.tenantId, organizationId: context.organizationId },
  )

  if (!rule) {
    return {
      success: false,
      ruleId: context.ruleId,
      ruleName: 'Unknown',
      conditionResult: false,
      actionsExecuted: null,
      executionTime: Date.now() - startTime,
      error: 'Rule not found',
    }
  }

  if (!rule.enabled) {
    return {
      success: false,
      ruleId: rule.ruleId,
      ruleName: rule.ruleName,
      conditionResult: false,
      actionsExecuted: null,
      executionTime: Date.now() - startTime,
      error: 'Rule is disabled',
    }
  }

  // Check effective date range
  const now = new Date()
  if (rule.effectiveFrom && rule.effectiveFrom > now) {
    return {
      success: false,
      ruleId: rule.ruleId,
      ruleName: rule.ruleName,
      conditionResult: false,
      actionsExecuted: null,
      executionTime: Date.now() - startTime,
      error: `Rule is not yet effective (starts ${rule.effectiveFrom.toISOString()})`,
    }
  }
  if (rule.effectiveTo && rule.effectiveTo < now) {
    return {
      success: false,
      ruleId: rule.ruleId,
      ruleName: rule.ruleName,
      conditionResult: false,
      actionsExecuted: null,
      executionTime: Date.now() - startTime,
      error: `Rule has expired (ended ${rule.effectiveTo.toISOString()})`,
    }
  }

  // Build RuleEngineContext (use provided entityType or fall back to rule's)
  const engineContext: RuleEngineContext = {
    entityType: context.entityType || rule.entityType,
    entityId: context.entityId,
    eventType: context.eventType || rule.eventType || undefined,
    data: context.data,
    user: context.user,
    tenantId: context.tenantId,
    organizationId: context.organizationId,
    executedBy: context.executedBy,
    dryRun: context.dryRun,
    skipActions: context.skipActions,
  }

  // Execute via existing executeSingleRule
  const result = await executeSingleRule(em, rule, engineContext, options)

  return {
    success: !result.error,
    ruleId: rule.ruleId,
    ruleName: rule.ruleName,
    conditionResult: result.conditionResult,
    actionsExecuted: result.actionsExecuted,
    executionTime: result.executionTime,
    error: result.error,
    logId: result.logId,
  }
}

/**
 * Sensitive field patterns to redact from execution logs (secrets & PII)
 */
const SENSITIVE_FIELD_PATTERNS = [
  /password/i,
  /passwd/i,
  /pwd/i,
  /secret/i,
  /token/i,
  /api[_-]?key/i,
  /private[_-]?key/i,
  /encryption[_-]?key/i,
  /auth/i,
  /bearer/i,
  /cookie/i,
  /session/i,
  /client[_-]?url/i,
  /connection[_-]?string/i,
  /database[_-]?url/i,
  /credit[_-]?card/i,
  /card[_-]?number/i,
  /cvv/i,
  /iban/i,
  /bank/i,
  /routing[_-]?number/i,
  /ssn/i,
  /social[_-]?security/i,
  /tax[_-]?id/i,
  /driver[_-]?license/i,
  /passport/i,
  /e[_-]?mail/i,
  /phone/i,
  /mobile/i,
  /telephone/i,
  /address/i,
  /street/i,
  /postal[_-]?code/i,
  /zip[_-]?code/i,
  /first[_-]?name/i,
  /last[_-]?name/i,
  /full[_-]?name/i,
  /date[_-]?of[_-]?birth/i,
  /birth[_-]?date/i,
  /^dob$/i,
  /ip[_-]?address/i,
]

/**
 * Maximum depth for nested object sanitization
 */
const MAX_SANITIZATION_DEPTH = 5

/**
 * Sanitize data for logging by removing sensitive fields
 */
function sanitizeForLogging(data: any, depth: number = 0): any {
  // Prevent infinite recursion
  if (depth > MAX_SANITIZATION_DEPTH) {
    return '[Max depth exceeded]'
  }

  // Handle null/undefined
  if (data === null || data === undefined) {
    return data
  }

  // Handle primitives
  if (typeof data !== 'object') {
    return data
  }

  // Handle arrays
  if (Array.isArray(data)) {
    return data.map(item => sanitizeForLogging(item, depth + 1))
  }

  // Handle objects
  const sanitized: Record<string, any> = {}

  for (const [key, value] of Object.entries(data)) {
    // Check if field name matches sensitive patterns
    const isSensitive = SENSITIVE_FIELD_PATTERNS.some(pattern => pattern.test(key))

    if (isSensitive) {
      sanitized[key] = '[REDACTED]'
    } else if (typeof value === 'object' && value !== null) {
      sanitized[key] = sanitizeForLogging(value, depth + 1)
    } else {
      sanitized[key] = value
    }
  }

  return sanitized
}

/**
 * Sanitize user object for logging (keep only safe fields)
 */
function sanitizeUser(user: any): any {
  if (!user) {
    return undefined
  }

  // Only log safe user fields
  return {
    id: user.id,
    role: user.role,
    // Don't log: email, name, phone, address, etc.
  }
}

/**
 * Log rule execution to database
 */
interface LogExecutionOptions {
  rule: BusinessRule
  context: RuleEngineContext
  conditionResult: boolean
  actionsExecuted: ActionExecutionOutcome | null
  executionTime: number
  error?: string
}

export async function logRuleExecution(
  em: EntityManager,
  options: LogExecutionOptions
): Promise<string> {
  const { rule, context, conditionResult, actionsExecuted, executionTime, error } = options

  const failedActions = actionsExecuted?.results.filter((r) => !r.success) ?? []
  const hasActionFailure = failedActions.length > 0

  const executionResult: 'SUCCESS' | 'FAILURE' | 'ERROR' =
    error || hasActionFailure
      ? EXECUTION_RESULT_ERROR
      : conditionResult
        ? EXECUTION_RESULT_SUCCESS
        : EXECUTION_RESULT_FAILURE

  const actionErrorMessage = hasActionFailure
    ? (actionsExecuted?.errors && actionsExecuted.errors.length > 0
        ? actionsExecuted.errors.join('; ')
        : failedActions
            .map((r) =>
              r.error
                ? `Action ${r.action.type}: ${r.error}`
                : `Action ${r.action.type} failed`,
            )
            .join('; '))
    : null

  const log = em.create(RuleExecutionLog, {
    rule,
    entityId: context.entityId || DEFAULT_ENTITY_ID,
    entityType: context.entityType,
    executionResult,
    inputContext: {
      data: sanitizeForLogging(context.data),
      eventType: context.eventType,
      user: sanitizeUser(context.user),
    },
    outputContext: actionsExecuted
      ? {
          conditionResult,
          actionsExecuted: actionsExecuted.results.map((r) => ({
            type: r.action.type,
            success: r.success,
            error: r.error,
          })),
        }
      : null,
    errorMessage: error || actionErrorMessage || null,
    executionTimeMs: executionTime,
    tenantId: context.tenantId,
    organizationId: context.organizationId,
    executedBy: context.executedBy || null,
  })

  await em.persist(log).flush()

  return String(log.id)
}

async function emitRuleExecutionFailed(
  eventBus: Pick<EventBus, 'emitEvent'> | null | undefined,
  payload: RuleExecutionFailedPayload
): Promise<void> {
  if (!eventBus?.emitEvent) return

<<<<<<< HEAD
  await eventBus.emitEvent('business_rules.rule.execution_failed', payload).catch(() => undefined)
=======
  try {
    await eventBus.emitEvent('business_rules.rule.execution_failed', payload, organizationEventScope(scope))
  } catch (error) {
    logger.error('Failed to emit business_rules.rule.execution_failed event', {
      ruleId: payload.ruleId,
      err: error,
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'business_rules',
      code: 'business_rules.emit_execution_failed_error',
      attributes: { ruleId: payload.ruleId },
    })
  }
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
}
