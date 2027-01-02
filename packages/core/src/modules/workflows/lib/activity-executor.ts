import { posix as posixPath } from 'node:path'
import { fetchWithApiKeyVerificationRetry } from '@open-mercato/shared/lib/auth/apiKeyVerificationFetch'
/**
 * Workflows Module - Activity Executor Service
 *
 * Executes workflow activities (send email, call API, emit events, etc.)
 * - Supports multiple activity types
 * - Implements retry logic with exponential backoff
 * - Handles timeouts
 * - Variable interpolation from workflow context
 *
 * Functional API (no classes) following Open Mercato conventions.
 */

import type { InvokeAgentCallSettings } from '../data/activity-config-schemas'
import { EntityManager } from '@mikro-orm/core'
import type { EntityManager as PostgreSqlEntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { WorkflowInstance } from '../data/entities'
import type { ApiKeyOneTimeIssuer } from '@open-mercato/shared/lib/auth/principal-service'
import { createModuleQueue, createRoutedQueueProducer, Queue } from '@open-mercato/queue'
import { getRedisUrl } from '@open-mercato/shared/lib/redis/connection'
import {
  safeOutboundFetch,
  UnsafeOutboundUrlError,
  type HostLookup,
} from '@open-mercato/shared/lib/url-safety'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { getDeclaredEvents, isPrivateCrossProcessBroadcastEvent } from '@open-mercato/shared/modules/events'
import {
  INVOKE_AGENT_INPUT_UNRESOLVED,
  INVOKE_AGENT_TRIGGER_GRANT_REQUIRED,
  INVOKE_AGENT_TRIGGER_GRANT_MESSAGE_KEY,
  INVOKE_AGENT_TRIGGER_GRANT_FALLBACK,
  type WorkflowFailureCode,
} from './workflow-failure-message'
import {
  definitionDeclaresGrant,
  resolveWorkflowDefinitionExecutionUserId,
  WorkflowExecutionPrincipalMissingError,
} from './definition-grant'
import { findDefinitionForInstance } from './find-definition'
import { withWorkflowTriggerDepth, workflowTriggerDepth } from './trigger-depth'
import { isReservedTaskFieldName } from './task-form-schema'
import { reportErrorSafely } from './report-error-safely'
import { isUnattendedWorkflowInitiator, normalizeWorkflowUserId } from './unattended-initiator'
import {
  callWebhookConfigSchema,
  callWebhookRuntimeConfigSchema,
  invokeAgentConfigSchema,
  setVariableConfigSchema,
} from '../data/activity-config-schemas'
import {
  containsSecretRefTemplate,
  findLegacyTemplatedSecretHeaders,
  resolveWebhookSecretHeaderRefs,
  type CredentialsResolverLike,
} from './webhook-secret-refs'
import {
  hasWebhookSecretResolutionFeature,
  isRestrictedCallApiEndpoint,
} from '@open-mercato/shared/lib/webhooks/secret-headers'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import {
  buildSetVariableContextPatch,
  isSetVariableOutput,
  splitAssignmentPath,
  type SetVariableOutput,
} from './set-variable'
import {
  DRY_RUN_EVENT_TYPES,
  WorkflowDryRunRefusalError,
  isDryRunInstance,
  isDryRunRefusal,
} from './dry-run'
import {
  getActiveWorkflowApiMockContext,
  recordWorkflowApiCallFixture,
  redactWorkflowApiUrl,
  resolveActiveWorkflowApiMockCall,
  WorkflowApiMockError,
  type WorkflowApiCallDescriptor,
  type WorkflowApiMockResolution,
} from './api-mock-context'
import {
  resolveConcreteCallApiUrl,
  resolveTemplatedCallApiUrl,
  type CallApiEndpointResolution,
} from './call-api-endpoint'
import {
  applyTransforms,
  parseInterpolationToken,
  type WorkflowInterpolationMode,
} from './interpolation-pipeline'

export { resolveDefinitionInterpolationMode, type WorkflowInterpolationMode } from './interpolation-pipeline'
import {
  WorkflowActivityJob,
  WorkflowActivityJobInvokeAgent,
  WORKFLOW_ACTIVITIES_QUEUE_NAME,
  WORKFLOW_INVOKE_AGENT_QUEUE_NAME,
} from './activity-queue-types'
import {
  resolveWorkflowActivitiesConcurrency,
  resolveWorkflowInvokeAgentConcurrency,
} from './worker-concurrency'
import './activity-registry-bootstrap'
import { bindActivityExecutor } from './activity-types'
import { getActivityType } from './activity-registry'
import { logWorkflowEvent } from './event-logger'
import { createStepProgressReporter, type StepProgressReporter } from './step-progress'
import {
  assertInProcessWaitDelay,
  calculateWaitDelayMs,
  parseDuration,
  resolveInlineWaitQueueThresholdMs,
} from './duration'

// Mirrors resolvePoolConfig().idleInTransactionTimeoutMs in @open-mercato/shared/lib/db/mikro
// without importing mikro.ts (which runs dotenv/config and ORM setup at module load).
const DEFAULT_DB_IDLE_IN_TRANSACTION_TIMEOUT_MS = 120_000

function resolveConfiguredIdleInTransactionTimeoutMs(): number {
  const parsed = parseInt(process.env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS || '', 10)
  return Number.isFinite(parsed) ? parsed : DEFAULT_DB_IDLE_IN_TRANSACTION_TIMEOUT_MS
}

function assertInProcessWaitWithinTransactionLimit(delayMs: number, elapsedWaitMs = 0): number {
  const idleInTransactionTimeoutMs = resolveConfiguredIdleInTransactionTimeoutMs()
  try {
    return assertInProcessWaitDelay(delayMs, {
      idleInTransactionTimeoutMs,
      elapsedWaitMs,
    })
  } catch (error) {
    if (error instanceof Error && error.message.includes('cannot be slept in-process')) {
      throw new ActivityRefusalError(error.message)
    }
    throw error
  }
}

export { calculateWaitDelayMs } from './duration'
import { resolveActivityTimeoutMs } from './activityTimeoutFields'
import { getWorkflowSafeCommand } from './workflow-safe-commands'
import { isWorkflowCommandEnabled } from './workflow-command-enablement'
import { resolveWorkflowCommandPolicyForContainer } from './workflow-command-settings'
import { resolveAgentReview, toAgentDispositionReview } from './agent-review'
import type { AgentDispositionReview } from './agent-disposition-task'

export { isPrivateUrl } from '@open-mercato/shared/lib/network'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { TranslateParams } from '@open-mercato/shared/lib/i18n/context'

import { assertTrustedEventTriggerIdentity } from './event-trigger-identity'
import { ExternalRuntimeNotDeferrableError } from './invoke-agent-deferred-envelope'

const logger = createLogger('workflows')

function isAllowPrivateWorkflowWebhookUrlsEnabled(): boolean {
  if (parseBooleanWithDefault(process.env.OM_WORKFLOWS_ALLOW_PRIVATE_URLS, false)) {
    if (process.env.NODE_ENV === 'production') {
      logger.warn('OM_WORKFLOWS_ALLOW_PRIVATE_URLS is set but ignored in production. SSRF protection remains enabled.', { component: 'CALL_WEBHOOK' })
      return false
    }

    logger.warn('OM_WORKFLOWS_ALLOW_PRIVATE_URLS is enabled. SSRF protection is bypassed for workflow webhooks; use only in development.', { component: 'CALL_WEBHOOK' })
    return true
  }

  if (parseBooleanWithDefault(process.env.WORKFLOW_WEBHOOK_ALLOW_PRIVATE_URLS, false)) {
    if (process.env.NODE_ENV === 'production') {
      logger.warn('WORKFLOW_WEBHOOK_ALLOW_PRIVATE_URLS is deprecated and ignored in production. Use OM_WORKFLOWS_ALLOW_PRIVATE_URLS for development only. SSRF protection remains enabled.', { component: 'CALL_WEBHOOK' })
      return false
    }

    logger.warn('WORKFLOW_WEBHOOK_ALLOW_PRIVATE_URLS is deprecated. Use OM_WORKFLOWS_ALLOW_PRIVATE_URLS instead. SSRF protection is bypassed.', { component: 'CALL_WEBHOOK' })
    return true
  }

  return false
}

const DEFAULT_WORKFLOW_ENV_INTERPOLATION_ALLOWLIST = new Set(['APP_URL'])
const WORKFLOW_ENV_INTERPOLATION_ALLOWLIST_KEY = 'OM_WORKFLOWS_ENV_INTERPOLATION_ALLOWLIST'

function getWorkflowEnvInterpolationAllowlist(): Set<string> {
  const allowlist = new Set(DEFAULT_WORKFLOW_ENV_INTERPOLATION_ALLOWLIST)
  const configuredKeys = process.env[WORKFLOW_ENV_INTERPOLATION_ALLOWLIST_KEY]
  if (!configuredKeys) {
    return allowlist
  }

  for (const key of configuredKeys.split(',')) {
    const trimmedKey = key.trim()
    if (trimmedKey) {
      allowlist.add(trimmedKey)
    }
  }

  return allowlist
}

// ============================================================================
// Types and Interfaces
// ============================================================================

export type ActivityType =
  | 'SEND_EMAIL'
  | 'CALL_API'
  | 'EMIT_EVENT'
  | 'UPDATE_ENTITY'
  | 'CALL_WEBHOOK'
  | 'EXECUTE_FUNCTION'
  | 'WAIT'
  | 'SET_VARIABLE'
  | 'INVOKE_AGENT'

/**
 * Signal name the INVOKE_AGENT step parks on when a proposal is routed to a
 * human. agent_orchestrator's proposal-dispose path emits
 * `agent_orchestrator.proposal.ready` and calls workflows `sendSignal` with this
 * name to resume the parked step.
 */
export const INVOKE_AGENT_SIGNAL_NAME = 'agent_orchestrator.proposal.ready'

/**
 * Signal name a parked SUB_WORKFLOW step resumes on once its child instance
 * reaches a terminal state. `completeWorkflow` enqueues a resume job when the
 * child carries a parent linkage; the worker resumes the parent step via
 * `sendSignal` with this name.
 */
export const SUB_WORKFLOW_SIGNAL_NAME = 'workflows.sub_workflow.completed'

/**
 * Small enqueue delay for the INVOKE_AGENT job so the workflow transaction that
 * parked the step commits before the worker picks the job up. The worker also
 * guards against the race (it requires the instance to be PAUSED at the step
 * before running the agent), so this only trims needless retries.
 */
export const INVOKE_AGENT_ENQUEUE_DELAY_MS = 1000

/**
 * Marker carried on an activity result's output when the step must park and wait
 * for a signal (INVOKE_AGENT routed a proposal to a human). The step handler
 * inspects activity outputs for this marker and parks the instance accordingly.
 * researcher / auto_approved outcomes do NOT carry it and proceed inline.
 */
export type ActivityParkMarker = { signalName: string }

export function getActivityParkMarker(output: unknown): ActivityParkMarker | null {
  if (output && typeof output === 'object' && '__park' in output) {
    const park = (output as { __park?: unknown }).__park
    if (park && typeof park === 'object' && typeof (park as { signalName?: unknown }).signalName === 'string') {
      return { signalName: (park as { signalName: string }).signalName }
    }
  }
  return null
}

export interface ActivityDefinition {
  activityId: string // Unique identifier for activity
  activityName?: string // Optional, for debugging/logging
  activityType: ActivityType
  config: any
  async?: boolean // Flag to execute activity asynchronously via queue
  retryPolicy?: RetryPolicy
  timeoutMs?: number
  /**
   * @deprecated Use `timeoutMs`. Legacy ISO 8601 duration string accepted by
   * the definition schema before #4424; normalized by `resolveActivityTimeoutMs`.
   */
  timeout?: string
  compensate?: boolean // Flag to execute compensation on failure
}

export { resolveActivityTimeoutMs }

export interface RetryPolicy {
  maxAttempts: number
  initialIntervalMs: number
  backoffCoefficient: number
  maxIntervalMs: number
}

export interface ActivityContext {
  workflowInstance: WorkflowInstance
  workflowContext: Record<string, any>
  stepContext?: Record<string, any>
  stepInstanceId?: string
  // Set when the activity runs inside a parallel branch; carried on the queue
  // payload so async resume targets the branch rather than the instance.
  branchInstanceId?: string | null
  transitionId?: string
  userId?: string
  // The owning definition's `interpolation` mode; absent means lenient.
  // Async activities enforce strict mode at enqueue-time, so the worker-side
  // context deliberately leaves this unset.
  interpolationMode?: WorkflowInterpolationMode
  // Bound by EXECUTE_FUNCTION only, when the activity runs against a step
  // attempt: report a sub-status and/or a run-log message (lib/step-progress.ts).
  reportProgress?: StepProgressReporter
}

type RbacFeatureResolver = {
  userHasAllFeatures: (
    userId: string,
    required: string[],
    opts: { tenantId: string | null; organizationId: string | null }
  ) => Promise<boolean>
}

async function workflowUserHasAllFeatures(
  container: AwilixContainer,
  userId: string,
  required: readonly string[],
  tenantId: string | null,
  organizationId: string | null
): Promise<boolean> {
  try {
    const rbac = container.resolve('rbacService') as RbacFeatureResolver | undefined
    if (rbac?.userHasAllFeatures) {
      return await rbac.userHasAllFeatures(userId, [...required], { tenantId, organizationId })
    }
  } catch {
    // Fail closed below when the workflow executor cannot prove the actor's grants.
  }
  return false
}

export interface ActivityExecutionResult {
  activityId: string
  activityName?: string
  activityType: ActivityType
  success: boolean
  output?: any
  error?: string
  errorCode?: WorkflowFailureCode
  retryCount: number
  executionTimeMs: number
  async?: boolean // Marks activity as async (queued)
  jobId?: string // Queue job ID for async activities
  /**
   * The activity was not attempted because a dry run cannot simulate its type
   * (spec section 8.2). Callers MUST treat it as a stop, never as a failure:
   * error routes and error directives describe what to do when an effector
   * fails, and no effector ran.
   */
  dryRunRefused?: boolean
}

export class ActivityExecutionError extends Error {
  constructor(
    message: string,
    public activityType: ActivityType,
    public activityName?: string,
    public details?: any
  ) {
    super(message)
    this.name = 'ActivityExecutionError'
  }
}

/**
 * An activity refusal that no retry can change, decided from the activity's
 * own inputs without any I/O (e.g. a command the code never declared, or a run
 * with no workflow user). `executeActivity` fails it on the first attempt
 * instead of sleeping through the retry backoff — synchronous activities run
 * inside the workflow execution transaction, so every backoff kept a database
 * connection idle in that transaction (#11272). A refusal that depends on a
 * lookup (tenant policy, RBAC) MUST stay a plain error: those lookups fail
 * closed on transient errors, which a retry can still recover from.
 *
 * Recognised structurally (`activityRefused: true`), like dry-run refusals, so
 * it survives crossing a module boundary.
 */
export class ActivityRefusalError extends Error {
  readonly activityRefused = true

  constructor(message: string) {
    super(message)
    this.name = 'ActivityRefusalError'
  }
}

class InvokeAgentInputRefusalError extends ActivityRefusalError {
  readonly code = INVOKE_AGENT_INPUT_UNRESOLVED
}

function isActivityRefusal(error: unknown): error is ActivityRefusalError {
  if (!error || typeof error !== 'object') return false
  return (error as { activityRefused?: unknown }).activityRefused === true
}

/**
 * Thrown by `interpolateVariables` in strict mode when a token cannot be
 * resolved (unresolved context path, env-allowlist miss, unknown workflow.*
 * key, failed or unparseable transform pipeline). Activity call sites rethrow
 * it as `ActivityExecutionError` so it flows through the normal retry/failure
 * machinery.
 */
export class WorkflowInterpolationError extends Error {
  constructor(
    message: string,
    public token: string
  ) {
    super(message)
    this.name = 'WorkflowInterpolationError'
  }
}

// ============================================================================
// Queue Integration for Async Activities
// ============================================================================

let activityQueue: Queue<WorkflowActivityJob> | null = null
let invokeAgentQueue: Queue<WorkflowActivityJob> | null = null

/**
 * Get or create the activity queue (lazy initialization)
 */
export function getActivityQueue(): Queue<WorkflowActivityJob> {
  if (!activityQueue) {
    activityQueue = createModuleQueue<WorkflowActivityJob>(
      WORKFLOW_ACTIVITIES_QUEUE_NAME,
      { concurrency: resolveWorkflowActivitiesConcurrency() },
    )
  }

  return activityQueue
}

/**
 * Get or create the dedicated invoke-agent queue (lazy initialization).
 *
 * Minute-long agent runs get their own queue so they never starve the fast
 * activities sharing 'workflow-activities'. Consumer-side concurrency is
 * governed by the workflow-invoke-agent worker's metadata.
 */
function getInvokeAgentQueue(): Queue<WorkflowActivityJob> {
  if (!invokeAgentQueue) {
    invokeAgentQueue = createModuleQueue<WorkflowActivityJob>(
      WORKFLOW_INVOKE_AGENT_QUEUE_NAME,
      { concurrency: resolveWorkflowInvokeAgentConcurrency() },
    )
  }

  return invokeAgentQueue
}

/**
 * Enqueue an activity for background execution
 *
 * @param em - Entity manager
 * @param activity - Activity definition
 * @param context - Execution context
 * @returns Job ID
 */
export async function enqueueActivity(
  em: EntityManager,
  activity: ActivityDefinition,
  context: ActivityContext
): Promise<string> {
  const { workflowInstance, workflowContext, stepContext, transitionId, stepInstanceId, branchInstanceId } =
    context

  const registryEntry = getActivityType(activity.activityType)
  if (registryEntry && registryEntry.async.capable === false) {
    throw new ActivityExecutionError(
      `[internal] Activity type ${activity.activityType} cannot run asynchronously (${registryEntry.async.reason})`,
      activity.activityType,
      activity.activityName
    )
  }

  if (activity.activityType === 'CALL_WEBHOOK') parseCallWebhookRuntimeConfig(activity.config)

  // Interpolate config variables NOW (before queuing) — strict mode is
  // enforced here, at enqueue-time, before the job serializes frozen config.
  const interpolatedConfig = activity.activityType === 'INVOKE_AGENT'
    ? await interpolateInvokeAgentConfig(activity, context)
    : interpolateActivityConfig(
        activity.config,
        context,
        activity.activityType,
        activity.activityName
      )

  // Create job payload
  const job: WorkflowActivityJob = {
    workflowInstanceId: workflowInstance.id,
    stepInstanceId,
    branchInstanceId: branchInstanceId ?? undefined,
    transitionId,
    activityId: activity.activityId,
    activityName: activity.activityName || activity.activityType,
    activityType: activity.activityType,
    activityConfig: interpolatedConfig,
    workflowContext,
    stepContext,
    retryPolicy: activity.retryPolicy,
    timeoutMs: resolveActivityTimeoutMs(activity),
    tenantId: workflowInstance.tenantId,
    organizationId: workflowInstance.organizationId,
    userId: context.userId,
  }

  // Enqueue to queue (entries with enqueueDelayMs, e.g. WAIT, use delayMs for the actual delay)
  const queue = getActivityQueue()
  const registryDelayMs = registryEntry?.enqueueDelayMs
    ? registryEntry.enqueueDelayMs(interpolatedConfig)
    : null
  const enqueueOptions = registryDelayMs !== null ? { delayMs: registryDelayMs } : undefined
  const jobId = await queue.enqueue(job, enqueueOptions)

  // Log event
  await logWorkflowEvent(em, {
    workflowInstanceId: workflowInstance.id,
    stepInstanceId,
    eventType: 'ACTIVITY_QUEUED',
    eventData: {
      activityId: activity.activityId,
      activityName: activity.activityName,
      activityType: activity.activityType,
      async: true,
      jobId,
    },
    tenantId: workflowInstance.tenantId,
    organizationId: workflowInstance.organizationId,
  })

  return jobId
}

/**
 * Enqueue a delayed timer job for a WAIT_FOR_TIMER step.
 *
 * The activity worker handles `kind: 'timer'` jobs by calling
 * `timerHandler.fireTimer`, which resumes the paused workflow instance.
 */
export async function enqueueTimerJob(params: {
  workflowInstanceId: string
  stepInstanceId: string
  branchInstanceId?: string | null
  tenantId: string
  organizationId: string
  userId?: string
  fireAt: string
  delayMs: number
}): Promise<string> {
  const { workflowInstanceId, stepInstanceId, branchInstanceId, tenantId, organizationId, userId, fireAt, delayMs } =
    params

  const queue = getActivityQueue()
  const jobId = await queue.enqueue(
    {
      kind: 'timer',
      workflowInstanceId,
      stepInstanceId,
      branchInstanceId: branchInstanceId ?? undefined,
      tenantId,
      organizationId,
      userId,
      fireAt,
    },
    { delayMs: delayMs > 0 ? delayMs : undefined }
  )

  return jobId
}

/**
 * Enqueue a delayed SLA job for a USER_TASK (one reminder offset, or the
 * deadline itself).
 *
 * The activity worker handles `kind: 'task_sla'` jobs by calling
 * `taskSla.runTaskSlaJob`. `deadlineAt` is absolute and carried on the payload
 * rather than recomputed at run time, so a queue running behind can never
 * extend the configured deadline — the same guarantee the WAIT_FOR_CONDITION
 * backstop gives.
 */
export async function enqueueTaskSlaJob(params: {
  workflowInstanceId: string
  stepInstanceId: string
  branchInstanceId?: string | null
  userTaskId: string
  phase: 'reminder' | 'breach'
  deadlineAt: string
  fireAt: string
  delayMs: number
  tenantId: string
  organizationId: string
  userId?: string
}): Promise<string> {
  const {
    workflowInstanceId,
    stepInstanceId,
    branchInstanceId,
    userTaskId,
    phase,
    deadlineAt,
    fireAt,
    delayMs,
    tenantId,
    organizationId,
    userId,
  } = params

  const { resolveExternalQueue } = await import('@open-mercato/queue/driver-runtime')
  const route = await resolveExternalQueue(WORKFLOW_ACTIVITIES_QUEUE_NAME)
  const queue = route ? createRoutedQueueProducer<WorkflowActivityJob>(WORKFLOW_ACTIVITIES_QUEUE_NAME) : getActivityQueue()
  // Keep the absolute fireAt on every hop. External queues can have a much
  // shorter maximum than the local timer, e.g. 15 minutes on SQS.
  const maxDelay = route?.capabilities.maxDelayMs ?? 2_147_483_647
  if (delayMs > 0 && !maxDelay) throw new Error('[workflows] SLA queue does not support delayed delivery')
  return await queue.enqueue(
    {
      kind: 'task_sla',
      workflowInstanceId,
      stepInstanceId,
      branchInstanceId: branchInstanceId ?? undefined,
      userTaskId,
      phase,
      deadlineAt,
      fireAt,
      tenantId,
      organizationId,
      userId,
    },
    { delayMs: delayMs > 0 ? Math.min(delayMs, maxDelay) : undefined }
  )
}

/**
 * Enqueue a delayed poll job for a WAIT_FOR_CONDITION step.
 *
 * The activity worker handles `kind: 'condition'` jobs by calling
 * `conditionHandler.evaluateWaitCondition`. This job is the durability
 * backstop behind the event-driven wake: `deadlineAt` travels unchanged across
 * every re-enqueue so the timeout stays anchored to the original step entry.
 */
export async function enqueueConditionCheckJob(params: {
  workflowInstanceId: string
  stepInstanceId: string
  branchInstanceId?: string | null
  tenantId: string
  organizationId: string
  userId?: string
  deadlineAt: string
  attempt: number
  delayMs: number
}): Promise<string> {
  const {
    workflowInstanceId,
    stepInstanceId,
    branchInstanceId,
    tenantId,
    organizationId,
    userId,
    deadlineAt,
    attempt,
    delayMs,
  } = params

  const queue = getActivityQueue()
  const jobId = await queue.enqueue(
    {
      kind: 'condition',
      workflowInstanceId,
      stepInstanceId,
      branchInstanceId: branchInstanceId ?? undefined,
      tenantId,
      organizationId,
      userId,
      deadlineAt,
      attempt,
    },
    { delayMs: delayMs > 0 ? delayMs : undefined }
  )

  return jobId
}

// ============================================================================
// Main Activity Execution Functions
// ============================================================================

/**
 * Execute a single activity with retry logic and timeout
 *
 * @param em - Entity manager
 * @param container - DI container
 * @param activity - Activity definition
 * @param context - Execution context
 * @returns Execution result
 */
export async function executeActivity(
  em: EntityManager,
  container: AwilixContainer,
  activity: ActivityDefinition,
  context: ActivityContext
): Promise<ActivityExecutionResult> {
  assertTrustedEventTriggerIdentity(context.workflowInstance)

  const retryPolicy = activity.retryPolicy || {
    maxAttempts: 1,
    initialIntervalMs: 0,
    backoffCoefficient: 1,
    maxIntervalMs: 0,
  }

  let lastError: any
  let retryCount = 0

  for (let attempt = 0; attempt < retryPolicy.maxAttempts; attempt++) {
    try {
      const startTime = Date.now()

      // Execute with timeout if specified (timeoutMs, or a legacy ISO 8601
      // `timeout` string normalized to ms — see resolveActivityTimeoutMs).
      const timeoutMs = resolveActivityTimeoutMs(activity)
      const result = timeoutMs
        ? await executeWithTimeout(
            (signal) => executeActivityByType(em, container, activity, context, signal),
            timeoutMs
          )
        : await executeActivityByType(em, container, activity, context)

      const executionTimeMs = Date.now() - startTime

      return {
        activityId: activity.activityId,
        activityName: activity.activityName,
        activityType: activity.activityType,
        success: true,
        output: result,
        retryCount: attempt,
        executionTimeMs,
        async: activity.async || false,
      }
    } catch (error) {
      lastError = error
      retryCount = attempt + 1

      // A dry-run refusal is not a failure — nothing was attempted — so retrying
      // it would only re-log the same refusal N times before reaching the same
      // answer.
      if (isDryRunRefusal(error)) break
      if (
        error instanceof CallApiRefusalError ||
        error instanceof InvokeAgentTriggerGrantError ||
        error instanceof InvokeAgentPrincipalMissingError ||
        error instanceof WorkflowExecutionPrincipalMissingError
      ) break
      if (isActivityRefusal(error)) break

      // Log activity retry attempt with context
      if (attempt < retryPolicy.maxAttempts - 1) {
        logger.error('Activity failed; will retry', {
          activityId: activity.activityId,
          activityType: activity.activityType,
          attempt: attempt + 1,
          maxAttempts: retryPolicy.maxAttempts,
          instanceId: context.workflowInstance.id,
          err: error,
        })
      }

      // If not the last attempt, apply backoff and retry
      if (attempt < retryPolicy.maxAttempts - 1) {
        const backoff = calculateBackoff(
          retryPolicy.initialIntervalMs,
          retryPolicy.backoffCoefficient,
          attempt,
          retryPolicy.maxIntervalMs
        )

        await sleep(backoff)
      }
    }
  }

  // All retries exhausted
  const errorMessage = lastError instanceof Error ? lastError.message : String(lastError)
  if (isDryRunRefusal(lastError)) {
    return {
      activityId: activity.activityId,
      activityName: activity.activityName,
      activityType: activity.activityType,
      success: false,
      dryRunRefused: true,
      error: `Dry run stopped: activity type ${lastError.activityType} cannot be simulated (${lastError.reason})`,
      retryCount: 0,
      executionTimeMs: 0,
      async: activity.async || false,
    }
  }
  logger.error('Activity failed after all attempts', {
    activityId: activity.activityId,
    activityType: activity.activityType,
    attempts: retryCount,
    instanceId: context.workflowInstance.id,
    err: lastError,
  })

  return {
    activityId: activity.activityId,
    activityName: activity.activityName,
    activityType: activity.activityType,
    success: false,
    error: `Activity failed after ${retryCount} attempts: ${errorMessage}`,
    ...((lastError instanceof InvokeAgentTriggerGrantError || lastError instanceof InvokeAgentInputRefusalError)
      ? { errorCode: lastError.code }
      : {}),
    retryCount,
    executionTimeMs: 0,
    async: activity.async || false,
  }
}

export interface ExecuteActivitiesOptions {
  /**
   * Hand a synchronous activity with a long `enqueueDelayMs` (a WAIT exceeding
   * `resolveInlineWaitQueueThresholdMs(DB_IDLE_IN_TRANSACTION_TIMEOUT_MS)`,
   * including combined inline WAIT duration already consumed in this batch) to
   * the activity queue instead of sleeping in-process.
   * Only the transition's LAST activity qualifies, so nothing authored after the
   * wait can run before it elapses. Only callers that park on an `async` result
   * (the transition handler) may opt in — a caller that does not would let the
   * run move on without waiting at all.
   */
  queueLongInlineWaits?: boolean
}

function isLongInlineWait(
  activity: ActivityDefinition,
  context: ActivityContext,
  elapsedWaitMs = 0
): boolean {
  const entry = getActivityType(activity.activityType)
  if (!entry?.enqueueDelayMs || entry.async.capable === false) return false
  try {
    const delayMs = entry.enqueueDelayMs(
      interpolateActivityConfig(activity.config, context, activity.activityType, activity.activityName)
    )
    if (delayMs === null || delayMs <= 0) return false
    const thresholdMs = resolveInlineWaitQueueThresholdMs(
      resolveConfiguredIdleInTransactionTimeoutMs()
    )
    return delayMs + elapsedWaitMs > thresholdMs
  } catch {
    return false
  }
}

function resolveCumulativeWaitRefusal(
  activity: ActivityDefinition,
  context: ActivityContext,
  elapsedWaitMs: number
): string | null {
  if (activity.activityType !== 'WAIT' || elapsedWaitMs <= 0) return null
  try {
    const interpolatedConfig = interpolateActivityConfig(
      activity.config,
      context,
      activity.activityType,
      activity.activityName
    )
    assertInProcessWaitWithinTransactionLimit(
      calculateWaitDelayMs(interpolatedConfig),
      elapsedWaitMs
    )
    return null
  } catch (error) {
    if (isActivityRefusal(error)) {
      return error.message
    }
    return null
  }
}

/**
 * Execute multiple activities in sequence
 * Supports both synchronous and asynchronous (queued) execution
 *
 * @param em - Entity manager
 * @param container - DI container
 * @param activities - Array of activity definitions
 * @param context - Execution context
 * @returns Array of execution results
 */
export async function executeActivities(
  em: EntityManager,
  container: AwilixContainer,
  activities: ActivityDefinition[],
  context: ActivityContext,
  options: ExecuteActivitiesOptions = {}
): Promise<ActivityExecutionResult[]> {
  const results: ActivityExecutionResult[] = []

  // A dry run never enqueues. The queue job would carry no `isDryRun` of its
  // own, so a worker picking it up would execute the real effector on its own
  // connection — the isolation would leak out of the request that opted in.
  // Mocks are pure and synchronous, so running them inline loses nothing.
  const forceSynchronous = isDryRunInstance(context.workflowInstance)
  let inlineWaitUsedMs = 0

  for (let i = 0; i < activities.length; i++) {
    const activity = activities[i]
    const isLastActivity = i === activities.length - 1
    const queueAsLongWait =
      !activity.async &&
      options.queueLongInlineWaits === true &&
      isLastActivity &&
      isLongInlineWait(activity, context, inlineWaitUsedMs)

    // Check if activity should run async
    if ((activity.async || queueAsLongWait) && !forceSynchronous) {
      // Enqueue for background execution
      const jobId = await enqueueActivity(em, activity, context)

      results.push({
        activityId: activity.activityId,
        activityName: activity.activityName,
        activityType: activity.activityType,
        success: true, // Queued successfully
        async: true,
        jobId,
        retryCount: 0,
        executionTimeMs: 0,
      })
    } else {
      if (!forceSynchronous) {
        const refusalMessage = resolveCumulativeWaitRefusal(activity, context, inlineWaitUsedMs)
        if (refusalMessage) {
          logger.error('Activity refused before sleeping past idle-in-transaction limit', {
            activityId: activity.activityId,
            activityType: activity.activityType,
            instanceId: context.workflowInstance.id,
            error: refusalMessage,
          })
          results.push({
            activityId: activity.activityId,
            activityName: activity.activityName,
            activityType: activity.activityType,
            success: false,
            error: `Activity failed after 1 attempts: ${refusalMessage}`,
            retryCount: 1,
            executionTimeMs: 0,
            async: false,
          })
          break
        }
      }

      // Execute synchronously (existing logic)
      const executed = await executeActivity(em, container, activity, context)
      // `executeActivity` echoes the AUTHORED `async` flag, which is what the
      // transition handler reads to decide whether to park the token in
      // WAITING_FOR_ACTIVITIES. A dry run that ran an authored-async activity
      // inline must therefore correct the flag, or the run would park waiting
      // for a queue job that was deliberately never enqueued — a deadlock, and
      // the step handler would also misclassify a refusal as "still pending"
      // instead of a failure.
      const result = forceSynchronous && activity.async
        ? { ...executed, async: false }
        : executed
      results.push(result)

      // Stop execution if activity fails (fail-fast)
      if (!result.success) {
        break
      }

      // Emit ACTIVITY_COMPLETED for synchronous activities so Saga compensation
      // can discover and roll back sync activities in LIFO order.
      if (
        !forceSynchronous &&
        !result.async &&
        typeof em?.create === 'function' &&
        typeof em?.persist === 'function' &&
        typeof em?.flush === 'function'
      ) {
        await logWorkflowEvent(em, {
          workflowInstanceId: context.workflowInstance.id,
          stepInstanceId: context.stepInstanceId,
          branchInstanceId: context.branchInstanceId ?? undefined,
          eventType: 'ACTIVITY_COMPLETED',
          eventData: {
            activityId: activity.activityId,
            activityName: activity.activityName || activity.activityType,
            activityType: activity.activityType,
            async: false,
            executionTimeMs: result.executionTimeMs,
          },
          userId: context.userId,
          tenantId: context.workflowInstance.tenantId,
          organizationId: context.workflowInstance.organizationId,
        })
      }

      if (
        !forceSynchronous &&
        activity.activityType === 'WAIT' &&
        result.output &&
        typeof result.output === 'object' &&
        typeof (result.output as { durationMs?: unknown }).durationMs === 'number'
      ) {
        inlineWaitUsedMs += (result.output as { durationMs: number }).durationMs
      }

      // Update workflow context with activity output. SET_VARIABLE outputs
      // land at their assignment paths in top-level context; every other
      // output merges under the activity name/type key (guarding reserved
      // engine keys and prototype keys from being overwritten).
      if (result.output && typeof result.output === 'object') {
        if (activity.activityType === 'SET_VARIABLE' && isSetVariableOutput(result.output)) {
          context.workflowContext = {
            ...context.workflowContext,
            ...buildSetVariableContextPatch(context.workflowContext, result.output.assignments),
          }
        } else {
          const key = activity.activityName || activity.activityType
          if (!isReservedTaskFieldName(key) && !FORBIDDEN_PATH_SEGMENTS.has(key)) {
            context.workflowContext = {
              ...context.workflowContext,
              [key]: result.output,
            }
          }
        }
      }
    }
  }

  return results
}

// ============================================================================
// Activity Type Handlers
// ============================================================================

/**
 * Execute activity based on its type
 */
async function executeActivityByType(
  em: EntityManager,
  container: AwilixContainer,
  activity: ActivityDefinition,
  context: ActivityContext,
  signal?: AbortSignal
): Promise<any> {
  const webhookHeaderTemplates = activity.activityType === 'CALL_WEBHOOK'
    ? parseCallWebhookRuntimeConfig(activity.config).headers
    : undefined
  const interpolatedConfig =
    activity.activityType === 'INVOKE_AGENT'
      ? await interpolateInvokeAgentConfig(activity, context)
      : activity.activityType === 'CALL_API'
        ? activity.config
        : interpolateActivityConfig(activity.config, context, activity.activityType, activity.activityName)

  const entry = getActivityType(activity.activityType)
  if (!entry) {
    throw new ActivityExecutionError(
      `Unknown activity type: ${activity.activityType}`,
      activity.activityType,
      activity.activityName
    )
  }

  // Dry run (spec section 8.2): the ONE place `entry.execute` is reached, so it
  // is the one place the swap has to happen. Everything side-effecting in the
  // engine ends up here — the command bus, the event bus, the mailer, the
  // webhook fetch and the agent bridge — which is what makes "no effector runs"
  // a property of a single branch rather than a checklist.
  if (isDryRunInstance(context.workflowInstance)) {
    const activeApiMockContext =
      activity.activityType === 'CALL_API' ? getActiveWorkflowApiMockContext() : null
    if (
      activity.activityType === 'CALL_API' &&
      activeApiMockContext &&
      (activeApiMockContext.mode === 'mock' || activeApiMockContext.mode === 'replay')
    ) {
      throwIfAborted(signal)
      const simulated = await executeCallApiWithActiveMockContext(
        interpolatedConfig,
        context,
        { activityId: activity.activityId, isDryRun: true },
      )
      await logWorkflowEvent(em, {
        workflowInstanceId: context.workflowInstance.id,
        stepInstanceId: context.stepInstanceId,
        eventType: DRY_RUN_EVENT_TYPES.activitySimulated,
        eventData: {
          activityId: activity.activityId,
          activityName: activity.activityName,
          activityType: activity.activityType,
          output: simulated ?? null,
        },
        tenantId: context.workflowInstance.tenantId,
        organizationId: context.workflowInstance.organizationId,
      })
      return simulated
    }

    if (entry.mock === 'refuse' || entry.mock === undefined) {
      const refusal = new WorkflowDryRunRefusalError(
        activity.activityType,
        entry.mock === 'refuse' ? 'refused' : 'noMock',
        activity.activityName,
      )
      await logWorkflowEvent(em, {
        workflowInstanceId: context.workflowInstance.id,
        stepInstanceId: context.stepInstanceId,
        eventType: DRY_RUN_EVENT_TYPES.activityRefused,
        eventData: {
          activityId: activity.activityId,
          activityName: activity.activityName,
          activityType: activity.activityType,
          reason: refusal.reason,
        },
        tenantId: context.workflowInstance.tenantId,
        organizationId: context.workflowInstance.organizationId,
      })
      throw refusal
    }

    const simulated = entry.mock(interpolatedConfig, context)
    await logWorkflowEvent(em, {
      workflowInstanceId: context.workflowInstance.id,
      stepInstanceId: context.stepInstanceId,
      eventType: DRY_RUN_EVENT_TYPES.activitySimulated,
      eventData: {
        activityId: activity.activityId,
        activityName: activity.activityName,
        activityType: activity.activityType,
        output: simulated ?? null,
      },
      tenantId: context.workflowInstance.tenantId,
      organizationId: context.workflowInstance.organizationId,
    })
    return simulated
  }

  if (activity.activityType === 'WAIT') {
    assertInProcessWaitWithinTransactionLimit(calculateWaitDelayMs(interpolatedConfig))
  }

  // `signal` MUST reach the registry entry: CALL_API / CALL_WEBHOOK thread it
  // into fetch, and without it a per-activity timeout rejects the promise while
  // the HTTP request stays in flight — the phantom-execution bug from #4918.
  return await entry.execute(interpolatedConfig, context, {
    em: em as PostgreSqlEntityManager,
    container,
    signal,
    timeoutMs: resolveActivityTimeoutMs(activity),
    activityId: activity.activityId,
    ...(webhookHeaderTemplates ? { webhookHeaderTemplates } : {}),
  })
}

/**
 * SEND_EMAIL activity handler
 *
 * Sends via the DI-registered emailService when available; without one it
 * reports an honest stub result ({ sent: false, simulated: true, reason: 'no-email-service' }).
 * A real send() failure propagates so the activity retry loop handles it.
 * When a timeout AbortSignal is provided it is forwarded on the send payload and
 * the await is raced against abort (#5148).
 */
export async function executeSendEmail(
  config: any,
  context: ActivityContext,
  container: AwilixContainer,
  signal?: AbortSignal
): Promise<any> {
  const { to, subject, template, templateData, body } = config

  if (!to || !subject) {
    throw new Error('SEND_EMAIL requires "to" and "subject" fields')
  }

  const recipientValues = Array.isArray(to) ? to : [to]
  for (const recipient of recipientValues) {
    if (typeof recipient === 'string' && /[\r\n\0]/.test(recipient)) {
      throw new ActivityRefusalError('SEND_EMAIL "to" field must not contain CR/LF control characters')
    }
  }
  if (typeof subject === 'string' && /[\r\n\0]/.test(subject)) {
    throw new ActivityRefusalError('SEND_EMAIL "subject" field must not contain CR/LF control characters')
  }

  const unresolvedEmailKeys = findUnresolvedTemplateKeys({ to, subject, body, templateData })
  if (unresolvedEmailKeys.length > 0) {
    throw new Error(
      `SEND_EMAIL config contains unresolved template variables for: ${unresolvedEmailKeys.join(', ')}. ` +
        `Check that the workflow context provides these keys.`
    )
  }

  throwIfAborted(signal)

  logger.info('Send email activity invoked', { component: 'SEND_EMAIL', subject })

  let emailService: { send: (input: unknown) => Promise<unknown> | unknown } | undefined
  try {
    emailService = container.resolve<{ send: (input: unknown) => Promise<unknown> | unknown }>('emailService')
  } catch {
    emailService = undefined
  }

  if (emailService && typeof emailService.send === 'function') {
    await raceAbortable(
      Promise.resolve(
        emailService.send({
          to,
          subject,
          template,
          templateData,
          body,
          signal,
        })
      ),
      signal
    )
    throwIfAborted(signal)
    return { sent: true, to, subject, via: 'emailService' }
  }

  logger.warn('SEND_EMAIL has no registered email service; email was not sent', { component: 'SEND_EMAIL', subject })
  return { sent: false, simulated: true, to, subject, via: 'console', reason: 'no-email-service' }
}

/**
 * EMIT_EVENT activity handler
 *
 * Publishes a domain event to the event bus.
 * Honours an activity-timeout AbortSignal by refusing to dispatch after abort
 * (throwIfAborted guard) and by racing the await against the signal via
 * raceAbortable (#5148). The event bus does not declare a signal parameter, so
 * an emit that has already begun cannot be cancelled — same contract as UPDATE_ENTITY.
 */
export async function executeEmitEvent(
  config: any,
  context: ActivityContext,
  container: AwilixContainer,
  signal?: AbortSignal
): Promise<any> {
  const { eventName, payload }: { eventName?: unknown; payload?: Record<string, unknown> } = config

  if (typeof eventName !== 'string' || !eventName) {
    throw new Error('EMIT_EVENT requires "eventName" field')
  }

  // Workflow definitions are tenant-managed input. Private cross-process
  // events coordinate trusted server state (for example closing an in-memory
  // collaboration room), so allowing a workflow to name one would turn a
  // regular event activity into a cross-process invalidation primitive.
  if (isPrivateCrossProcessBroadcastEvent(eventName)) {
    throw new Error(`EMIT_EVENT cannot emit private cross-process event "${eventName}"`)
  }

  const declaration = getDeclaredEvents().find((event) => event.id === eventName)
  if (declaration?.workflowEmittable !== true || declaration.portalBroadcast || declaration.crossProcessBroadcast) {
    throw new Error(`EMIT_EVENT cannot emit event "${eventName}" from a workflow`)
  }

  // Emissions are fire-and-forget and no subscriber validates the payload shape,
  // so an unresolved `{{context.x}}` here is even quieter than on the command
  // path — it ships the literal template to every consumer. Fail loudly instead.
  const unresolvedPayloadKeys = findUnresolvedTemplateKeys(payload)
  if (unresolvedPayloadKeys.length > 0) {
    throw new Error(
      `EMIT_EVENT payload contains unresolved template variables for: ${unresolvedPayloadKeys.join(', ')}. ` +
        `Check that the workflow context provides these keys.`
    )
  }

  throwIfAborted(signal)

  // Get event bus from container
  const eventBus = container.resolve<{ emitEvent: (event: string, payload: unknown, options?: unknown) => Promise<unknown> | unknown }>('eventBus')

  if (!eventBus || typeof eventBus.emitEvent !== 'function') {
    throw new Error('Event bus not available in container')
  }

  // Publish event with workflow metadata
  const { tenantId, organizationId } = context.workflowInstance
  const enrichedPayload: Record<string, unknown> = {
    ...payload,
    tenantId,
    organizationId,
    _workflow: {
      depth: workflowTriggerDepth(context.workflowInstance.context),
      workflowInstanceId: context.workflowInstance.id,
      workflowId: context.workflowInstance.workflowId,
      tenantId,
      organizationId,
    },
  }
  delete enrichedPayload.organizationIds

  await raceAbortable(
    Promise.resolve(
      withWorkflowTriggerDepth(context.workflowInstance.context, () =>
        eventBus.emitEvent(eventName, enrichedPayload, { tenantId, organizationId }))
    ),
    signal
  )
  throwIfAborted(signal)

  return { emitted: true, eventName, payload: enrichedPayload }
}

const UNRESOLVED_TEMPLATE_PATTERN = /\{\{[^}]+\}\}/

function findUnresolvedTemplateKeys(value: unknown, path = ''): string[] {
  if (typeof value === 'string') {
    return UNRESOLVED_TEMPLATE_PATTERN.test(value) ? [path] : []
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => findUnresolvedTemplateKeys(item, `${path}[${index}]`))
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, nested]) =>
      findUnresolvedTemplateKeys(nested, path ? `${path}.${key}` : key)
    )
  }
  return []
}

/**
 * UPDATE_ENTITY activity handler
 *
 * Updates an entity via CommandBus for proper audit logging, undo support, and side effects.
 *
 * Config format:
 * ```json
 * {
 *   "commandId": "sales.documents.update",
 *   "input": {
 *     "id": "{{context.orderId}}",
 *     "statusEntryId": "{{context.approvedStatusId}}"
 *   }
 * }
 * ```
 *
 * Alternative format with statusValue (auto-resolves to statusEntryId):
 * ```json
 * {
 *   "commandId": "sales.orders.update",
 *   "statusDictionary": "sales.order_status",
 *   "input": {
 *     "id": "{{context.orderId}}",
 *     "statusValue": "pending_approval"
 *   }
 * }
 * ```
 *
 * Every `{{...}}` reference in `input` must resolve against the workflow context —
 * an unresolved reference is rejected rather than forwarded to the command bus.
 */
export async function executeUpdateEntity(
  em: EntityManager,
  config: any,
  context: ActivityContext,
  container: AwilixContainer,
  signal?: AbortSignal
): Promise<any> {
  assertTrustedEventTriggerIdentity(context.workflowInstance)

  const { commandId, input, statusDictionary } = config

  if (!commandId) {
    throw new Error('UPDATE_ENTITY requires "commandId" field (e.g., "sales.documents.update")')
  }

  // Gate 1 — the CODE declares this command possible.
  const workflowSafeCommand = getWorkflowSafeCommand(commandId)
  if (!workflowSafeCommand) {
    throw new ActivityRefusalError('UPDATE_ENTITY command is not allowed')
  }

  // Gate 2 — this TENANT switched it on. A tenant that never saved the setting
  // resolves to the grandfathered set, so this is byte-identical to the
  // pre-setting behaviour for every existing tenant.
  const commandPolicy = await resolveWorkflowCommandPolicyForContainer(
    container,
    context.workflowInstance.tenantId,
  )
  throwIfAborted(signal)
  if (!isWorkflowCommandEnabled(workflowSafeCommand, commandPolicy)) {
    throw new Error('UPDATE_ENTITY command is not enabled for this tenant')
  }

  if (!input || typeof input !== 'object') {
    throw new Error('UPDATE_ENTITY requires "input" object with entity data')
  }

  const fallbackUserId = typeof context.userId === 'string' ? context.userId.trim() : ''
  const definition =
    context.workflowInstance.definitionId && typeof em?.findOne === 'function'
      ? await findDefinitionForInstance(em, context.workflowInstance, {
          tenantId: context.workflowInstance.tenantId,
          organizationId: context.workflowInstance.organizationId,
        })
      : null
  const resolvedActorUserId = await resolveWorkflowDefinitionExecutionUserId(
    em as unknown as PostgreSqlEntityManager,
    definition,
    fallbackUserId || null,
  )
  const actorUserId = typeof resolvedActorUserId === 'string' ? resolvedActorUserId.trim() : ''
  if (!actorUserId) {
    throw new ActivityRefusalError('UPDATE_ENTITY requires an authenticated workflow user')
  }

  const authorized = await workflowUserHasAllFeatures(
    container,
    actorUserId,
    workflowSafeCommand.requiredFeatures,
    context.workflowInstance.tenantId,
    context.workflowInstance.organizationId
  )
  throwIfAborted(signal)
  if (!authorized) {
    throw new Error('UPDATE_ENTITY command is not authorized')
  }

  // Resolve CommandBus from container
  const commandBus = container.resolve('commandBus') as any

  if (!commandBus || typeof commandBus.execute !== 'function') {
    throw new Error('CommandBus not available in container')
  }

  const unresolvedKeys = findUnresolvedTemplateKeys(input)
  if (unresolvedKeys.length > 0) {
    throw new Error(
      `UPDATE_ENTITY input contains unresolved template variables for: ${unresolvedKeys.join(', ')}. ` +
        `Check that the workflow context provides these keys.`
    )
  }

  // Prepare final input, resolving statusValue if provided
  let finalInput = { ...input }

  // If statusValue is provided with a statusDictionary, resolve it to statusEntryId
  if (finalInput.statusValue && statusDictionary) {
    const statusEntryId = await resolveDictionaryEntryId(
      em,
      statusDictionary,
      finalInput.statusValue,
      context.workflowInstance.tenantId,
      context.workflowInstance.organizationId
    )
    throwIfAborted(signal)
    if (statusEntryId) {
      finalInput.statusEntryId = statusEntryId
    }
    delete finalInput.statusValue
  }

  // Build synthetic CommandRuntimeContext for workflow execution
  const ctx = {
    container,
    auth: {
      sub: actorUserId,
      tenantId: context.workflowInstance.tenantId,
      orgId: context.workflowInstance.organizationId,
      isSuperAdmin: false,
    },
    organizationScope: null,
    selectedOrganizationId: context.workflowInstance.organizationId,
    organizationIds: context.workflowInstance.organizationId
      ? [context.workflowInstance.organizationId]
      : null,
    ...(await withWorkflowAuditCorrelation(context, container)),
  }

  // Execute the command. A timeout AbortSignal refuses a start (throwIfAborted
  // guard) and races the await via raceAbortable (#5148). CommandBus.execute
  // does not accept a signal, so a write that has already begun cannot be rolled back.
  throwIfAborted(signal)
  const { result, logEntry } = await raceAbortable(
    Promise.resolve(
      withWorkflowTriggerDepth(context.workflowInstance.context, () => commandBus.execute(commandId, {
        input: finalInput,
        ctx,
      }))
    ),
    signal
  )
  throwIfAborted(signal)

  return {
    executed: true,
    commandId,
    result,
    logEntryId: logEntry?.id,
  }
}

function readCorrelationValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

type ProposalVerificationBridgeLike = {
  verifyProposalForInstance?: (args: {
    proposalId: string
    workflowInstanceId: string
    tenantId: string
    organizationId: string
  }) => Promise<boolean>
}

const CORRELATION_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The workflow context is user-writable (task completion merges form data, admins
 * can PATCH it), so a proposal id read from it is stamped only after the optional
 * agent_orchestrator peer confirms the proposal belongs to this very instance.
 * An absent peer, a failed lookup or a mismatch drops the id; the write proceeds.
 */
async function isProposalOfInstance(
  container: AwilixContainer,
  context: ActivityContext,
  proposalId: string,
  workflowInstanceId: string,
): Promise<boolean> {
  const tenantId = context.workflowInstance?.tenantId
  const organizationId = context.workflowInstance?.organizationId
  if (!tenantId || !organizationId) return false
  if (!CORRELATION_UUID_PATTERN.test(proposalId) || !CORRELATION_UUID_PATTERN.test(workflowInstanceId)) return false
  let bridge: ProposalVerificationBridgeLike | undefined
  try {
    bridge = container.resolve<ProposalVerificationBridgeLike>('agentWorkflowBridge')
  } catch {
    return false
  }
  if (!bridge || typeof bridge.verifyProposalForInstance !== 'function') return false
  try {
    return (await bridge.verifyProposalForInstance({ proposalId, workflowInstanceId, tenantId, organizationId })) === true
  } catch {
    return false
  }
}

/**
 * Correlation ids stamped on the action log of a workflow-driven write: the
 * instance always, and the agent proposal whose verdict the run is carrying out
 * when the context holds one (`proposalId` from a human dispose, `agentProposalId`
 * from the inline resolution path) and it is verified to belong to this instance.
 */
async function buildWorkflowAuditCorrelation(
  context: ActivityContext,
  container: AwilixContainer,
): Promise<Record<string, string>> {
  const correlation: Record<string, string> = {}
  const workflowInstanceId = readCorrelationValue(context.workflowInstance?.id)
  if (workflowInstanceId) correlation.workflowInstanceId = workflowInstanceId
  const workflowContext = context.workflowContext ?? {}
  const proposalId =
    readCorrelationValue(workflowContext.proposalId) ?? readCorrelationValue(workflowContext.agentProposalId)
  if (proposalId && workflowInstanceId && (await isProposalOfInstance(container, context, proposalId, workflowInstanceId))) {
    correlation.proposalId = proposalId
  }
  return correlation
}

async function withWorkflowAuditCorrelation(
  context: ActivityContext,
  container: AwilixContainer,
): Promise<{ auditCorrelation?: Record<string, string> }> {
  const auditCorrelation = await buildWorkflowAuditCorrelation(context, container)
  return Object.keys(auditCorrelation).length > 0 ? { auditCorrelation } : {}
}

/**
 * Helper to resolve dictionary entry ID by value
 */
async function resolveDictionaryEntryId(
  em: EntityManager,
  dictionaryKey: string,
  value: string,
  tenantId: string,
  organizationId: string
): Promise<string | null> {
  try {
    // Import here to avoid circular dependencies
    const { Dictionary, DictionaryEntry } = await import('@open-mercato/core/modules/dictionaries/data/entities')
    const scope = { tenantId, organizationId }

    // Find the dictionary
    const dictionary = await findOneWithDecryption(
      em as PostgreSqlEntityManager,
      Dictionary,
      {
        key: dictionaryKey,
        tenantId,
        organizationId,
        deletedAt: null,
      },
      undefined,
      scope,
    )

    if (!dictionary) {
      logger.warn('Dictionary not found', { component: 'UPDATE_ENTITY', dictionaryKey })
      return null
    }

    // Find the entry by normalized value
    const normalizedValue = value.toLowerCase().trim()
    const entry = await findOneWithDecryption(
      em as PostgreSqlEntityManager,
      DictionaryEntry,
      {
        dictionary: dictionary.id,
        tenantId,
        organizationId,
        normalizedValue,
      },
      undefined,
      scope,
    )

    if (!entry) {
      logger.warn('Dictionary entry not found', { component: 'UPDATE_ENTITY', dictionaryKey, value })
      return null
    }

    return entry.id
  } catch (error) {
    logger.error('Error resolving dictionary entry', { component: 'UPDATE_ENTITY', err: error })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.dictionary_entry_resolve_failed' })
    return null
  }
}

/**
 * CALL_WEBHOOK activity handler
 *
 * Makes HTTP request to an external URL. Applies shared SSRF guard
 * (protocol / credentials / blocked host / private IP literal / DNS rebinding)
 * before issuing the request and rejects any 3xx redirect rather than following.
 */
export type CallWebhookDeps = {
  lookupHost?: HostLookup
  allowPrivate?: boolean
  fetchImpl?: typeof fetch
  signal?: AbortSignal
  timeoutMs?: number
  container?: AwilixContainer
  em?: PostgreSqlEntityManager
  grantedFeatures?: readonly string[]
  headerTemplates?: Record<string, string>
}

const WEBHOOK_TIMEOUT_MS = 30_000
const WEBHOOK_MAX_RESPONSE_BYTES = 1024 * 1024

async function readWebhookResponse(response: Response, signal: AbortSignal): Promise<string> {
  const declaredLength = Number(response.headers.get('content-length'))
  if (declaredLength > WEBHOOK_MAX_RESPONSE_BYTES) {
    throw new Error(`[internal] CALL_WEBHOOK response exceeds ${WEBHOOK_MAX_RESPONSE_BYTES} bytes`)
  }
  if (!response.body) return ''

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    for (;;) {
      throwIfAborted(signal)
      const { done, value } = await raceAbortable(reader.read(), signal)
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > WEBHOOK_MAX_RESPONSE_BYTES) {
        throw new Error(`[internal] CALL_WEBHOOK response exceeds ${WEBHOOK_MAX_RESPONSE_BYTES} bytes`)
      }
      chunks.push(value)
    }
    return new TextDecoder().decode(Buffer.concat(chunks, totalBytes))
  } finally {
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

function parseCallWebhookRuntimeConfig(config: unknown, headerTemplates?: Record<string, string>) {
  const candidate = headerTemplates && config !== null && typeof config === 'object' && !Array.isArray(config)
    ? { ...config, headers: headerTemplates }
    : config
  const parsed = callWebhookRuntimeConfigSchema.safeParse(candidate)
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'config'}: ${issue.message}`)
      .join('; ')
    throw new Error(`CALL_WEBHOOK config invalid: ${issues}`)
  }
  return parsed.data
}

function readCallWebhookHeaders(config: unknown): Record<string, string> {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) return {}
  const rawHeaders = (config as Record<string, unknown>).headers
  if (rawHeaders === undefined) return {}
  if (rawHeaders === null || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) {
    throw new Error('[internal] CALL_WEBHOOK headers must be a string record')
  }
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(rawHeaders)) {
    if (typeof value !== 'string') {
      throw new Error('[internal] CALL_WEBHOOK header must be a string')
    }
    headers[name] = value
  }
  return headers
}

export async function executeCallWebhook(
  config: unknown,
  context: ActivityContext,
  deps: CallWebhookDeps = {}
): Promise<any> {
  const { url, method, headers: rawHeaders, body } = parseCallWebhookRuntimeConfig(config, deps.headerTemplates)
  let headers = readCallWebhookHeaders(config)
  if (deps.headerTemplates && (
    Object.keys(headers).length !== Object.keys(deps.headerTemplates).length
    || Object.keys(headers).some((name) => !Object.prototype.hasOwnProperty.call(deps.headerTemplates, name))
  )) {
    throw new Error('[internal] CALL_WEBHOOK headers differ from the authored configuration')
  }
  const legacyTemplatedHeaders = findLegacyTemplatedSecretHeaders(rawHeaders)
  if (legacyTemplatedHeaders.length > 0) {
    logger.warn('CALL_WEBHOOK uses deprecated non-secret template in sensitive header; migrate to {{secret.<integrationId>.<field>}}', {
      workflowInstanceId: context.workflowInstance.id,
      headers: legacyTemplatedHeaders,
    })
  }
  const hasSecretRef = Object.values(rawHeaders ?? {}).some(
    (value) => typeof value === 'string' && containsSecretRefTemplate(value),
  )
  if (hasSecretRef) {
    let grantedFeatures: readonly string[] | undefined = deps.grantedFeatures
    if (!grantedFeatures && deps.em) {
      const definition = await loadInstanceDefinition(deps.em, context.workflowInstance)
      if (definitionDeclaresGrant(definition) && Array.isArray((definition as { grantedFeatures?: unknown })?.grantedFeatures)) {
        grantedFeatures = (definition as { grantedFeatures: string[] }).grantedFeatures
      }
    }
    const canResolveSecrets = hasWebhookSecretResolutionFeature(grantedFeatures)
    if (!canResolveSecrets) {
      throw new Error(
        'CALL_WEBHOOK {{secret.*}} references require an explicit workflow definition grant for integrations.credentials.manage',
      )
    }
    const credentialsService = deps.container
      ? tryResolve<CredentialsResolverLike>(deps.container, 'integrationCredentialsService')
      : null
    const deferredHeaders = Object.fromEntries(Object.entries(rawHeaders ?? {})
      .filter(([, value]) => containsSecretRefTemplate(value)))
    const resolvedHeaders = await resolveWebhookSecretHeaderRefs(
      deferredHeaders,
      credentialsService,
      {
        tenantId: context.workflowInstance.tenantId,
        organizationId: context.workflowInstance.organizationId,
      },
      'workflows.call_webhook',
      { targetUrl: url },
    )
    headers = { ...headers, ...resolvedHeaders }
  }
  if (!deps.headerTemplates) {
    const authoredHeaders = rawHeaders ?? {}
    for (const headerName of legacyTemplatedHeaders) {
      const value: unknown = interpolateActivityConfig(authoredHeaders[headerName], context, 'CALL_WEBHOOK')
      if (typeof value !== 'string') {
        throw new Error('[internal] CALL_WEBHOOK header template must resolve to a string')
      }
      headers[headerName] = value
    }
  }

  const allowPrivate = deps.allowPrivate ?? isAllowPrivateWorkflowWebhookUrlsEnabled()

  return executeWithTimeout(async (deadlineSignal) => {
    const signal = deps.signal
      ? AbortSignal.any([deadlineSignal, deps.signal])
      : deadlineSignal
    throwIfAborted(signal)

    let response: Response | undefined
    try {
      response = await raceAbortable(safeOutboundFetch(
        url,
        {
          method,
          headers: {
            'Content-Type': 'application/json',
            ...headers,
          },
          body: body !== undefined && body !== null ? JSON.stringify(body) : undefined,
          redirect: 'manual',
          signal,
        },
        {
          subject: 'Workflow webhook URL',
          allowPrivate,
          lookupHost: deps.lookupHost,
          fetchImpl: deps.fetchImpl,
        },
      ), signal)

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')
        throw new Error(
          `CALL_WEBHOOK refused to follow redirect ${response.status} to ${
            location ?? '(no Location header)'
          }`
        )
      }

      const text = await readWebhookResponse(response, signal)
      const contentType = response.headers.get('content-type')
      let result: unknown
      if (contentType?.includes('application/json')) {
        if (text.trim().length === 0) {
          result = null
        } else {
          try {
            result = JSON.parse(text)
          } catch (parseError) {
            if (!response.ok) {
              result = text
            } else {
              throw parseError
            }
          }
        }
      } else {
        result = text
      }

      if (!response.ok) {
        throw new Error(
          `Webhook request failed with status ${response.status}: ${JSON.stringify(result)}`
        )
      }

      return { status: response.status, statusText: response.statusText, result }
    } catch (error) {
      if (error instanceof UnsafeOutboundUrlError) {
        throw new Error(
          `CALL_WEBHOOK rejected unsafe URL (reason=${error.reason}): ${error.message}`
        )
      }
      throw error
    } finally {
      void response?.body?.cancel().catch(() => undefined)
    }
  }, deps.timeoutMs && deps.timeoutMs > 0 ? deps.timeoutMs : WEBHOOK_TIMEOUT_MS)
}

function withStepProgressReporter(context: ActivityContext, em?: EntityManager): ActivityContext {
  if (!em || !context.stepInstanceId || context.reportProgress) return context
  const instance = context.workflowInstance
  if (!instance?.id || !instance.tenantId || !instance.organizationId) return context
  return {
    ...context,
    reportProgress: createStepProgressReporter(em, {
      instanceId: instance.id,
      stepInstanceId: context.stepInstanceId,
      tenantId: instance.tenantId,
      organizationId: instance.organizationId,
      userId: context.userId ?? null,
    }),
  }
}

/**
 * EXECUTE_FUNCTION activity handler
 *
 * Calls a registered function from DI container.
 * Forwards the activity-timeout AbortSignal as the third argument so registered
 * functions can cancel cooperative work (#5148).
 */
export async function executeFunction(
  config: any,
  context: ActivityContext,
  container: AwilixContainer,
  signal?: AbortSignal,
  em?: EntityManager
): Promise<any> {
  const { functionName, args = {} } = config

  if (!functionName) {
    throw new Error('EXECUTE_FUNCTION requires "functionName" field')
  }

  throwIfAborted(signal)

  // Look up function in container
  const fnKey = `workflowFunction:${functionName}`

  try {
    const fn = container.resolve(fnKey)

    if (typeof fn !== 'function') {
      throw new Error(`Registered workflow function "${functionName}" is not a function`)
    }

    // Call function with args, context, and optional abort signal (additive —
    // existing two-arg functions ignore the third parameter).
    const functionContext = withStepProgressReporter(context, em)
    const result = await raceAbortable(
      Promise.resolve(fn(args, functionContext, signal)),
      signal
    )
    throwIfAborted(signal)

    return { executed: true, functionName, result }
  } catch (error) {
    if (error instanceof Error && error.message.includes('not registered')) {
      throw new Error(
        `Workflow function "${functionName}" not registered in DI container (key: ${fnKey})`
      )
    }
    throw error
  }
}

/**
 * WAIT activity handler
 *
 * Delays workflow execution for a configured duration or until a specific datetime.
 * - `duration`: relative delay (e.g. "PT5M", "1h", "30s")
 * - `until`: absolute datetime (e.g. "2026-04-15T10:00:00Z")
 * - Sync mode: blocks via sleep (suitable for short delays)
 * - Async mode: delay is handled by the queue's delayMs option;
 *   this handler returns immediately when called from the worker
 */
export async function executeWait(config: any): Promise<any> {
  const durationMs = assertInProcessWaitWithinTransactionLimit(calculateWaitDelayMs(config))

  // In sync mode, actually sleep for the duration
  // In async mode (called from worker), the delay already happened via queue scheduling
  await sleep(durationMs)

  return { waited: true, durationMs }
}

/**
 * SET_VARIABLE activity handler
 *
 * Validates the (already interpolated) assignments and echoes them back as
 * `{ assignments }`. The sync merge points detect this output shape via
 * `isSetVariableOutput` and apply each assignment at its dot path in
 * top-level workflow context (see lib/set-variable.ts) instead of
 * namespacing the output under the activity name/type key.
 */
export async function executeSetVariable(
  config: unknown,
  context: ActivityContext
): Promise<SetVariableOutput> {
  const parsed = setVariableConfigSchema.safeParse(config)
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'config'}: ${issue.message}`)
      .join('; ')
    throw new Error(`SET_VARIABLE config invalid: ${issues}`)
  }

  for (const assignment of parsed.data.assignments) {
    const segments = splitAssignmentPath(assignment.path)
    if (segments === null) {
      throw new Error(
        `SET_VARIABLE assignment path contains a forbidden segment (__proto__, constructor, prototype, or reserved workflow context key): "${assignment.path}"`
      )
    }
    if (segments.length === 0) {
      throw new Error(`SET_VARIABLE assignment path is blank: "${assignment.path}"`)
    }
  }

  return { assignments: parsed.data.assignments }
}

/**
 * INVOKE_AGENT activity handler
 *
 * Runs a callable agent via the agent_orchestrator DI bridge (`agentWorkflowBridge`,
 * an optional peer) and dispositions any proposal:
 * - researcher → returns the agent data; the step proceeds inline (no park).
 * - auto_approved → returns the proposalId; the step proceeds inline (no park).
 * - user_task → returns a result carrying a `__park` marker so the step handler
 *   parks the instance on `INVOKE_AGENT_SIGNAL_NAME`; agent_orchestrator's
 *   dispose path later signals it to resume.
 *
 * `config` is the already-interpolated INVOKE_AGENT config.
 */
type AgentWorkflowBridgeLike = {
  invokeAgentForWorkflow: (args: {
    agentId: string
    input: unknown
    onResult: { autoApproveThreshold: number; autoApproveMargin?: number } | { alwaysAsk: true }
    ctx: {
      tenantId: string
      organizationId: string
      userId?: string
      workflowInstanceId: string
      stepId: string
      /**
       * The step-attempt id. With the instance and the step it IS this
       * invocation's identity, so the run it produces can be correlated by name
       * rather than by "the newest run for this agent since now".
       */
      invocationId?: string
      // Optional interpolated business-record descriptor (invokeAgentConfigSchema.subject).
      subject?: unknown
      // Optional already-resolved Review section (spec 7.5) — who reviews the
      // proposal this step raises, and by when. Absent means the unassigned
      // task the disposition service raised before the section existed.
      review?: AgentDispositionReview
      // Optional per-call model settings (invokeAgentConfigSchema.callSettings).
      callSettings?: InvokeAgentCallSettings
      // Set only by the queued path, which can wait for a deferred outcome.
      deferrable?: boolean
    }
  }) => Promise<
    | { kind: 'research'; data: unknown }
    | { kind: 'auto_approved'; proposalId: string; payload: unknown }
    | { kind: 'user_task'; proposalId: string }
    // The agent proposed nothing: terminal like `researcher`, never parked.
    | { kind: 'none_proposed'; proposalId: string; payload: unknown }
    // The agent PRODUCED files. Terminal and non-mutating, so it routes onto the
    // same governance handle as a research result: the five outcome handles are a
    // vocabulary of DECISIONS, and "it made a document" is not one of them.
    | { kind: 'artifact'; artifacts: unknown[]; summary?: string }
    // An external runtime took the run. Only a deferrable caller may receive it.
    | { kind: 'pending'; runId: string; expiresAt?: string }
  >
}

function tryResolveAgentWorkflowBridge(
  container: AwilixContainer,
): AgentWorkflowBridgeLike | undefined {
  try {
    return container.resolve<AgentWorkflowBridgeLike>('agentWorkflowBridge')
  } catch {
    return undefined
  }
}

class InvokeAgentTriggerGrantError extends Error {
  readonly code = INVOKE_AGENT_TRIGGER_GRANT_REQUIRED
}

export async function createInvokeAgentTriggerGrantError(): Promise<Error> {
  const { t } = await resolveTranslations()
  return new InvokeAgentTriggerGrantError(t(
    INVOKE_AGENT_TRIGGER_GRANT_MESSAGE_KEY,
    INVOKE_AGENT_TRIGGER_GRANT_FALLBACK,
  ))
}

export async function executeInvokeAgent(
  config: unknown,
  context: ActivityContext,
  container: AwilixContainer
): Promise<any> {
  const parsed = invokeAgentConfigSchema.safeParse(config)
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'config'}: ${issue.message}`)
      .join('; ')
    throw new Error(`INVOKE_AGENT config invalid: ${issues}`)
  }
  const { agentId, input, inputFromWorkflowContext, onResult, outputMapping, subject, review, callSettings } = parsed.data
  const agentInput = inputFromWorkflowContext && Object.keys(input).length === 0
    ? Object.fromEntries(
        Object.entries(context.workflowContext).filter(([key]) => !key.startsWith('__') || key === '__files'),
      )
    : input

  // The Review section is resolved HERE, against the context the step ran with,
  // for the same reason a USER_TASK's assignment is resolved at creation rather
  // than at read time: a definition edit while the agent is running must not
  // retro-change who the resulting review task belongs to. `config` reaches this
  // function already interpolated, so a dynamic assignee is either a resolved id
  // or an untouched `{{…}}` token — which `resolveTaskAssignment` reads as the
  // fallback-to-the-role-queue case.
  const dispositionReview = toAgentDispositionReview(resolveAgentReview(review, (value) => value))

  // Fail fast when the optional agent_orchestrator peer is absent — the worker
  // would otherwise enqueue a job that can never run.
  const bridge = tryResolveAgentWorkflowBridge(container)
  if (!bridge) {
    throw new Error('[internal] agent_orchestrator not installed')
  }

  const stepId =
    context.stepContext?.stepId ||
    context.workflowInstance.currentStepId

  // Resolve the traceable principal this agent run executes as, from the
  // workflow instance (NOT the unreliable execution `context.userId`, which is
  // empty for event/sub-workflow paths). Same security model as CALL_API: the
  // run must never exceed the permissions of the human who triggered the
  // workflow, and there is no anonymous "system" fallback —
  // passing an empty user id downstream both poisons the DB transaction
  // (invalid uuid `""`) and would mint a session token attributed to no one.
  const principalEm = container.resolve<PostgreSqlEntityManager>('em')
  const effectiveUserId = await resolveWorkflowPrincipalUserId(principalEm, context.workflowInstance)
  if (!effectiveUserId) {
    if (isUnattendedWorkflowInitiator(context.workflowInstance.metadata?.initiatedBy)) {
      throw await createInvokeAgentTriggerGrantError()
    }
    throw new InvokeAgentPrincipalMissingError(
      `[INVOKE_AGENT] Refusing to execute for workflow instance ${context.workflowInstance.id}: ` +
      `no traceable user (instance initiatedBy) could be resolved. ` +
      `Agent runs must execute under the identity of the user who triggered them.`
    )
  }

  // Parallel-branch agent steps keep the legacy inline path. The async fix below
  // parks and resumes at the INSTANCE level, and sendSignal's FORKED branch
  // resume only matches WAIT_FOR_SIGNAL steps — so an instance-level resume would
  // not reach a parked branch. The claims blueprints (and the common case) run
  // agents sequentially at the instance level; only rarely-used parallel branches
  // hit this fallback, where behavior is unchanged from before.
  if (context.branchInstanceId) {
    const outcome = await bridge.invokeAgentForWorkflow({
      agentId,
      input: agentInput,
      onResult,
      ctx: {
        tenantId: context.workflowInstance.tenantId,
        organizationId: context.workflowInstance.organizationId,
        userId: effectiveUserId,
        workflowInstanceId: context.workflowInstance.id,
        stepId,
        // The step-attempt row id: a retry enters the step again and mints a new
        // one, so it names THIS attempt and no other.
        ...(context.stepInstanceId ? { invocationId: context.stepInstanceId } : {}),
        ...(subject ? { subject } : {}),
        ...(dispositionReview ? { review: dispositionReview } : {}),
        ...(callSettings ? { callSettings } : {}),
      },
    })
    if (outcome.kind === 'pending') {
      throw new ExternalRuntimeNotDeferrableError()
    }
    if (outcome.kind === 'research') {
      return { kind: 'research', agentId, data: outcome.data }
    }
    if (outcome.kind === 'artifact') {
      return { kind: 'artifact', agentId, artifacts: outcome.artifacts, summary: outcome.summary }
    }
    if (outcome.kind === 'auto_approved' || outcome.kind === 'none_proposed') {
      return { kind: outcome.kind, agentId, proposalId: outcome.proposalId, proposalPayload: outcome.payload }
    }
    return {
      kind: 'user_task',
      agentId,
      proposalId: outcome.proposalId,
      __park: { signalName: INVOKE_AGENT_SIGNAL_NAME },
    }
  }

  if (!context.stepInstanceId) {
    throw new Error('[internal] INVOKE_AGENT requires a step instance to park on')
  }

  // Run the agent OUTSIDE the workflow transaction. Previously the agent ran
  // inline here, on the workflow's transactional EM: a failing statement aborted
  // the whole workflow transaction ("current transaction is aborted, …") and
  // long-running/external agents held the workflow transaction open. Instead we
  // enqueue a dedicated job and PARK the step on the proposal-ready signal: the
  // workflow-invoke-agent worker runs the agent on its own connection and
  // resumes the parked step via sendSignal. user_task outcomes stay parked until
  // agent_orchestrator's human dispose fires the same signal — identical to the
  // prior park behavior.
  const queue = getInvokeAgentQueue()
  const job: WorkflowActivityJobInvokeAgent = {
    kind: 'invoke_agent',
    workflowInstanceId: context.workflowInstance.id,
    branchInstanceId: context.branchInstanceId ?? undefined,
    stepInstanceId: context.stepInstanceId,
    stepId,
    signalName: INVOKE_AGENT_SIGNAL_NAME,
    agentId,
    input: agentInput,
    onResult,
    ...(outputMapping ? { outputMapping } : {}),
    ...(subject ? { subject } : {}),
    ...(dispositionReview ? { review: dispositionReview } : {}),
    ...(callSettings ? { callSettings } : {}),
    tenantId: context.workflowInstance.tenantId,
    organizationId: context.workflowInstance.organizationId,
    userId: effectiveUserId,
  }
  const jobId = await queue.enqueue(job, { delayMs: INVOKE_AGENT_ENQUEUE_DELAY_MS })

  return {
    kind: 'pending_agent',
    agentId,
    jobId,
    __park: { signalName: INVOKE_AGENT_SIGNAL_NAME },
  }
}

function isMissingApiKeyOneTimeIssuerError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { name?: unknown; message?: unknown }
  if (candidate.name !== 'AwilixResolutionError') return false
  const message = typeof candidate.message === 'string' ? candidate.message : ''
  return /Could not resolve ['"]apiKeyOneTimeIssuer['"]/.test(message)
}

function resolveApiKeyOneTimeIssuer(container: AwilixContainer): ApiKeyOneTimeIssuer | null {
  if (
    typeof container.hasRegistration === 'function' &&
    !container.hasRegistration('apiKeyOneTimeIssuer')
  ) {
    return null
  }
  let candidate: unknown
  try {
    candidate = container.resolve<ApiKeyOneTimeIssuer | null | undefined>('apiKeyOneTimeIssuer')
  } catch (error) {
    if (isMissingApiKeyOneTimeIssuerError(error)) {
      return null
    }
    throw error
  }
  if (candidate === null || candidate === undefined) {
    return null
  }
  if (typeof (candidate as ApiKeyOneTimeIssuer).withOneTimeApiKey !== 'function') {
    throw new Error(
      '[CALL_API] Registered apiKeyOneTimeIssuer service is invalid: missing withOneTimeApiKey().',
    )
  }
  return candidate as ApiKeyOneTimeIssuer
}

const CALL_API_TIMEOUT_MS = 30_000
const CALL_API_MAX_RESPONSE_BYTES = 1024 * 1024
const CALL_API_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const CALL_API_HEADER_CONTROL_PATTERN = /[\r\n\0]/
const FORBIDDEN_CALL_API_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'cookie',
  'set-cookie',
  'host',
  'x-forwarded-host',
  'x-forwarded-for',
  'x-forwarded-proto',
  'x-real-ip',
  'x-tenant-id',
  'x-organization-id',
  'x-workflow-instance-id',
  'x-om-effective-organization',
  'origin',
  'referer',
])

function sanitizeCallApiHeaders(rawHeaders: unknown): Record<string, string> {
  if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) {
    return {}
  }
  const sanitized: Record<string, string> = {}
  for (const [rawName, rawValue] of Object.entries(rawHeaders as Record<string, unknown>)) {
    if (rawValue === undefined || rawValue === null) continue
    if (CALL_API_HEADER_CONTROL_PATTERN.test(rawName) || !CALL_API_HEADER_NAME_PATTERN.test(rawName)) {
      throw new CallApiRefusalError(`CALL_API refused invalid header name: "${rawName.replace(/[\r\n\0]/g, '')}"`)
    }
    const stringValue = String(rawValue)
    if (CALL_API_HEADER_CONTROL_PATTERN.test(stringValue)) {
      throw new CallApiRefusalError(`CALL_API refused header "${rawName}" containing CR/LF control characters`)
    }
    if (FORBIDDEN_CALL_API_HEADERS.has(rawName.toLowerCase())) {
      continue
    }
    sanitized[rawName] = stringValue
  }
  return sanitized
}

async function readBoundedCallApiResponseText(
  response: Response,
  signal: AbortSignal,
  maxBytes = CALL_API_MAX_RESPONSE_BYTES,
): Promise<string | null> {
  const declaredLength = Number(response.headers.get('content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new CallApiRefusalError(`[internal] CALL_API response exceeds ${maxBytes} bytes`)
  }
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    try {
      for (;;) {
        throwIfAborted(signal)
        const { done, value } = await raceAbortable(reader.read(), signal)
        if (done) break
        totalBytes += value.byteLength
        if (totalBytes > maxBytes) {
          throw new CallApiRefusalError(`[internal] CALL_API response exceeds ${maxBytes} bytes`)
        }
        chunks.push(value)
      }
      return new TextDecoder().decode(Buffer.concat(chunks, totalBytes))
    } finally {
      void reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
  }
  if (typeof response.text === 'function') {
    const text = await raceAbortable(response.text(), signal)
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new CallApiRefusalError(`[internal] CALL_API response exceeds ${maxBytes} bytes`)
    }
    return text
  }
  return null
}

function resolveCallApiStepId(context: ActivityContext): string | undefined {
  const stepContextStepId = context.stepContext?.stepId
  if (typeof stepContextStepId === 'string' && stepContextStepId.length > 0) {
    return stepContextStepId
  }
  const currentStepId = context.workflowInstance?.currentStepId
  return typeof currentStepId === 'string' && currentStepId.length > 0 ? currentStepId : undefined
}

async function prepareCallApiInvocation(
  config: unknown,
  context: ActivityContext,
  activityId?: string,
): Promise<{
  method: string
  sanitizedUserHeaders: Record<string, string>
  body: unknown
  validateTenantMatch: boolean
  requestUrl: URL
  descriptor: WorkflowApiCallDescriptor
}> {
  const rawConfig: Record<string, unknown> =
    config && typeof config === 'object' ? (config as Record<string, unknown>) : {}
  const rawEndpoint = rawConfig.endpoint
  if (typeof rawEndpoint !== 'string' || !rawEndpoint) {
    throw new Error('CALL_API requires "endpoint" field')
  }

  const { endpoint: _ignoredRawEndpoint, ...restRawConfig } = rawConfig
  const interpolatedConfig = interpolateActivityConfig(restRawConfig, context, 'CALL_API')

  const {
    method = 'GET',
    headers = {},
    body,
    validateTenantMatch = true,
  } = interpolatedConfig

  const normalizedMethod = typeof method === 'string' && method.trim().length > 0 ? method : 'GET'
  const sanitizedUserHeaders = sanitizeCallApiHeaders(headers)
  const requestUrl = await resolveCallApiEndpointTemplate(rawEndpoint, context)
  const stepId = resolveCallApiStepId(context)

  return {
    method: normalizedMethod,
    sanitizedUserHeaders,
    body,
    validateTenantMatch: Boolean(validateTenantMatch),
    requestUrl,
    descriptor: {
      method: normalizedMethod,
      url: requestUrl.href,
      headers: sanitizedUserHeaders,
      body,
      stepId,
      activityId,
    },
  }
}

function applyWorkflowApiMockResolution(
  resolution: WorkflowApiMockResolution,
  params: {
    requestUrl: URL
    validateTenantMatch: boolean
    workflowInstance: WorkflowInstance
    method: string
    stepId?: string
    activityId?: string
  },
): Record<string, unknown> {
  if (resolution.kind === 'error') {
    throw new WorkflowApiMockError({
      code: 'workflow_api_mock_error',
      message: resolution.error.message,
      method: params.method,
      url: redactWorkflowApiUrl(params.requestUrl.href),
      stepId: params.stepId,
      activityId: params.activityId,
      retriable: resolution.error.retriable,
    })
  }

  const { status, statusText, headers, body } = resolution.response
  if (status < 200 || status >= 300) {
    classifyAndThrowError(status, body, params.requestUrl.href)
  }

  if (params.validateTenantMatch && body && typeof body === 'object') {
    const responseTenantId = (body as { tenantId?: unknown }).tenantId
    if (responseTenantId && responseTenantId !== params.workflowInstance.tenantId) {
      throw new CallApiRefusalError(
        `Tenant ID mismatch: workflow expects ${params.workflowInstance.tenantId} but API returned ${String(responseTenantId)}`,
      )
    }
  }

  return {
    status,
    statusText,
    headers,
    body,
    authenticated: true,
    tenantId: params.workflowInstance.tenantId,
    organizationId: params.workflowInstance.organizationId,
  }
}

/**
 * Resolve a `CALL_API` activity strictly against an active `mock` or `replay`
 * context without minting credentials or touching the network. Used by dry-run
 * execution and the `test-step` route when inline API mocks are provided.
 */
export async function executeCallApiWithActiveMockContext(
  config: unknown,
  context: ActivityContext,
  options?: { activityId?: string; isDryRun?: boolean },
): Promise<Record<string, unknown>> {
  const prepared = await prepareCallApiInvocation(config, context, options?.activityId)
  const decision = resolveActiveWorkflowApiMockCall(prepared.descriptor, {
    isDryRun: options?.isDryRun ?? true,
  })
  if (decision.kind !== 'mocked') {
    throw new WorkflowDryRunRefusalError('CALL_API', 'refused')
  }
  return applyWorkflowApiMockResolution(decision.resolution, {
    requestUrl: prepared.requestUrl,
    validateTenantMatch: prepared.validateTenantMatch,
    workflowInstance: context.workflowInstance,
    method: prepared.method,
    stepId: prepared.descriptor.stepId,
    activityId: options?.activityId,
  })
}

/**
 * CALL_API activity handler
 *
 * Makes authenticated HTTP request to internal Open Mercato APIs
 * - Soft-resolves `apiKeyOneTimeIssuer` from DI to mint a short-lived one-time API key
 * - Caps initiator-backed keys with the user’s effective ACL via `actingUserId`
 * - Injects tenant/organization context headers (enforcing precedence & denylist)
 * - Validates URL security (SSRF prevention)
 * - Enforces default timeout and streaming response byte cap
 * - Classifies errors (retriable vs non-retriable)
 * - Deletes API key after request (no stored credentials!)
 */
export async function executeCallApi(
  em: EntityManager,
  config: any,
  context: ActivityContext,
  container: AwilixContainer,
  signal?: AbortSignal,
  options?: { timeoutMs?: number; activityId?: string },
): Promise<any> {
  assertTrustedEventTriggerIdentity(context.workflowInstance)

  // 1 & 2. Validate raw endpoint presence, interpolate non-endpoint fields once,
  //        sanitize custom headers, and resolve/encode the endpoint template with
  //        traversal & SSRF guards (#13908).
  const prepared = await prepareCallApiInvocation(config, context, options?.activityId)
  const {
    method,
    sanitizedUserHeaders,
    body,
    validateTenantMatch,
    requestUrl,
    descriptor,
  } = prepared

  // 2b. Consult an active AsyncLocalStorage mock/record-replay context before
  //     minting credentials or issuing any outbound HTTP request.
  throwIfAborted(signal)
  const isDryRun = isDryRunInstance(context.workflowInstance)
  const mockDecision = resolveActiveWorkflowApiMockCall(descriptor, { isDryRun })
  if (mockDecision.kind === 'mocked') {
    return applyWorkflowApiMockResolution(mockDecision.resolution, {
      requestUrl,
      validateTenantMatch,
      workflowInstance: context.workflowInstance,
      method,
      stepId: descriptor.stepId,
      activityId: options?.activityId,
    })
  }
  if (mockDecision.kind === 'record' && isDryRun) {
    throw new WorkflowDryRunRefusalError('CALL_API', 'refused')
  }
  const recordOccurrence = mockDecision.kind === 'record' ? mockDecision.occurrence : null

  // 3. Soft-resolve the API Keys-owned one-time credential issuer from the active container.
  //    A missing registration takes the translated API Keys-unavailable refusal; a present
  //    dependency that fails propagates into normal activity failure and retry classification.
  const apiKeyOneTimeIssuer = resolveApiKeyOneTimeIssuer(container)
  if (!apiKeyOneTimeIssuer) {
    throw await createCallApiError(
      'workflows.errors.callApi.apiKeysModuleDisabled',
      'CALL_API needs the api_keys module to authenticate internal calls',
    )
  }

  // 4. Resolve active user roles on a context-free EntityManager fork outside the surrounding
  //    workflow transaction (matching the isolated-EM convention).
  const roleResolutionEm = container
    .resolve<PostgreSqlEntityManager>('em')
    .fork({ clear: true, freshEventManager: true, useContext: false }) as PostgreSqlEntityManager

  // 5. A definition grant supplies its own principal. Otherwise the initiating
  //    user’s active roles and personal ACL cap the one-time key. Never fall
  //    back to the definition author when no authorized principal is available.
  const { roleIds: resolvedRoleIds, actingUserId } = await resolveCallApiPrincipal(
    roleResolutionEm,
    context.workflowInstance,
  )

  if (resolvedRoleIds.length === 0) {
    throw new CallApiRefusalError(
      `[CALL_API] Refusing to execute CALL_API for workflow instance ${context.workflowInstance.id}: ` +
      `no traceable user roles could be resolved from the workflow instance or definition. ` +
      `CALL_API activities must run under the identity of the user who triggered them.`
    )
  }

  // Defense-in-depth against confused-deputy secret exfiltration: when CALL_API
  // runs under the initiating user's ambient roles (no explicit definition
  // `grantedFeatures`), refuse secret/credential/key/auth management endpoints.
  if (actingUserId !== null) {
    assertAllowedInitiatorCallApiUrl(requestUrl)
  }

  const effectiveTimeoutMs =
    options?.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : CALL_API_TIMEOUT_MS

  // 6. Execute request with a one-time API key issued by the API Keys provider
  return await apiKeyOneTimeIssuer.withOneTimeApiKey(
    {
      name: `__workflow_${context.workflowInstance.id}__`,
      description: `One-time key for workflow ${context.workflowInstance.workflowId} instance ${context.workflowInstance.id}`,
      tenantId: context.workflowInstance.tenantId,
      organizationId: context.workflowInstance.organizationId,
      roles: resolvedRoleIds,
      ...(actingUserId ? { actingUserId } : {}),
      expiresAt: null,
    },
    async (apiKeySecret) => {
      // Spread sanitized user headers BEFORE engine auth/tenancy headers so
      // trusted engine headers can never be overridden or shadowed.
      const requestHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        ...sanitizedUserHeaders,
        'Authorization': `apikey ${apiKeySecret}`,
        'X-Tenant-Id': context.workflowInstance.tenantId,
        'X-Organization-Id': context.workflowInstance.organizationId,
        'X-Workflow-Instance-Id': context.workflowInstance.id,
      }
      const recordDescriptor: WorkflowApiCallDescriptor = {
        ...descriptor,
        headers: requestHeaders,
      }

      return await executeWithTimeout(async (deadlineSignal) => {
        const effectiveSignal = signal
          ? AbortSignal.any([deadlineSignal, signal])
          : deadlineSignal
        throwIfAborted(effectiveSignal)

        let response: Response | undefined
        let fixtureRecorded = false
        try {
          const guarded = await fetchCallApiWithGuardedRedirects(
            requestUrl,
            {
              method,
              headers: requestHeaders,
              body: body ? JSON.stringify(body) : undefined,
              signal: effectiveSignal,
            },
            actingUserId !== null ? assertAllowedInitiatorCallApiUrl : undefined,
          )
          response = guarded.response
          const responseUrl = guarded.url

          // Parse response body with streaming byte cap (JSON-safe)
          let responseBody: any
          const contentType = response.headers.get('content-type')
          const rawText = await readBoundedCallApiResponseText(response, effectiveSignal)

          if (rawText !== null) {
            if (contentType && contentType.includes('application/json')) {
              try {
                responseBody = rawText.trim().length > 0 ? JSON.parse(rawText) : null
              } catch {
                responseBody = null
              }
            } else {
              responseBody = rawText
            }
          } else {
            try {
              if (contentType && contentType.includes('application/json') && typeof response.json === 'function') {
                responseBody = await raceAbortable(response.json(), effectiveSignal)
                if (
                  responseBody !== null &&
                  responseBody !== undefined &&
                  Buffer.byteLength(JSON.stringify(responseBody), 'utf8') > CALL_API_MAX_RESPONSE_BYTES
                ) {
                  throw new CallApiRefusalError(
                    `[internal] CALL_API response exceeds ${CALL_API_MAX_RESPONSE_BYTES} bytes`
                  )
                }
              } else {
                responseBody = null
              }
            } catch (error) {
              if (error instanceof CallApiRefusalError) throw error
              responseBody = null
            }
          }

          if (recordOccurrence !== null) {
            recordWorkflowApiCallFixture(
              recordDescriptor,
              recordOccurrence,
              {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers,
                body: responseBody,
              },
            )
            fixtureRecorded = true
          }

          // Check for HTTP errors and classify
          if (!response.ok) {
            classifyAndThrowError(response.status, responseBody, responseUrl.href)
          }

          // Validate tenant match (security check)
          if (validateTenantMatch && responseBody && typeof responseBody === 'object') {
            if (responseBody.tenantId && responseBody.tenantId !== context.workflowInstance.tenantId) {
              throw new CallApiRefusalError(
                `Tenant ID mismatch: workflow expects ${context.workflowInstance.tenantId} but API returned ${responseBody.tenantId}`
              )
            }
          }

          // Return structured result
          return {
            status: response.status,
            statusText: response.statusText,
            headers: Object.fromEntries(response.headers.entries()),
            body: responseBody,
            authenticated: true,
            tenantId: context.workflowInstance.tenantId,
            organizationId: context.workflowInstance.organizationId,
          }
        } catch (error) {
          if (recordOccurrence !== null && !fixtureRecorded) {
            recordWorkflowApiCallFixture(recordDescriptor, recordOccurrence, {
              error: {
                message: error instanceof Error ? error.message : String(error),
                ...((error as { retriable?: unknown })?.retriable === true ? { retriable: true } : {}),
              },
            })
            fixtureRecorded = true
          }
          throw error
        } finally {
          void response?.body?.cancel().catch(() => undefined)
        }
      }, effectiveTimeoutMs)
    }
  )
}

// ============================================================================
// CALL_API Helper Functions
// ============================================================================

export type CallApiInstanceLike = {
  id: string
  tenantId: string
  organizationId: string
  definitionId: string
  metadata?: { initiatedBy?: string | null } | null
}

async function resolveActiveRoleIdsForUser(
  em: PostgreSqlEntityManager,
  userId: string,
  scope: { tenantId: string; organizationId: string },
): Promise<string[]> {
  if (userId.startsWith('api_key:')) return []
  const { findOneWithDecryption, findWithDecryption } = await import('@open-mercato/shared/lib/encryption/find')
  const { User, UserRole, Role } = await import('../../auth/data/entities')

  const user = await findOneWithDecryption(em, User, {
    id: userId,
    tenantId: scope.tenantId,
    deletedAt: null,
  }, {}, scope)
  if (!user) return []

  const userRoles = await findWithDecryption(
    em,
    UserRole,
    { user: user.id, deletedAt: null },
    { populate: ['role'] },
    scope,
  )
  const roleIds = userRoles
    .map(ur => typeof ur.role === 'string' ? ur.role : ur.role?.id)
    .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)

  if (roleIds.length === 0) return []

  const scopedRoles = await findWithDecryption(em, Role, {
    id: { $in: roleIds },
    tenantId: scope.tenantId,
    deletedAt: null,
  }, {}, scope)
  return scopedRoles.map(role => role.id)
}

/**
 * Loads the instance's definition (including soft-deleted rows, so an execution
 * grant on a deleted definition still binds a run that is still executing).
 */
async function loadInstanceDefinition(em: PostgreSqlEntityManager, instance: CallApiInstanceLike) {
  if (!instance.definitionId) return null
  const { findOneWithDecryption } = await import('@open-mercato/shared/lib/encryption/find')
  const { WorkflowDefinition } = await import('../data/entities')
  return findOneWithDecryption(
    em,
    WorkflowDefinition,
    { id: instance.definitionId, tenantId: instance.tenantId },
    {},
    { tenantId: instance.tenantId, organizationId: instance.organizationId },
  )
}

export type CallApiPrincipal = {
  roleIds: string[]
  actingUserId: string | null
}

export async function resolveCallApiPrincipal(
  em: PostgreSqlEntityManager,
  instance: CallApiInstanceLike,
): Promise<CallApiPrincipal> {
  assertTrustedEventTriggerIdentity(instance)

  if (!instance.definitionId) return { roleIds: [], actingUserId: null }

  const scope = { tenantId: instance.tenantId, organizationId: instance.organizationId }
  const definition = await loadInstanceDefinition(em, instance)

  // 0. A definition that declares its own execution grant ALWAYS acts as its
  //    own least-privilege principal, whoever started the run — otherwise a
  //    CALL_API activity would mint a key carrying the starting admin's roles
  //    and route straight around the grant. Execution-grant principals carry
  //    no personal UserAcl override, so actingUserId stays null.
  if (definitionDeclaresGrant(definition)) {
    const principalUserId = await resolveWorkflowDefinitionExecutionUserId(em, definition, null)
    const roleIds = principalUserId ? await resolveActiveRoleIdsForUser(em, principalUserId, scope) : []
    return { roleIds, actingUserId: null }
  }

  // 1. Prefer the triggering user (whoever manually started this instance).
  //    WorkflowInstance.metadata.initiatedBy is the canonical record of that
  //    principal for user-started instances; use their current role set and
  //    bind actingUserId so CALL_API is also capped by their personal ACL.
  //    Refuse if the initiator has no active scoped roles — do not fall back
  //    to the definition author, which would escalate the initiator's privileges.
  const initiatorUserId = normalizeWorkflowUserId(instance.metadata?.initiatedBy)
  if (initiatorUserId) {
    const roleIds = await resolveActiveRoleIdsForUser(em, initiatorUserId, scope)
    return { roleIds, actingUserId: roleIds.length > 0 ? initiatorUserId : null }
  }

  // 2. No recorded initiator: refuse. Falling back to the definition author
  //    would let error handlers and process triggers run with the author's
  //    roles. Soft-deleted definitions are already excluded by the grant path.
  return { roleIds: [], actingUserId: null }
}

export async function resolveCallApiRoleIds(
  em: PostgreSqlEntityManager,
  instance: CallApiInstanceLike,
): Promise<string[]> {
  const { roleIds } = await resolveCallApiPrincipal(em, instance)
  return roleIds
}

/**
 * Resolve the traceable principal user id an INVOKE_AGENT run executes as.
 *
 * Mirrors `resolveCallApiRoleIds`' principal chain so workflow-originated agent
 * runs carry the same audited identity as CALL_API:
 *   1. The instance's `metadata.initiatedBy` (whoever started it; inherited by
 *      sub-workflows from the parent instance).
 *   2. Unattended markers (`trigger:`, `error-handler:`, `process:`) and a
 *      missing initiator resolve to no principal.
 *
 * Both are outranked by the definition's own `grantedFeatures` execution
 * principal when it declares one (see `lib/definition-grant.ts`).
 *
 * Returns `null` when no traceable principal exists — callers MUST refuse rather
 * than fall back to an empty/anonymous user id (which breaks uuid columns and
 * bypasses RBAC attribution).
 */
export async function resolveWorkflowPrincipalUserId(
  em: PostgreSqlEntityManager,
  instance: CallApiInstanceLike
): Promise<string | null> {
  assertTrustedEventTriggerIdentity(instance)

  const definition = await loadInstanceDefinition(em, instance)

  // 0. A declared execution grant outranks both — the run acts as its own
  //    principal regardless of who started it.
  if (definitionDeclaresGrant(definition)) {
    return resolveWorkflowDefinitionExecutionUserId(em, definition, null)
  }

  const initiatorUserId = normalizeWorkflowUserId(instance.metadata?.initiatedBy)
  if (initiatorUserId) return initiatorUserId

  return null
}

const CALL_API_MAX_REDIRECTS = 3
const CALL_API_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

class InvokeAgentPrincipalMissingError extends Error {}

export class CallApiRefusalError extends Error {}

async function createCallApiError(key: string, fallback: string, params?: TranslateParams): Promise<Error> {
  const { translate } = await resolveTranslations()
  return new CallApiRefusalError(translate(key, fallback, params))
}

function createAppUrlNotHttpError(appUrl: string): Promise<Error> {
  return createCallApiError(
    'workflows.errors.callApi.appUrlNotHttp',
    'CALL_API requires an http(s) APP_URL, got: {appUrl}',
    { appUrl },
  )
}

async function unwrapCallApiEndpointResolution(resolution: CallApiEndpointResolution): Promise<URL> {
  if (resolution.ok) return resolution.url
  switch (resolution.code) {
    case 'appUrlNotHttp':
      throw await createAppUrlNotHttpError(resolution.appUrl)
    case 'endpointCredentials':
      throw await createCallApiError(
        'workflows.errors.callApi.endpointCredentials',
        'SSRF Prevention: CALL_API endpoint must not contain credentials',
      )
    case 'originMismatch':
      throw await createCallApiError(
        'workflows.errors.callApi.originMismatch',
        'SSRF Prevention: CALL_API endpoint origin ({endpointOrigin}) does not match APP_URL origin ({appUrlOrigin})',
        { endpointOrigin: resolution.endpointOrigin, appUrlOrigin: resolution.appUrlOrigin },
      )
    case 'invalidUrl':
      throw new CallApiRefusalError(`Invalid endpoint URL: ${resolution.endpoint}`)
    case 'apiPathOnly':
      throw new CallApiRefusalError(`CALL_API only supports /api/* paths, got: ${resolution.endpoint}`)
    case 'endpointMustDeclareStaticPath':
      throw await createCallApiError(
        'workflows.errors.callApi.endpointMustDeclareStaticPath',
        'CALL_API endpoint must declare a static /api/* route prefix before any interpolated values',
      )
    case 'unsafeInterpolatedSegment':
      throw await createCallApiError(
        'workflows.errors.callApi.unsafeInterpolatedSegment',
        'CALL_API refused an interpolated endpoint value that could alter the request path or query',
      )
    case 'pathPrefixMismatch':
      throw await createCallApiError(
        'workflows.errors.callApi.pathPrefixMismatch',
        'CALL_API refused an endpoint whose resolved path escaped the configured route template',
      )
  }
}

/**
 * Interpolate a CALL_API endpoint template with URL-part-aware encoding and
 * traversal guards, then validate origin and `/api/` prefix against APP_URL.
 */
async function resolveCallApiEndpointTemplate(
  endpointTemplate: string,
  context: ActivityContext,
): Promise<URL> {
  const appUrl = process.env.APP_URL || 'http://localhost:3000'
  const strict = context.interpolationMode === 'strict'
  let resolution: CallApiEndpointResolution
  try {
    resolution = resolveTemplatedCallApiUrl(endpointTemplate, appUrl, (rawToken) =>
      interpolateToken(rawToken, context.workflowContext, context.workflowInstance, strict),
    )
  } catch (error) {
    if (error instanceof WorkflowInterpolationError) {
      throw new ActivityExecutionError(error.message, 'CALL_API', undefined, { token: error.token })
    }
    throw error
  }
  return unwrapCallApiEndpointResolution(resolution)
}

/**
 * Resolve a concrete CALL_API endpoint to the URL the one-time API key may be sent to
 * (SSRF prevention). Relative paths are joined to APP_URL; relative and absolute
 * endpoints must both resolve to APP_URL's exact origin (scheme, host and port)
 * and to a path under APP_URL's `/api/`.
 */
async function resolveCallApiUrl(endpoint: string): Promise<URL> {
  const appUrl = process.env.APP_URL || 'http://localhost:3000'
  return unwrapCallApiEndpointResolution(resolveConcreteCallApiUrl(endpoint, appUrl))
}

function assertAllowedInitiatorCallApiUrl(targetUrl: URL | string): void {
  let normalizedPath = (targetUrl instanceof URL ? targetUrl : new URL(targetUrl)).pathname
  for (let decodePass = 0; decodePass < 2; decodePass += 1) {
    let decoded: string
    try {
      decoded = decodeURIComponent(normalizedPath)
    } catch {
      if (decodePass === 0) {
        throw new CallApiRefusalError(
          `[CALL_API] Refusing to invoke endpoint with malformed percent-encoding under initiator permissions.`,
        )
      }
      // A literal '%' decoded from a valid '%25' (for example '100%25%20cotton' -> '100% cotton')
      // is not malformed input; only re-decode valid %XX octets on the second pass.
      decoded = normalizedPath.replace(/%[0-9a-fA-F]{2}/g, (match) => {
        try {
          return decodeURIComponent(match)
        } catch {
          return match
        }
      })
    }
    if (decoded === normalizedPath) break
    normalizedPath = decoded
  }
  if (/[\x00-\x1f\x7f]/.test(normalizedPath)) {
    throw new CallApiRefusalError(
      `[CALL_API] Refusing to invoke endpoint containing control characters under initiator permissions.`,
    )
  }
  const collapsed = posixPath
    .normalize(normalizedPath.replace(/\\/g, '/'))
    .replace(/\/+/g, '/')
    .toLowerCase()
  const apiIdx = collapsed.indexOf('/api/')
  const pathname = apiIdx >= 0 ? collapsed.slice(apiIdx) : collapsed
  if (isRestrictedCallApiEndpoint(pathname)) {
    throw new CallApiRefusalError(
      `[CALL_API] Refusing to invoke sensitive endpoint "${pathname}" under initiator permissions. ` +
      `Declare explicit workflow definition grantedFeatures to authorize access.`,
    )
  }
}

/**
 * Send a CALL_API request without letting fetch follow redirects on its own.
 * A redirect is followed only when its target passes `resolveCallApiUrl`, so the
 * one-time API key never leaves APP_URL's `/api/` surface.
 */
async function fetchCallApiWithGuardedRedirects(
  initialUrl: URL,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
  assertAllowedRedirectTarget?: (targetUrl: URL) => void,
): Promise<{ response: Response; url: URL }> {
  let url = initialUrl
  let { method, headers, body } = init

  for (let redirects = 0; ; redirects++) {
    const response = await fetchWithApiKeyVerificationRetry(url.href, {
      method,
      headers,
      body,
      signal: init.signal,
      redirect: 'manual',
    })

    if (!CALL_API_REDIRECT_STATUSES.has(response.status)) {
      return { response, url }
    }

    const location = response.headers.get('location')
    const refuse = async () => {
      const { translate } = await resolveTranslations()
      return new CallApiRefusalError(
        translate(
          'workflows.errors.callApi.redirectRefused',
          'CALL_API refused to follow redirect {status} to {location}',
          {
            status: response.status,
            location: location ?? translate('workflows.errors.callApi.noLocationHeader', '(no Location header)'),
          },
        )
      )
    }
    if (!location || redirects >= CALL_API_MAX_REDIRECTS) {
      await response.body?.cancel().catch(() => undefined)
      throw await refuse()
    }

    try {
      url = await resolveCallApiUrl(new URL(location, url).href)
    } catch {
      await response.body?.cancel().catch(() => undefined)
      throw await refuse()
    }
    try {
      assertAllowedRedirectTarget?.(url)
    } catch (error) {
      await response.body?.cancel().catch(() => undefined)
      throw error
    }

    await response.body?.cancel().catch(() => undefined)

    const upperMethod = method.toUpperCase()
    if (
      (response.status === 303 && upperMethod !== 'HEAD') ||
      ((response.status === 301 || response.status === 302) && upperMethod === 'POST')
    ) {
      method = 'GET'
      body = undefined
      headers = Object.fromEntries(
        Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'content-type')
      )
    }
  }
}

/**
 * Classify HTTP error and throw appropriate error
 * - 400-499: Non-retriable (client error - validation/auth)
 * - 500-599: Retriable (server error)
 */
function classifyAndThrowError(status: number, body: any, url: string): never {
  const bodyStr = typeof body === 'string' ? body : JSON.stringify(body)

  if (status >= 400 && status < 500) {
    // Transient timeout / rate-limit statuses remain retriable
    if (status === 408 || status === 429) {
      const error = new Error(
        `CALL_API request failed with status ${status} (retriable): ${bodyStr}`
      ) as Error & { retriable?: boolean }
      error.retriable = true
      throw error
    }
    // Deterministic client errors — non-retriable so executeActivity does not
    // sleep/retry while holding a database transaction lock
    throw new ActivityRefusalError(
      `CALL_API request failed with status ${status} (non-retriable): ${bodyStr}`
    )
  }

  if (status >= 500) {
    // Server errors - retriable
    const error = new Error(
      `CALL_API request failed with status ${status} (retriable): ${bodyStr}`
    ) as Error & { retriable?: boolean }
    error.retriable = true
    throw error
  }

  // Other errors
  throw new Error(`CALL_API request failed with status ${status}: ${bodyStr}`)
}

// ============================================================================
// Helper Functions
// ============================================================================

type InterpolationBaseResolution =
  | { status: 'resolved'; value: unknown }
  | { status: 'unresolved-context'; contextPath: string }
  | { status: 'unknown-workflow-key'; workflowKey: string }
  | { status: 'env-not-allowlisted'; envKey: string }

function resolveInterpolationBaseValue(
  path: string,
  context: Record<string, any>,
  workflowInstance?: WorkflowInstance
): InterpolationBaseResolution {
  if (path.startsWith('workflow.') && workflowInstance) {
    const workflowKey = path.substring('workflow.'.length)
    switch (workflowKey) {
      case 'initiatedBy': {
        const initiator = typeof workflowInstance.metadata?.initiatedBy === 'string'
          ? workflowInstance.metadata.initiatedBy.trim()
          : ''
        return { status: 'resolved', value: isUnattendedWorkflowInitiator(initiator) || initiator.startsWith('api_key:') ? '' : initiator }
      }
      case 'instanceId':
        return { status: 'resolved', value: workflowInstance.id }
      case 'tenantId':
        return { status: 'resolved', value: workflowInstance.tenantId }
      case 'organizationId':
        return { status: 'resolved', value: workflowInstance.organizationId }
      case 'currentStepId':
        return { status: 'resolved', value: workflowInstance.currentStepId }
      case 'workflowId':
        return { status: 'resolved', value: workflowInstance.workflowId }
      case 'version':
        return { status: 'resolved', value: workflowInstance.version }
      default:
        return { status: 'unknown-workflow-key', workflowKey }
    }
  }

  if (path.startsWith('secret.')) {
    // Keep {{secret.<integrationId>.<field>}} deferred until execution time so
    // resolved secrets are never serialized into workflow contexts or queue jobs.
    return { status: 'resolved', value: `{{${path}}}` }
  }

  if (path.startsWith('env.')) {
    const envKey = path.substring('env.'.length)
    if (!getWorkflowEnvInterpolationAllowlist().has(envKey)) {
      return { status: 'env-not-allowlisted', envKey }
    }
    return { status: 'resolved', value: process.env[envKey] ?? '' }
  }

  if (path === 'now') {
    return { status: 'resolved', value: new Date().toISOString() }
  }

  const contextPath = path.startsWith('context.') ? path.substring('context.'.length) : path
  const value = getNestedValue(context, contextPath)
  if (value !== undefined) return { status: 'resolved', value }
  return { status: 'unresolved-context', contextPath }
}

function strictInterpolationError(rawToken: string, reason: string): WorkflowInterpolationError {
  return new WorkflowInterpolationError(
    `Cannot interpolate {{${rawToken}}}: ${reason}`,
    rawToken
  )
}

function interpolateToken(
  rawToken: string,
  context: Record<string, any>,
  workflowInstance: WorkflowInstance | undefined,
  strict: boolean
): { resolved: boolean; value?: unknown } {
  const parsedToken = parseInterpolationToken(rawToken)
  if (!parsedToken.ok) {
    if (strict) throw strictInterpolationError(rawToken, parsedToken.error)
    return { resolved: false }
  }
  const resolution = resolveInterpolationBaseValue(parsedToken.path, context, workflowInstance)
  if (resolution.status === 'unknown-workflow-key') {
    if (strict) throw strictInterpolationError(rawToken, `unknown workflow key "${resolution.workflowKey}"`)
    return { resolved: false }
  }
  if (resolution.status === 'env-not-allowlisted') {
    if (strict) throw strictInterpolationError(rawToken, `env variable "${resolution.envKey}" is not allowlisted`)
  }
  const baseValue =
    resolution.status === 'resolved'
      ? resolution.value
      : resolution.status === 'env-not-allowlisted'
        ? ''
        : undefined
  if (parsedToken.transforms.length === 0) {
    if (resolution.status === 'unresolved-context') {
      if (strict) throw strictInterpolationError(rawToken, `context path "${resolution.contextPath}" is not defined`)
      return { resolved: false }
    }
    return { resolved: true, value: baseValue }
  }
  const transformed = applyTransforms(baseValue, parsedToken.transforms)
  if (!transformed.ok) {
    if (strict) throw strictInterpolationError(rawToken, transformed.error.message)
    return { resolved: false }
  }
  if (transformed.value === undefined) {
    if (strict) throw strictInterpolationError(rawToken, 'the transform pipeline produced no value')
    return { resolved: false }
  }
  return { resolved: true, value: transformed.value }
}

/**
 * Interpolate variables in config from workflow context
 *
 * Supports syntax:
 * - {{context.field}} or {{context.nested.field}} - from workflow context
 * - {{workflow.instanceId}} - workflow instance ID
 * - {{workflow.tenantId}} - tenant ID
 * - {{workflow.organizationId}} - organization ID
 * - {{workflow.currentStepId}} - current step ID
 * - {{env.VAR_NAME}} - server-allowlisted environment variables
 * - {{now}} - current ISO timestamp
 * - {{ path | transform(args) | ... }} - pill transform pipeline
 *   (`lib/interpolation-pipeline.ts`): a fixed table of pure transforms folded
 *   over the resolved base value. Lenient behavior (the default): an
 *   unparseable token, an unresolved path without a rescuing `default`, or a
 *   failed transform passes the original token/config through unchanged. In
 *   strict mode (`options.mode: 'strict'`, opted in per definition) the same
 *   situations throw `WorkflowInterpolationError` naming the offending token;
 *   only a `default(...)` transform can rescue an unresolved context path.
 */
export function interpolateVariables(
  config: any,
  context: Record<string, any>,
  workflowInstance?: WorkflowInstance,
  options?: { mode?: WorkflowInterpolationMode }
): any {
  const strict = options?.mode === 'strict'
  if (typeof config === 'string') {
    // Check if this is a single variable reference (e.g., "{{context.cart.items}}")
    // This preserves the original type (array, object, number, boolean)
    const singleVarMatch = config.match(/^\{\{([^}]+)\}\}$/)

    if (singleVarMatch) {
      const outcome = interpolateToken(singleVarMatch[1], context, workflowInstance, strict)
      return outcome.resolved ? outcome.value : config
    }

    // Multiple interpolations or mixed text - return string
    return config.replace(/\{\{([^}]+)\}\}/g, (match, token) => {
      const outcome = interpolateToken(token, context, workflowInstance, strict)
      return outcome.resolved ? String(outcome.value) : match
    })
  }

  if (Array.isArray(config)) {
    return config.map((item) => interpolateVariables(item, context, workflowInstance, options))
  }

  if (config && typeof config === 'object') {
    const result: Record<string, any> = {}
    for (const [key, value] of Object.entries(config)) {
      result[key] = interpolateVariables(value, context, workflowInstance, options)
    }
    return result
  }

  return config
}

function interpolateActivityConfig(
  config: any,
  context: ActivityContext,
  activityType: ActivityType,
  activityName?: string
): any {
  try {
    return interpolateVariables(config, context.workflowContext, context.workflowInstance, {
      mode: context.interpolationMode,
    })
  } catch (error) {
    if (error instanceof WorkflowInterpolationError) {
      throw new ActivityExecutionError(error.message, activityType, activityName, { token: error.token })
    }
    throw error
  }
}

async function interpolateInvokeAgentConfig(
  activity: ActivityDefinition,
  context: ActivityContext,
): Promise<unknown> {
  const { config, activityType, activityName } = activity
  const authoredConfig: unknown = config
  if (
    !authoredConfig ||
    typeof authoredConfig !== 'object' ||
    Array.isArray(authoredConfig) ||
    !('input' in authoredConfig)
  ) {
    return interpolateActivityConfig(config, context, activityType, activityName)
  }

  const { input, ...otherConfig } = authoredConfig
  let resolvedInput: unknown
  try {
    resolvedInput = interpolateVariables(input, context.workflowContext, context.workflowInstance, { mode: 'strict' })
  } catch (error) {
    if (!(error instanceof WorkflowInterpolationError)) throw error
    const token = parseInterpolationToken(error.token)
    const reference = token.ok ? token.path : 'input'
    const { translate } = await resolveTranslations()
    throw new InvokeAgentInputRefusalError(translate(
      'workflows.errors.invokeAgent.unresolvedInput',
      'INVOKE_AGENT could not resolve the input reference "{reference}". Check the workflow context and input mapping.',
      { reference },
    ))
  }

  return {
    ...interpolateActivityConfig(otherConfig, context, activityType, activityName),
    input: resolvedInput,
  }
}

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Get nested value from object by path (e.g., "user.email").
 * Rejects prototype-chain properties and forbidden segments.
 */
function getNestedValue(obj: any, path: string): any {
  const parts = path.split('.')
  let value = obj

  for (const part of parts) {
    if (FORBIDDEN_PATH_SEGMENTS.has(part)) {
      return undefined
    }
    if (value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, part)) {
      value = value[part]
    } else {
      return undefined
    }
  }

  return value
}

/**
 * Calculate exponential backoff delay
 */
function calculateBackoff(
  initialIntervalMs: number,
  backoffCoefficient: number,
  attempt: number,
  maxIntervalMs: number
): number {
  const backoff = initialIntervalMs * Math.pow(backoffCoefficient, attempt)
  return Math.min(backoff, maxIntervalMs || Infinity)
}

/**
 * Sleep for specified milliseconds
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Execute a promise with timeout
 *
 * AbortController.signal is threaded into every activity handler on both the
 * synchronous (`executeActivity`) and asynchronous worker (`activity-worker-handler`)
 * paths. CALL_API / CALL_WEBHOOK forward it to `fetch`. SEND_EMAIL forwards it to
 * `emailService.send` (honouring is optional per implementation). EMIT_EVENT and
 * UPDATE_ENTITY check it before dispatch and race their awaits against it via
 * `raceAbortable` — neither the event bus nor the command bus declare a `signal`
 * parameter, so a write/emit that has already begun cannot be rolled back.
 * EXECUTE_FUNCTION forwards it as its third argument (#5148 / #4918).
 */
async function executeWithTimeout<T>(
  executor: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number
): Promise<T> {
  let timeoutId: NodeJS.Timeout
  const abortController = new AbortController()

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      abortController.abort()
      reject(new Error(`Activity execution timeout after ${timeoutMs}ms`))
    }, timeoutMs)
  })

  try {
    return await Promise.race([executor(abortController.signal), timeoutPromise])
  } finally {
    clearTimeout(timeoutId!)
  }
}

function createActivityAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason
  try {
    return new DOMException('The operation was aborted', 'AbortError')
  } catch {
    const error = new Error('The operation was aborted')
    error.name = 'AbortError'
    return error
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createActivityAbortError(signal)
  }
}

/**
 * Reject when `signal` aborts while `promise` is still pending. Does not cancel
 * an underlying effect that cannot honour AbortSignal — callers must pass the
 * signal into that effect when it can.
 */
function raceAbortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    return Promise.reject(createActivityAbortError(signal))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(createActivityAbortError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

bindActivityExecutor({
  executeSendEmail,
  executeEmitEvent,
  executeUpdateEntity,
  executeCallWebhook,
  executeFunction,
  executeCallApi,
  executeSetVariable,
  executeInvokeAgent,
})
