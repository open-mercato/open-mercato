import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ProcessDefinition, ProcessInstance } from '../data/entities'
import { emitAgentOrchestratorEvent } from '../events'
import { AGENT_ORCHESTRATOR_PROCESS_EXECUTION_QUEUE } from '../lib/queue'
import { parseProcessTriggers, scheduleTriggers } from '../lib/tasks/triggers'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('agent_orchestrator').child({ worker: 'process-execution-starter' })
const rejectedStarts = new Set([
  'DEFINITION_NOT_FOUND',
  'DEFINITION_DISABLED',
  'ENGINE_VERSION_TOO_OLD',
  'INVALID_DEFINITION',
  'START_PRE_CONDITIONS_FAILED',
])

/**
 * Starts the ONE durable execution a business process has: its `WorkflowInstance`.
 *
 * There is deliberately no second branch here. The predecessor worker dispatched
 * on a `targetType` — running an agent straight from the queue for "simple"
 * processes — which meant those processes silently gave up retry, waits, signals,
 * cancellation and recovery, and left the run correlated to nothing but a
 * timestamp. A single-agent process now materializes a real
 * `START → INVOKE_AGENT → END` workflow, so this worker starts a workflow and
 * nothing else.
 *
 * The execution's own status is never written here either: `ProcessInstance` is a
 * projection, and the workflow instance is the lifecycle owner. This worker only
 * stamps which instance the execution became, and marks the row failed when no
 * instance could be started at all.
 *
 * Also accepts the scheduler's `{ scheduledProcessDefinitionId, scheduleId }`
 * payload (the cron target enqueues straight onto this queue): that shape is
 * converted into a real execution via the start command, which then enqueues the
 * normal `{ executionId }` job.
 *
 * A retried job reuses the committed workflow link and asks the engine to
 * advance only its initial execution. Tenant/org scope comes from the row.
 */
export const metadata: WorkerMeta = {
  queue: AGENT_ORCHESTRATOR_PROCESS_EXECUTION_QUEUE,
  id: 'agent_orchestrator:process-execution-starter',
  concurrency: 2,
}

type ProcessExecutionJobPayload = {
  executionId?: string
  scheduledProcessDefinitionId?: string
  scheduleId?: string
}

/**
 * The human the execution acts on behalf of — only a MANUAL entry has one. A
 * schedule or event entry has no delegator, so the workflow runs purely under its
 * own execution principal with no on-behalf-of attribution.
 */
function parseTriggeredByUser(triggeredBy: ProcessInstance['triggeredBy']): string | null {
  if (!triggeredBy || triggeredBy.kind !== 'manual') return null
  return triggeredBy.ref ?? null
}

/**
 * Terminal failure BEFORE any workflow instance exists — the only status this
 * worker may write. Once an instance exists the instance owns the lifecycle and
 * the workflow-lifecycle subscribers own the projection.
 */
function markFailedBeforeStart(execution: ProcessInstance, failureReason: string): { failed: ProcessInstance } {
  execution.status = 'failed'
  execution.failureReason = failureReason
  execution.completedAt = new Date()
  execution.lastActivityAt = new Date()
  return { failed: execution }
}

async function emitFailedBeforeStart(execution: ProcessInstance): Promise<void> {
  await emitAgentOrchestratorEvent(
    'agent_orchestrator.process.execution.failed',
    {
      id: execution.id,
      processDefinitionId: execution.processDefinitionId,
      workflowId: execution.workflowId,
      status: execution.status,
      tenantId: execution.tenantId,
      organizationId: execution.organizationId,
    },
    { persistent: true },
  )
}

/** Scheduler tick → create the real execution through the same command every trigger source uses. */
async function handleScheduledTick(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  em: EntityManager,
  payload: ProcessExecutionJobPayload,
): Promise<void> {
  const definition = await em.findOne(ProcessDefinition, {
    id: payload.scheduledProcessDefinitionId,
    deletedAt: null,
  })
  if (!definition || !definition.enabled) return
  // The scheduler only holds registrations for enabled schedule triggers, but a
  // tick can outrace an edit that disabled the last one — re-read the declared
  // list rather than trusting the registration that produced this job.
  const schedules = scheduleTriggers(parseProcessTriggers(definition.triggers))
  if (!schedules.some((trigger) => trigger.enabled)) return
  const commandBus = container.resolve('commandBus') as CommandBus
  const commandCtx: CommandRuntimeContext = {
    container: container as unknown as CommandRuntimeContext['container'],
    auth: null,
    organizationScope: null,
    selectedOrganizationId: definition.organizationId,
    organizationIds: [definition.organizationId],
  }
  try {
    await commandBus.execute('agent_orchestrator.processes.startExecution', {
      input: {
        tenantId: definition.tenantId,
        organizationId: definition.organizationId,
        processDefinitionId: definition.id,
        triggeredBy: { kind: 'schedule' as const, ref: payload.scheduleId ?? undefined },
      },
      ctx: commandCtx,
    })
  } catch (error) {
    logger.warn('scheduled process tick failed to start', {
      processDefinitionId: definition.id,
      error: error instanceof Error ? error.message : String(error),
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'agent_orchestrator',
      code: 'agent_orchestrator.scheduled_process_start_failed',
    })
  }
}

type WorkflowExecutorLike = {
  startWorkflow: (
    em: EntityManager,
    options: {
      workflowId: string
      initialContext?: Record<string, unknown>
      correlationKey?: string
      metadata?: { initiatedBy?: string }
      deferLifecycleEventsUntilCommit?: boolean
      tenantId?: string
      organizationId?: string
    },
<<<<<<< HEAD
  ) => Promise<{ id: string; workflowId?: string; version?: number }>
=======
    container?: Awaited<ReturnType<typeof createRequestContainer>>,
  ) => Promise<{ id: string; currentStepId?: string; version?: number }>
>>>>>>> b4ff243ae9 (fix(agent_orchestrator): recover interrupted process starts (#11311))
  executeWorkflow: (
    em: EntityManager,
    container: unknown,
    instanceId: string,
    context?: { userId?: string; initialExecutionOnly?: boolean },
  ) => Promise<unknown>
}

export default async function handle(job: QueuedJob<ProcessExecutionJobPayload>, _ctx: JobContext): Promise<void> {
  const payload = job.payload ?? {}
  const container = await createRequestContainer()
  const em = (container.resolve('em') as EntityManager).fork()

  if (!payload.executionId && payload.scheduledProcessDefinitionId) {
    await handleScheduledTick(container, em, payload)
    return
  }
  if (!payload.executionId) return

<<<<<<< HEAD
  const execution = await em.findOne(ProcessInstance, { id: payload.executionId })
  if (!execution) return
  // A row whose instance already started must not start a second one on queue
  // retry — the workflow-lifecycle subscribers own its resolution from there.
  if (execution.workflowInstanceId) return
  if (execution.status === 'failed' || execution.status === 'cancelled') return

  const scope = { tenantId: execution.tenantId, organizationId: execution.organizationId }
  const decrypted = await findOneWithDecryption(em, ProcessInstance, { id: execution.id, ...scope }, undefined, scope)
  if (!decrypted) return

  const definition = decrypted.processDefinitionId
    ? await em.findOne(ProcessDefinition, { id: decrypted.processDefinitionId, ...scope })
    : null
  if (!definition) {
    await failBeforeStart(em, decrypted, 'Process definition missing')
    return
  }

  const workflowExecutor = container.resolve('workflowExecutor') as WorkflowExecutorLike

  // The workflow definition owns the EXECUTION identity: core provisions a
  // least-privilege principal from its `grantedFeatures` and every run acts as
  // that principal regardless of who started it. `initiatedBy` here is the
  // INVOKER — provenance for the audit trail, never an ACL identity, and null for
  // a schedule or event entry which has no human behind it.
  const initiatedBy = parseTriggeredByUser(decrypted.triggeredBy)

  let instanceId: string
  let instanceVersion: number | undefined
  try {
    const instance = await workflowExecutor.startWorkflow(em, {
      workflowId: definition.workflowId,
      initialContext: (decrypted.input ?? {}) as Record<string, unknown>,
      // Ties the instance back to the execution that claimed the idempotency key,
      // so the pair can be reconciled without a temporal lookup in either direction.
      correlationKey: `process_execution:${decrypted.id}`,
      ...(initiatedBy ? { metadata: { initiatedBy } } : {}),
      tenantId: decrypted.tenantId,
      organizationId: decrypted.organizationId,
    })
    instanceId = instance.id
    instanceVersion = instance.version
  } catch (error) {
    await failBeforeStart(em, decrypted, error instanceof Error ? error.message : 'Workflow start failed')
    return
  }

  decrypted.workflowInstanceId = instanceId
  if (instanceVersion != null) decrypted.workflowVersion = String(instanceVersion)
  decrypted.lastActivityAt = new Date()
  await em.flush()

  try {
    await workflowExecutor.executeWorkflow(em, container, instanceId, initiatedBy ? { userId: initiatedBy } : undefined)
  } catch (error) {
    // The executor persists instance failure itself and emits
    // workflows.instance.failed — the subscriber owns the projection flip.
    logger.warn('workflow execution error (instance state is authoritative)', {
      executionId: decrypted.id,
      instanceId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
=======
  const target = await em.findOne(ProcessInstance, { id: payload.executionId, deletedAt: null }, {
    fields: ['id', 'tenantId', 'organizationId'],
  })
  if (!target) return
  const scope = { tenantId: target.tenantId, organizationId: target.organizationId }
  const workflowExecutor = tryResolveWorkflowExecutor(container)
  const start = await em.transactional(async (trx) => {
    const execution = await findOneWithDecryption(trx, ProcessInstance, {
      id: target.id, ...scope, deletedAt: null, status: 'running',
    }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope)
    if (!execution) return null

    const initiatedBy = parseTriggeredByUser(execution.triggeredBy)
    if (execution.workflowInstanceId) {
      if (!execution.startEventPublishedAt) return null
      return { instanceId: execution.workflowInstanceId, initiatedBy }
    }

    const definition = execution.processDefinitionId
      ? await findOneWithDecryption(trx, ProcessDefinition, { id: execution.processDefinitionId, ...scope }, undefined, scope)
      : null
    if (!definition) return markFailedBeforeStart(execution, 'Process definition missing')
    if (!workflowExecutor) {
      const { t } = await resolveTranslations()
      return markFailedBeforeStart(
        execution,
        t('agent_orchestrator.errors.workflowsModuleDisabled', 'Workflows module is not enabled'),
      )
    }

    let instance: Awaited<ReturnType<WorkflowExecutorLike['startWorkflow']>>
    try {
      instance = await workflowExecutor.startWorkflow(trx, {
        workflowId: definition.workflowId,
        initialContext: (execution.input ?? {}) as Record<string, unknown>,
        correlationKey: `process_execution:${execution.id}`,
        ...(initiatedBy ? { metadata: { initiatedBy } } : {}),
        deferLifecycleEventsUntilCommit: true,
        ...scope,
      }, container)
    } catch (error) {
      if (
        error instanceof Error && error.name === 'WorkflowExecutionError'
        && 'code' in error && typeof error.code === 'string' && rejectedStarts.has(error.code)
      ) return markFailedBeforeStart(execution, error.message)
      throw error
    }

    execution.workflowInstanceId = instance.id
    if (instance.version != null) execution.workflowVersion = String(instance.version)
    if (instance.currentStepId) execution.currentStage = instance.currentStepId
    execution.lastActivityAt = new Date()
    return { instanceId: instance.id, initiatedBy }
  })

  if (!start) return
  if ('failed' in start) {
    await emitFailedBeforeStart(start.failed)
    return
  }
  if (!workflowExecutor) throw new Error('[internal] Cannot advance linked process without the workflow executor')
  await workflowExecutor.executeWorkflow(em.fork(), container, start.instanceId, {
    initialExecutionOnly: true,
    ...(start.initiatedBy ? { userId: start.initiatedBy } : {}),
  })
>>>>>>> b4ff243ae9 (fix(agent_orchestrator): recover interrupted process starts (#11311))
}
