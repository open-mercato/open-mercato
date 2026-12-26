import { EntityManager } from '@mikro-orm/core'
import type { EntityManager as PostgreSqlEntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { WorkflowInstance, WorkflowDefinition, WorkflowEvent } from '../data/entities'
import { executeActivity, type ActivityDefinition } from './activity-executor'
import { resolveWorkflowDefinitionExecutionUserId } from './definition-grant'
import { logWorkflowEvent } from './event-logger'
import { resolveDefinitionInterpolationMode } from './interpolation-pipeline'
import { normalizeWorkflowUserId } from './unattended-initiator'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('workflows')

type SagaActivity = ActivityDefinition & { compensation?: { activityId?: string } }

/**
 * Compensation Handler - Implements Saga pattern for workflow rollback
 *
 * When a workflow fails, this service executes compensation activities
 * in reverse order to undo changes made by completed activities.
 */

export interface CompensationOptions {
  /**
   * Maximum number of compensation activities to execute
   * Useful for partial compensation scenarios
   */
  maxCompensations?: number

  /**
   * Whether to continue compensating if a compensation activity fails
   * Default: true (continue with best effort)
   */
  continueOnError?: boolean

  /**
   * User ID initiating compensation
   */
  userId?: string
}

export interface CompensationResult {
  status: 'COMPLETED' | 'FAILED' | 'PARTIAL'
  totalActivities: number
  compensatedActivities: number
  failedCompensations: string[]
  errors?: string[]
}

/**
 * Execute compensation for a failed workflow
 * Reverses completed activities in LIFO order
 */
export async function compensateWorkflow(
  em: EntityManager,
  container: AwilixContainer,
  instance: WorkflowInstance,
  definition: WorkflowDefinition,
  options: CompensationOptions = {}
): Promise<CompensationResult> {
  const {
    maxCompensations,
    continueOnError = true,
    userId
  } = options

  const fallbackUserId =
    normalizeWorkflowUserId(userId) ??
    normalizeWorkflowUserId(instance.metadata?.initiatedBy) ??
    undefined
  const actorUserId =
    (await resolveWorkflowDefinitionExecutionUserId(
      em as unknown as PostgreSqlEntityManager,
      definition,
      fallbackUserId,
    )) ?? undefined
  const interpolationMode = resolveDefinitionInterpolationMode(definition.definition)

  // Update workflow status to COMPENSATING
  instance.status = 'COMPENSATING'
  await em.flush()

  await logWorkflowEvent(em, {
    workflowInstanceId: instance.id,
    eventType: 'COMPENSATION_STARTED',
    eventData: {
      reason: instance.errorMessage,
      maxCompensations,
      continueOnError
    },
    userId: actorUserId,
    tenantId: instance.tenantId,
    organizationId: instance.organizationId
  })

  // Get all uncompensated ACTIVITY_COMPLETED events in deterministic LIFO order
  const completedActivities = await getCompletedActivitiesForCompensation(
    em,
    instance
  )

  // Limit compensation count if specified
  const activitiesToCompensate = maxCompensations
    ? completedActivities.slice(0, maxCompensations)
    : completedActivities

  const result: CompensationResult = {
    status: 'COMPLETED',
    totalActivities: completedActivities.length,
    compensatedActivities: 0,
    failedCompensations: [],
    errors: []
  }

  // Execute compensation activities in reverse order (LIFO)
  for (const event of activitiesToCompensate) {
    const activityId = event.eventData.activityId
    const activityName = event.eventData.activityName

    // Find activity definition
    const activityDef = findActivityInDefinition(definition, activityId)

    if (!activityDef) {
      logger.warn('Activity not found in definition, skipping compensation', { activityId })
      continue
    }

    // Check if activity has compensation defined
    if (!activityDef.compensation?.activityId) {
      continue
    }

    // Find compensation activity definition
    const compensationActivityId = activityDef.compensation.activityId
    const compensationDef = findActivityInDefinition(definition, compensationActivityId)

    if (!compensationDef) {
      logger.warn('Compensation activity not found, skipping', { compensationActivityId })
      result.failedCompensations.push(activityId)
      continue
    }

    // Execute compensation activity
    try {
      await logWorkflowEvent(em, {
        workflowInstanceId: instance.id,
        eventType: 'COMPENSATION_ACTIVITY_STARTED',
        eventData: {
          originalActivityId: activityId,
          ...(event.id ? { originalActivityEventId: String(event.id) } : {}),
          compensationActivityId,
          compensationActivityName: compensationDef.activityName
        },
        userId: actorUserId,
        tenantId: instance.tenantId,
        organizationId: instance.organizationId
      })

      const compensationResult = await executeActivity(em, container, compensationDef, {
        workflowInstance: instance,
        workflowContext: instance.context,
        userId: actorUserId,
        interpolationMode,
      })

      if (compensationResult.success) {
        result.compensatedActivities++

        await logWorkflowEvent(em, {
          workflowInstanceId: instance.id,
          eventType: 'COMPENSATION_ACTIVITY_COMPLETED',
          eventData: {
            originalActivityId: activityId,
            ...(event.id ? { originalActivityEventId: String(event.id) } : {}),
            compensationActivityId,
            output: compensationResult.output,
            executionTimeMs: compensationResult.executionTimeMs
          },
          userId: actorUserId,
          tenantId: instance.tenantId,
          organizationId: instance.organizationId
        })
      } else {
        result.failedCompensations.push(activityId)
        result.errors?.push(`Failed to compensate ${activityName}: ${compensationResult.error}`)

        await logWorkflowEvent(em, {
          workflowInstanceId: instance.id,
          eventType: 'COMPENSATION_ACTIVITY_FAILED',
          eventData: {
            originalActivityId: activityId,
            ...(event.id ? { originalActivityEventId: String(event.id) } : {}),
            compensationActivityId,
            error: compensationResult.error
          },
          userId: actorUserId,
          tenantId: instance.tenantId,
          organizationId: instance.organizationId
        })

        if (!continueOnError) {
          result.status = 'FAILED'
          break
        }
      }
    } catch (error: any) {
      result.failedCompensations.push(activityId)
      result.errors?.push(`Exception compensating ${activityName}: ${error.message}`)

      await logWorkflowEvent(em, {
        workflowInstanceId: instance.id,
        eventType: 'COMPENSATION_ACTIVITY_FAILED',
        eventData: {
          originalActivityId: activityId,
          ...(event.id ? { originalActivityEventId: String(event.id) } : {}),
          compensationActivityId,
          error: error.message
        },
        userId: actorUserId,
        tenantId: instance.tenantId,
        organizationId: instance.organizationId
      })

      if (!continueOnError) {
        result.status = 'FAILED'
        break
      }
    }
  }

  // Determine final status
  if (result.failedCompensations.length > 0) {
    result.status = result.compensatedActivities > 0 ? 'PARTIAL' : 'FAILED'
  }

  // Update workflow instance status — keep FAILED if zero compensatable
  // activities were actually rolled back so a failed run is never falsely
  // reported as COMPENSATED.
  instance.status =
    result.status === 'COMPLETED' && result.compensatedActivities > 0
      ? 'COMPENSATED'
      : 'FAILED'
  await em.flush()

  await logWorkflowEvent(em, {
    workflowInstanceId: instance.id,
    eventType: result.status === 'COMPLETED'
      ? 'COMPENSATION_COMPLETED'
      : result.status === 'PARTIAL'
      ? 'COMPENSATION_PARTIAL'
      : 'COMPENSATION_FAILED',
    eventData: {
      totalActivities: result.totalActivities,
      compensatedActivities: result.compensatedActivities,
      failedCompensations: result.failedCompensations,
      errors: result.errors
    },
    userId: actorUserId,
    tenantId: instance.tenantId,
    organizationId: instance.organizationId
  })

  return result
}

/**
 * Get completed activities that still need compensation, in deterministic LIFO
 * order, scoped by tenant + organization and skipping activities that already
 * succeeded in an earlier compensation pass (idempotent retry/rerun).
 */
async function getCompletedActivitiesForCompensation(
  em: EntityManager,
  instance: Pick<WorkflowInstance, 'id' | 'tenantId' | 'organizationId'>
): Promise<WorkflowEvent[]> {
  const events = await em.find(WorkflowEvent, {
    workflowInstanceId: instance.id,
    tenantId: instance.tenantId,
    organizationId: instance.organizationId,
    eventType: { $in: ['ACTIVITY_COMPLETED', 'COMPENSATION_ACTIVITY_COMPLETED'] },
  }, {
    orderBy: { occurredAt: 'DESC', id: 'DESC' }
  })

  const compensatedEventIds = new Set<string>()
  const legacyCompensatedCounts = new Map<string, number>()

  for (const event of events) {
    if (event.eventType !== 'COMPENSATION_ACTIVITY_COMPLETED') continue
    const originalEventId = event.eventData?.originalActivityEventId
    if (typeof originalEventId === 'string' && originalEventId.length > 0) {
      compensatedEventIds.add(originalEventId)
    } else if (typeof event.eventData?.originalActivityId === 'string') {
      const key = event.eventData.originalActivityId
      legacyCompensatedCounts.set(key, (legacyCompensatedCounts.get(key) ?? 0) + 1)
    }
  }

  const remaining: WorkflowEvent[] = []
  for (const event of events) {
    if (event.eventType !== 'ACTIVITY_COMPLETED') continue
    if (event.id && compensatedEventIds.has(String(event.id))) continue
    const activityId = event.eventData?.activityId
    if (typeof activityId === 'string') {
      const legacyCount = legacyCompensatedCounts.get(activityId) ?? 0
      if (legacyCount > 0) {
        legacyCompensatedCounts.set(activityId, legacyCount - 1)
        continue
      }
    }
    remaining.push(event)
  }

  return remaining
}

/**
 * Find activity definition in workflow definition
 * Activities can be in transitions, AUTOMATED steps, or at definition root (legacy)
 */
function findActivityInDefinition(
  definition: WorkflowDefinition,
  activityId: string
): SagaActivity | undefined {
  // Check activities in transitions (new structure)
  for (const transition of definition.definition.transitions || []) {
    if (transition.activities) {
      const activity = transition.activities.find((activity: SagaActivity) => activity.activityId === activityId)
      if (activity) return activity
    }
  }

  // Check activities in steps (AUTOMATED steps)
  for (const step of definition.definition.steps || []) {
    if (step.activities) {
      const activity = step.activities.find((activity: SagaActivity) => activity.activityId === activityId)
      if (activity) return activity
    }
  }

  // Check root-level activities (legacy structure)
  if (definition.definition.activities) {
    return definition.definition.activities.find((activity: SagaActivity) => activity.activityId === activityId)
  }

  return undefined
}

/**
 * Check if an activity should be compensated based on its configuration
 */
export function shouldCompensateActivity(activityDef: any): boolean {
  return !!(activityDef.compensation?.activityId)
}
