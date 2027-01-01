import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { UniqueConstraintViolationException } from '@mikro-orm/core'
import { z } from 'zod'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ProcessDefinition, ProcessInstance } from '../data/entities'
import { tryPublishProcessStart } from '../lib/processes/startPublication'
import { jsonSchemaToZod, type JsonSchemaNode } from '../lib/sdk/outcomeSchema'
import { processRunTriggeredBySchema } from '../data/validators'
import { allowsManualEntry } from '../lib/tasks/triggers'
import { activeProcessSchedules } from '../lib/tasks/schedule'
import { isWorkflowExecutorAvailable, WORKFLOWS_UNAVAILABLE_CODE } from '../lib/processes/workflowsAvailability'
import { FILE_INPUT_ENVELOPE_KEY } from '../lib/runtime/fileInput'

const logger = createLogger('agent_orchestrator').child({ command: 'processes' })

const startProcessExecutionSchema = z.object({
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
  processDefinitionId: z.string().uuid(),
  input: z.record(z.string(), z.unknown()).optional(),
  idempotencyKey: z.string().min(1).max(200).nullable().optional(),
  scheduleRevision: z.string().min(1).max(64).optional(),
  sourceEntityType: z.string().min(1).max(100).nullable().optional(),
  sourceEntityId: z.string().uuid().nullable().optional(),
  /** WHICH declared trigger fired: `{ kind, ref? }` (see `processRunTriggeredBySchema`). */
  triggeredBy: processRunTriggeredBySchema,
})
export type StartProcessExecutionInput = z.infer<typeof startProcessExecutionSchema>

export type StartProcessExecutionResult = { executionId: string; deduplicated: boolean }

/**
 * Validates start input against the definition's optional `inputSchema` (the
 * OUTCOME JSON-Schema subset, compiled to Zod). An uncompilable schema is a
 * definition-config error, not a caller error — logged and skipped so a bad
 * schema can never brick an otherwise valid definition.
 */
function validateAgainstInputSchema(definition: ProcessDefinition, input: Record<string, unknown>): void {
  if (!definition.inputSchema || typeof definition.inputSchema !== 'object') return
  let compiled
  try {
    compiled = jsonSchemaToZod(definition.inputSchema as JsonSchemaNode)
  } catch (error) {
    logger.warn('process definition inputSchema failed to compile — skipping validation', {
      processDefinitionId: definition.id,
      error: error instanceof Error ? error.message : String(error),
    })
    return
  }
  const businessInput = FILE_INPUT_ENVELOPE_KEY in input
    ? Object.fromEntries(Object.entries(input).filter(([key]) => key !== FILE_INPUT_ENVELOPE_KEY))
    : input
  const parsed = compiled.safeParse(businessInput)
  if (!parsed.success) {
    throw new CrudHttpError(400, {
      error: 'Validation failed',
      fieldErrors: parsed.error.flatten().fieldErrors,
    })
  }
}

/** Merge start input over the definition's defaults (input wins per key). */
export function resolveProcessInput(
  definition: ProcessDefinition,
  input: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const defaults =
    definition.inputDefaults && typeof definition.inputDefaults === 'object' && !Array.isArray(definition.inputDefaults)
      ? (definition.inputDefaults as Record<string, unknown>)
      : {}
  return { ...defaults, ...(input ?? {}) }
}

/**
 * The single side effect every trigger source converges on — manual, schedule,
 * event and the external executions API alike. It does NOT start a workflow
 * itself: it claims the idempotency key, records the business-facing execution
 * row, and enqueues. The worker then starts the one and only durable execution,
 * the `WorkflowInstance`.
 *
 * Claiming the key here rather than in the worker is what makes idempotency real:
 * the partial unique index on `(organization_id, process_definition_id,
 * idempotency_key)` rejects the losing insert BEFORE any workflow exists, so one
 * key can never produce two instances no matter how many callers race.
 *
 * NOT undoable — starting an execution is an action; mistakes are corrected
 * through the workflow instance's own cancellation and the proposal disposition
 * paths.
 */
export const startProcessExecutionCommand: CommandHandler<StartProcessExecutionInput, StartProcessExecutionResult> = {
  id: 'agent_orchestrator.processes.startExecution',
  async execute(rawInput, ctx) {
    const input = startProcessExecutionSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }

    const definition = await findOneWithDecryption(
      em,
      ProcessDefinition,
      { id: input.processDefinitionId, ...scope, deletedAt: null },
      undefined,
      scope,
    )
    if (!definition) throw new CrudHttpError(404, { error: 'Process definition not found' })
    if (!definition.enabled) throw new CrudHttpError(409, { error: 'Process definition is disabled' })
    if (input.triggeredBy.kind === 'schedule' && input.scheduleRevision !== undefined &&
      !activeProcessSchedules(definition).some(schedule =>
        schedule.scheduleId === input.triggeredBy.ref && schedule.scheduleRevision === input.scheduleRevision,
      )) {
      throw new CrudHttpError(409, { code: 'stale_process_schedule' })
    }
    // Manual entry is a DECLARED capability, not an ambient one. Checked here
    // rather than only in the route so every hand-start path converges on one gate.
    if (input.triggeredBy.kind === 'manual' && !allowsManualEntry(definition.triggers)) {
      throw new CrudHttpError(403, {
        error: 'This process declares no manual trigger — add one to start it by hand.',
      })
    }

    const resolvedInput = resolveProcessInput(definition, input.input)
    validateAgainstInputSchema(definition, resolvedInput)

    if (input.idempotencyKey) {
      const existing = await em.findOne(ProcessInstance, {
        ...scope,
        processDefinitionId: definition.id,
        idempotencyKey: input.idempotencyKey,
        deletedAt: null,
      }, { fields: ['id'] })
      if (existing) {
        await tryPublishProcessStart(ctx.container, { id: existing.id, ...scope })
        return { executionId: existing.id, deduplicated: true }
      }
    }

    if (!isWorkflowExecutorAvailable(ctx.container)) {
      const { t } = await resolveTranslations()
      throw new CrudHttpError(503, {
        error: t('agent_orchestrator.errors.workflowsModuleDisabled', 'Workflows module is not enabled'),
        code: WORKFLOWS_UNAVAILABLE_CODE,
      })
    }

    const now = new Date()
    const execution = em.create(ProcessInstance, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      processDefinitionId: definition.id,
      workflowId: definition.workflowId,
      status: 'running',
      input: resolvedInput,
      sourceEntityType: input.sourceEntityType ?? null,
      sourceEntityId: input.sourceEntityId ?? null,
      triggeredBy: input.triggeredBy,
      triggeredByKind: input.triggeredBy.kind,
      triggeredByRef: input.triggeredBy.ref ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      startPublishAfter: now,
      openedAt: now,
      lastActivityAt: now,
    })
    em.persist(execution)
    try {
      await em.flush()
    } catch (error) {
      // Two racing calls with the same idempotency key: the partial unique index
      // rejects the losing insert — return the winner's row instead of erroring.
      if (input.idempotencyKey && error instanceof UniqueConstraintViolationException) {
        const winner = await (ctx.container.resolve('em') as EntityManager).fork().findOne(ProcessInstance, {
          ...scope,
          processDefinitionId: definition.id,
          idempotencyKey: input.idempotencyKey,
          deletedAt: null,
        }, { fields: ['id'] })
        if (winner) {
          await tryPublishProcessStart(ctx.container, { id: winner.id, ...scope })
          return { executionId: winner.id, deduplicated: true }
        }
      }
      throw error
    }

    await tryPublishProcessStart(ctx.container, { id: execution.id, ...scope })

    return { executionId: execution.id, deduplicated: false }
  },
}

registerCommand(startProcessExecutionCommand)
