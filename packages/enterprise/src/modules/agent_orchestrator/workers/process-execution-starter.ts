import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ProcessDefinition, ProcessInstance } from '../data/entities'
import { emitAgentOrchestratorEvent } from '../events'
import { AGENT_ORCHESTRATOR_PROCESS_EXECUTION_QUEUE } from '../lib/queue'
import { activeProcessSchedules } from '../lib/tasks/schedule'
import { isWorkflowExecutorAvailable } from '../lib/processes/workflowsAvailability'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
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
  scheduleRevision?: string
  tenantId?: string
  organizationId?: string
  _idempotencyKey?: string
}

/**
 * The human the execution acts on behalf of — only a MANUAL entry has one. A
 * schedule or event entry has no delegator, so the workflow is stamped with a
 * non-user `process:<executionId>` marker instead of falling back to the
 * definition author's roles.
 */
function parseTriggeredByUser(triggeredBy: ProcessInstance['triggeredBy']): string | null {
  if (!triggeredBy || triggeredBy.kind !== 'manual') return null
  const ref = triggeredBy.ref?.trim()
  return ref || null
}

function resolveProcessInitiatedBy(
  triggeredBy: ProcessInstance['triggeredBy'],
  executionId: string,
): string {
  return parseTriggeredByUser(triggeredBy) ?? `process:${executionId}`
}

function tryResolveWorkflowExecutor(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
): WorkflowExecutorLike | null {
  if (!isWorkflowExecutorAvailable(container)) return null
  return (container.resolve('workflowExecutor') as WorkflowExecutorLike | null) ?? null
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
    {
      persistent: true,
      tenantId: execution.tenantId,
      organizationId: execution.organizationId,
    },
  )
}

/** Scheduler tick → create the real execution through the same command every trigger source uses. */
async function handleScheduledTick(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  em: EntityManager,
  job: QueuedJob<ProcessExecutionJobPayload>,
): Promise<void> {
  const { payload } = job
  const definition = await em.findOne(ProcessDefinition, {
    id: payload.scheduledProcessDefinitionId,
    ...(payload.tenantId ? { tenantId: payload.tenantId } : {}),
    ...(payload.organizationId ? { organizationId: payload.organizationId } : {}),
    deletedAt: null,
  })
  if (!definition) return
  const schedule = activeProcessSchedules(definition).find((trigger) => trigger.scheduleId === payload.scheduleId)
  if (!schedule) return
  if (payload.scheduleRevision === undefined) {
    if (Date.parse(job.createdAt) < definition.updatedAt.getTime()) return
  } else if (schedule.scheduleRevision !== payload.scheduleRevision) return
  const commandBus = container.resolve('commandBus') as CommandBus
  const commandCtx: CommandRuntimeContext = {
    container: container as unknown as CommandRuntimeContext['container'],
    auth: null,
    tenantId: definition.tenantId,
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
        triggeredBy: { kind: 'schedule' as const, ref: schedule.scheduleId },
        scheduleRevision: schedule.scheduleRevision,
        idempotencyKey: payload._idempotencyKey,
      },
      ctx: commandCtx,
    })
  } catch (error) {
    if (isCrudHttpError(error) && error.body.code === 'stale_process_schedule') return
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
    container?: Awaited<ReturnType<typeof createRequestContainer>>,
  ) => Promise<{ id: string; currentStepId?: string; version?: number }>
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
    await handleScheduledTick(container, em, job)
    return
  }
  if (!payload.executionId) return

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

    const initiatedBy = resolveProcessInitiatedBy(execution.triggeredBy, execution.id)
    if (execution.workflowInstanceId) {
      if (!execution.startEventPublishedAt) return null
      return { instanceId: execution.workflowInstanceId, initiatedBy }
    }

    const definition = execution.processDefinitionId
      ? await findOneWithDecryption(trx, ProcessDefinition, { id: execution.processDefinitionId, ...scope }, undefined, scope)
      : null
    if (!definition) return markFailedBeforeStart(execution, 'Process definition missing')
    if (!execution.workflowId) {
      const { t } = await resolveTranslations()
      return markFailedBeforeStart(execution, t('agent_orchestrator.errors.workflowStartNotFound'))
    }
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
        workflowId: execution.workflowId,
        initialContext: (execution.input ?? {}) as Record<string, unknown>,
        correlationKey: `process_execution:${execution.id}`,
        metadata: { initiatedBy },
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
    userId: start.initiatedBy,
  })
}
