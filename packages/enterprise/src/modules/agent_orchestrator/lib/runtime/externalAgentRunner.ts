import type { AwilixContainer } from 'awilix'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { AgentResult } from '../../data/validators'
import type { AgentRegistryEntry } from '../sdk/defineAgent'
import { resolveAgentDefinitionHash } from '../trace/definitionHash'
import { withAuditedCommand } from '../identity/agentWriteScope'
import { parseFileInputStrict } from './fileInput'
import {
  buildCommandContext,
  createRun,
  failRun,
  withRunAuditCorrelation,
  type AgentRunCtx,
} from './persistence'
import { AgentAttachmentError, ExternalRunnerUnavailableError } from './errors'
import {
  getAgentRuntimeRunner,
  type AgentRunnerStartResult,
  type AgentRuntimeRunner,
  type ExternalRunRef,
} from './runnerRegistry'
import { buildExternalRunState, toPendingResult } from './externalRunState'
import {
  createAgentExternalRunService,
  EXTERNAL_RUN_SUPERSEDED_CODE,
  EXTERNAL_RUNTIME_LABEL,
  EXTERNAL_START_DEADLINE_MS,
  settleExternalRunOutput,
} from './agentExternalRunService'

const logger = createLogger('agent_orchestrator').child({ component: 'external-agent-runner' })

export const EXTERNAL_RUNNER_INVALID_RESULT_CODE = 'external_runner_invalid_result'
export const EXTERNAL_RUNNER_START_FAILED_CODE = 'external_runner_start_failed'
export const EXTERNAL_RUN_NOT_PARKED_CODE = 'external_run_not_parked'

export type ExternalAgentRunDispatcherDeps = {
  container: AwilixContainer
  commandBus: CommandBus
}

function isValidPending(result: AgentRunnerStartResult): result is Extract<AgentRunnerStartResult, { kind: 'pending' }> {
  return (
    result.kind === 'pending' &&
    typeof result.externalRunId === 'string' &&
    result.externalRunId.length > 0 &&
    result.externalRunId.length <= 200 &&
    result.expiresAt instanceof Date &&
    Number.isFinite(result.expiresAt.getTime())
  )
}

/**
 * Runs an agent declared with `runtime: 'external'` on its registered runner.
 * AO persists the run first (`runtime = 'external'`, the runner key and a
 * provisional deadline stamped so the sweeper sees a run that never parks),
 * hands the runner its id,
 * and then either settles the runner's synchronous result (schema, guardrails,
 * proposal, evals — like the native tail) or parks the run in
 * `waiting_external` and returns the `pending` result. Parking is conditional
 * on the run still being `running` and unclaimed: when a cancellation (e.g. a
 * cancelled workflow) or the start-recovery sweeper got there while the runner
 * was starting, the park does not apply and the dispatcher asks the runner to
 * cancel the call it just opened.
 */
export class ExternalAgentRunDispatcher {
  private readonly container: AwilixContainer
  private readonly commandBus: CommandBus

  constructor(deps: ExternalAgentRunDispatcherDeps) {
    this.container = deps.container
    this.commandBus = deps.commandBus
  }

  private async cancelStartedCall(runner: AgentRuntimeRunner, ref: ExternalRunRef): Promise<void> {
    if (!runner.cancel) return
    try {
      await runner.cancel(ref, EXTERNAL_RUN_NOT_PARKED_CODE)
    } catch (error) {
      logger.warn('external runner cancel of an unparked run failed', {
        runId: ref.runId,
        runner: runner.key,
        error: error instanceof Error ? error.message : String(error),
      })
      getTelemetryRuntime()?.reportError(error, {
        module: 'agent_orchestrator',
        code: 'agent_orchestrator.external_run_cancel_failed',
        attributes: { runId: ref.runId, runner: runner.key },
      })
    }
  }

  async run(entry: AgentRegistryEntry, rawInput: unknown, ctx: AgentRunCtx): Promise<AgentResult> {
    const runnerKey = entry.externalRunner ?? null
    const runner = runnerKey ? getAgentRuntimeRunner(runnerKey) : undefined
    if (!runner) throw new ExternalRunnerUnavailableError(entry.id, runnerKey)

    const { input, files } = parseFileInputStrict(rawInput)
    if (files && files.attachments.length > 0) {
      throw new AgentAttachmentError(
        'agent_attachment_not_accepted',
        `External runtime agent "${entry.id}" does not accept input attachments`,
      )
    }
    const baseCommandCtx = buildCommandContext(this.container, ctx)
    const runId = await createRun(this.commandBus, baseCommandCtx, {
      source: ctx.source,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      agentId: entry.id,
      input,
      parentRunId: ctx.parentRunId ?? null,
      runtime: EXTERNAL_RUNTIME_LABEL,
      model: entry.defaultModel ?? null,
      workflowInstanceId: ctx.workflowInstanceId ?? null,
      stepId: ctx.stepId ?? null,
      invocationId: ctx.invocationId ?? null,
      agentType: entry.agentType ?? null,
      definitionHash: resolveAgentDefinitionHash(entry),
      externalRunner: runner.key,
      externalExpiresAt: new Date(Date.now() + EXTERNAL_START_DEADLINE_MS),
    })
    const commandCtx = withRunAuditCorrelation(baseCommandCtx, ctx, runId, { agentId: entry.id })
    if (ctx.onRunPersisted) {
      try {
        ctx.onRunPersisted(runId)
      } catch (error) {
        logger.warn('onRunPersisted hook failed', { agentId: entry.id, error: error instanceof Error ? error.message : String(error) })
      }
    }

    let started: AgentRunnerStartResult
    try {
      started = await runner.start(entry, input, { ...ctx, runId })
    } catch (error) {
      logger.warn('external runner failed to start', {
        agentId: entry.id,
        runner: runner.key,
        runId,
        error: error instanceof Error ? error.message : String(error),
      })
      getTelemetryRuntime()?.reportError(error, {
        module: 'agent_orchestrator',
        code: 'agent_orchestrator.external_runner_start_failed',
        attributes: { runId, runner: runner.key },
      })
      await failRun(this.commandBus, commandCtx, { runId, errorMessage: EXTERNAL_RUNNER_START_FAILED_CODE })
      throw error
    }

    if (started.kind === 'completed') {
      const outcome = await settleExternalRunOutput(
        { container: this.container, commandBus: this.commandBus },
        {
          id: runId,
          tenantId: ctx.tenantId,
          organizationId: ctx.organizationId,
          agentId: entry.id,
          workflowInstanceId: ctx.workflowInstanceId ?? null,
          stepId: ctx.stepId ?? null,
          source: ctx.source ?? 'runtime',
        },
        entry,
        buildExternalRunState({ userId: ctx.userId, runAs: ctx.runAs ?? null }),
        started.result,
      )
      if (outcome.status === 'superseded') {
        throw Object.assign(
          new Error(`[internal] ${EXTERNAL_RUN_SUPERSEDED_CODE}: external run ${runId} was settled by another process`),
          { code: EXTERNAL_RUN_SUPERSEDED_CODE },
        )
      }
      if (outcome.status === 'error') throw outcome.error
      return outcome.result
    }

    if (!isValidPending(started)) {
      await failRun(this.commandBus, commandCtx, { runId, errorMessage: EXTERNAL_RUNNER_INVALID_RESULT_CODE })
      throw new Error(`[internal] ${EXTERNAL_RUNNER_INVALID_RESULT_CODE}: runner "${runner.key}" returned an invalid pending result`)
    }

    const state = buildExternalRunState({
      userId: ctx.userId,
      runAs: ctx.runAs ?? null,
      disposition: ctx.deferredDisposition ?? null,
    })
    const startedRef: ExternalRunRef = {
      runId,
      agentId: entry.id,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      externalRunner: runner.key,
      externalRunId: started.externalRunId,
    }
    let parked: { runId: string; waiting: boolean }
    try {
      const { result } = await withAuditedCommand(() =>
        this.commandBus.execute<Record<string, unknown>, { runId: string; waiting: boolean }>(
          'agent_orchestrator.runs.wait_external',
          {
            input: {
              runId,
              tenantId: ctx.tenantId,
              organizationId: ctx.organizationId,
              externalRunId: started.externalRunId,
              externalRunner: runner.key,
              expiresAt: started.expiresAt,
              state,
            },
            ctx: commandCtx,
          },
        ),
      )
      parked = result
    } catch (error) {
      await this.cancelStartedCall(runner, startedRef)
      throw error
    }
    if (!parked.waiting) {
      await this.cancelStartedCall(runner, startedRef)
      throw Object.assign(
        new Error(`[internal] ${EXTERNAL_RUN_NOT_PARKED_CODE}: external run ${runId} was cancelled or recovered before it could wait`),
        { code: EXTERNAL_RUN_NOT_PARKED_CODE },
      )
    }
    if (started.progress) {
      try {
        await createAgentExternalRunService(this.container).progress(runId, started.progress)
      } catch (error) {
        logger.warn('external run progress emit failed', { runId, error: error instanceof Error ? error.message : String(error) })
      }
    }
    return toPendingResult({ runId, externalRunId: started.externalRunId, expiresAt: started.expiresAt })
  }
}
