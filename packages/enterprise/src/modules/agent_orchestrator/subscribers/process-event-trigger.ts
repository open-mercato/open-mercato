import type { ScopedResolveContainer } from '@open-mercato/shared/lib/di/scopedContainer'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { EntityManager } from '@mikro-orm/postgresql'
import { withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { ProcessDefinition, ProcessInstance } from '../data/entities'
import { parseProcessTriggers, eventTriggers } from '../lib/tasks/triggers'
import {
  candidateEventPatterns,
  evaluateFilterConditions,
  mapEventToInput,
  matchesEventPattern,
} from '../lib/tasks/eventTriggerMatch'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { readStaffSignInAttemptId } from '@open-mercato/shared/lib/events/staff-sign-in'

const logger = createLogger('agent_orchestrator').child({ subscriber: 'process-event-trigger' })

/**
 * Wildcard subscriber evaluating the `{ kind: 'event' }` entries of
 * `process_definitions.triggers`.
 *
 * A trigger starts a PROCESS, never an agent: a match runs the same
 * `processes.startExecution` command every other trigger source uses, with
 * `triggeredBy: { kind: 'event', ref: <eventPattern> }`, and that command ends in
 * exactly one `WorkflowInstance`.
 */
export const metadata = {
  event: '*',
  persistent: true,
  id: 'agent_orchestrator:process-event-trigger',
}

/**
 * Internal/system events that must never trigger processes. `agent_orchestrator.`
 * is excluded to prevent recursion storms: an execution emits process.execution.*
 * events which would otherwise re-match a broad trigger and loop.
 */
const EXCLUDED_EVENT_PREFIXES = [
  'query_index.',
  'search.',
  'workflows.',
  'cache.',
  'queue.',
  'agent_orchestrator.',
]

type DefinitionIdRow = { id: string }

/**
 * The definitions whose declared triggers CAN match this event, narrowed by
 * jsonb containment so the `process_definitions_triggers_gin` index does
 * the work. `candidateEventPatterns` enumerates the exact id plus every
 * trailing-wildcard pattern that could match it, so wildcards are index-served
 * too and no scan over enabled definitions is needed.
 */
async function findCandidateDefinitionIds(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  eventName: string,
): Promise<string[]> {
  const patterns = candidateEventPatterns(eventName)
  const containment = patterns.map(() => '"triggers" @> ?::jsonb').join(' or ')
  const params = patterns.map((pattern) => JSON.stringify([{ kind: 'event', eventPattern: pattern }]))
  const rows = (await em.getConnection().execute(
    `select "id" from "process_definitions"
     where "tenant_id" = ? and "organization_id" = ? and "enabled" = true and "deleted_at" is null
       and (${containment})`,
    [scope.tenantId, scope.organizationId, ...params],
  )) as DefinitionIdRow[]
  return rows.map((row) => row.id).filter((id): id is string => typeof id === 'string')
}

const TRIGGER_LOCK_NAMESPACE = 'agent_orchestrator_process_trigger'
const TRIGGER_LOCK_MAX_HOLDERS = 4

type TriggerAdmission = {
  tenantId: string
  organizationId: string
  processDefinitionId: string
  eventPattern: string
  debounceMs: number | null
  maxConcurrentInstances: number | null
}

/**
 * Debounce and concurrency-cap check for one matched trigger. Runs inside the
 * per-definition advisory lock, and the start it admits commits its execution row
 * before that lock is released, so simultaneous matching events are checked one
 * after another against what the previous one started. Soft-deleted executions
 * never count toward the cap.
 */
async function admitTrigger(em: EntityManager, admission: TriggerAdmission): Promise<boolean> {
  const scope = { tenantId: admission.tenantId, organizationId: admission.organizationId }
  if (admission.debounceMs !== null) {
    const recent = await em.findOne(
      ProcessInstance,
      {
        ...scope,
        processDefinitionId: admission.processDefinitionId,
        triggeredByKind: 'event',
        triggeredByRef: admission.eventPattern,
        createdAt: { $gte: new Date(Date.now() - admission.debounceMs) },
      },
      { fields: ['id'] },
    )
    if (recent) return false
  }
  if (admission.maxConcurrentInstances !== null) {
    const runningCount = await em.count(ProcessInstance, {
      ...scope,
      processDefinitionId: admission.processDefinitionId,
      deletedAt: null,
      status: { $nin: ['completed', 'auto_completed', 'failed', 'cancelled'] },
    })
    if (runningCount >= admission.maxConcurrentInstances) return false
  }
  return true
}

export default async function handle(
  payload: unknown,
  ctx: {
    resolve: <T = unknown>(name: string) => T
    container?: ScopedResolveContainer
    eventName?: string
    tenantId?: string | null
    organizationId?: string | null
  },
): Promise<void> {
  const eventName = ctx.eventName
  if (!eventName || readStaffSignInAttemptId(eventName, payload)) return
  if (EXCLUDED_EVENT_PREFIXES.some((prefix) => eventName.startsWith(prefix))) return

  // Only trust scope attached by the emitter via event-bus options.
  const tenantId = typeof ctx.tenantId === 'string' && ctx.tenantId.length > 0 ? ctx.tenantId : null
  const organizationId =
    typeof ctx.organizationId === 'string' && ctx.organizationId.length > 0 ? ctx.organizationId : null
  if (!tenantId || !organizationId) return

  const eventPayload = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>

  let em: EntityManager
  let commandBus: CommandBus
  try {
    em = (ctx.resolve('em') as EntityManager).fork()
    commandBus = ctx.resolve('commandBus') as CommandBus
  } catch (error) {
    logger.warn('task-trigger dependencies unavailable', {
      error: error instanceof Error ? error.message : String(error),
    })
    return
  }

  const scope = { tenantId, organizationId }
  let candidateIds: string[]
  try {
    candidateIds = await findCandidateDefinitionIds(em, scope, eventName)
  } catch (error) {
    logger.error('event-trigger candidate lookup failed', {
      eventName,
      error: error instanceof Error ? error.message : String(error),
    })
    return
  }
  if (candidateIds.length === 0) return

  const definitions = await em.find(
    ProcessDefinition,
    { id: { $in: candidateIds }, ...scope, enabled: true, deletedAt: null },
    { orderBy: { createdAt: 'asc' } },
  )
  if (definitions.length === 0) return

  // One definition may declare several event triggers; the highest priority
  // matching entry within a definition decides, mirroring the retired table's
  // `order by priority desc, created_at asc`.
  const matches = definitions
    .flatMap((definition) =>
      eventTriggers(parseProcessTriggers(definition.triggers))
        .filter((trigger) => trigger.enabled && matchesEventPattern(trigger.eventPattern, eventName))
        .map((trigger) => ({ definition, trigger })),
    )
    .sort((left, right) => right.trigger.priority - left.trigger.priority)

  if (matches.length === 0) return

  for (const { definition, trigger } of matches) {
    const config = trigger.config ?? {}
    if (!evaluateFilterConditions(config.filterConditions, eventPayload)) continue

    const commandContainer = ctx.container as CommandRuntimeContext['container'] | undefined
    if (!commandContainer || typeof commandContainer.hasRegistration !== 'function') {
      const error = new Error('[internal] Process event trigger requires its backing DI container')
      reportTelemetryError(error, {
        module: 'agent_orchestrator',
        code: 'agent_orchestrator.event_trigger_container_unavailable',
        attributes: { eventName, tenantId, organizationId },
      })
      throw error
    }

    const commandCtx: CommandRuntimeContext = {
      container: commandContainer,
      auth: null,
      tenantId,
      organizationScope: null,
      selectedOrganizationId: organizationId,
      organizationIds: [organizationId],
    }
    const startExecution = async (): Promise<void> => {
      await commandBus.execute('agent_orchestrator.processes.startExecution', {
        input: {
          tenantId,
          organizationId,
          processDefinitionId: definition.id,
          input: mapEventToInput(config.contextMapping, eventPayload),
          triggeredBy: { kind: 'event' as const, ref: trigger.eventPattern },
        },
        ctx: commandCtx,
      })
    }
    const admission: TriggerAdmission = {
      tenantId,
      organizationId,
      processDefinitionId: definition.id,
      eventPattern: trigger.eventPattern,
      debounceMs: config.debounceMs && config.debounceMs > 0 ? config.debounceMs : null,
      maxConcurrentInstances:
        config.maxConcurrentInstances && config.maxConcurrentInstances > 0 ? config.maxConcurrentInstances : null,
    }

    try {
      if (admission.debounceMs === null && admission.maxConcurrentInstances === null) {
        await startExecution()
      } else {
        await withAdvisoryXactLock(
          em,
          `${TRIGGER_LOCK_NAMESPACE}:${tenantId}:${definition.id}`,
          async (txEm) => {
            if (await admitTrigger(txEm, admission)) await startExecution()
          },
          { maxConcurrentHolders: TRIGGER_LOCK_MAX_HOLDERS },
        )
      }
    } catch (error) {
      reportTelemetryError(error, {
        module: 'agent_orchestrator',
        code: 'agent_orchestrator.event_trigger_start_failed',
        attributes: { eventName, tenantId, organizationId, processDefinitionId: definition.id },
      })
      logger.error('event-triggered process start failed', {
        processDefinitionId: definition.id,
        eventPattern: trigger.eventPattern,
        eventName,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}
