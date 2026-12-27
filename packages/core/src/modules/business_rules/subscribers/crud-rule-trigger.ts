/**
 * Business Rules Module - CRUD Event Trigger Subscriber
 *
 * Wildcard subscriber that listens to all domain events and evaluates
 * business rules configured for the matching entity + event type.
 * Mirrors the pattern used by workflows/subscribers/event-trigger.ts.
 *
 * Closes #662 — business rules configured with entity + event triggers
 * were never executed because no subscriber wired CRUD events to the
 * rule engine.
 */

import type { EventCausation } from '@open-mercato/shared/lib/events/causation'
import type { EntityManager } from '@mikro-orm/core'
import {
  executeRules,
  resolveBusinessRuleDiscoveryCache,
  resolveBusinessRuleEventBus,
  resolveBusinessRuleRbacService,
} from '../lib/rule-engine'
import { createLogger } from '@open-mercato/shared/lib/logger'
<<<<<<< HEAD
=======
import { readStaffSignInAttemptId } from '@open-mercato/shared/lib/events/staff-sign-in'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  MAX_RULE_TRIGGER_DEPTH,
  normalizeRuleTriggerChainState,
  runWithRuleTriggerChain,
} from '../lib/trigger-guard'
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))

const logger = createLogger('business_rules').child({ component: 'crud-rule-trigger' })

export const metadata = {
  event: '*',
  persistent: true,
  id: 'business_rules:crud-rule-trigger',
}

const EXCLUDED_EVENT_PREFIXES = [
  'query_index.',
  'search.',
  'business_rules.',
  'cache.',
  'queue.',
  'workflows.',
]

function isExcludedEvent(eventName: string): boolean {
  return EXCLUDED_EVENT_PREFIXES.some((prefix) => eventName.startsWith(prefix))
}

function parseEventName(eventName: string): { entityType: string; eventType: string } | null {
  const parts = eventName.split('.')
  if (parts.length < 3) return null
  const eventType = parts[parts.length - 1]
  const entityType = parts.slice(0, -1).join('.')
  return { entityType, eventType }
}

const MAX_ENTITY_ID_LENGTH = 255

function extractEntityId(data: Record<string, unknown>): string | undefined {
  for (const candidate of [data.id, data.entityId]) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim()
      if (trimmed.length > 0 && trimmed.length <= MAX_ENTITY_ID_LENGTH) {
        return trimmed
      }
    }
  }
  return undefined
}

type CrudRuleTriggerContext = {
  resolve: <T = unknown>(name: string) => T
  eventName?: string
  tenantId?: string | null
  organizationId?: string | null
  causation?: EventCausation
}

export default async function handle(
  payload: unknown,
  ctx: CrudRuleTriggerContext,
): Promise<void> {
  const eventName = ctx.eventName
  if (!eventName) return
  if (isExcludedEvent(eventName)) return

  const parsed = parseEventName(eventName)
  if (!parsed) return

  const data = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
  const tenantId = typeof ctx.tenantId === 'string' && ctx.tenantId.length > 0 ? ctx.tenantId : undefined
  const organizationId = typeof ctx.organizationId === 'string' && ctx.organizationId.length > 0 ? ctx.organizationId : undefined
  if (!tenantId || !organizationId) return

  const em = ctx.resolve<EntityManager>('em')
  const cache = resolveBusinessRuleDiscoveryCache(ctx.resolve)
  const rbacService = resolveBusinessRuleRbacService(ctx.resolve)
  const eventBus = typeof resolveBusinessRuleEventBus === 'function'
    ? resolveBusinessRuleEventBus(ctx.resolve)
    : null
  const entityId = extractEntityId(data)

  const source = ctx.causation
  const triggerChain = normalizeRuleTriggerChainState(
    source?.tenantId === tenantId && source.organizationId === organizationId
      ? { depth: source.depth, chain: [...source.chain] }
      : undefined,
  )

  if (triggerChain.depth >= MAX_RULE_TRIGGER_DEPTH) {
    const message = `CRUD rule trigger skipped: max recursion depth (${MAX_RULE_TRIGGER_DEPTH}) reached for event ${eventName}`
    logger.error(message, {
      event: eventName,
      depth: triggerChain.depth,
      chain: triggerChain.chain,
    })
    getTelemetryRuntime()?.reportError(new Error(message), {
      module: 'business_rules',
      code: 'business_rules.crud_trigger_depth_exceeded',
      attributes: { event: eventName, depth: triggerChain.depth },
    })
    return
  }

  const hasActiveTriggerChain = triggerChain.depth > 0 || triggerChain.chain.length > 0

  try {
    await runWithRuleTriggerChain(triggerChain, () =>
      executeRules(em, {
        entityType: parsed.entityType,
        eventType: parsed.eventType,
        ...(entityId ? { entityId } : {}),
        data,
        tenantId,
        organizationId,
      }, {
        cache,
        ...(rbacService ? { rbacService } : {}),
        ...(eventBus ? { eventBus } : {}),
        ...(hasActiveTriggerChain ? { triggerChain } : {}),
      }),
    )
  } catch (error) {
    logger.error('Rule execution failed for event', { event: eventName, err: error })
    getTelemetryRuntime()?.reportError(error, {
      module: 'business_rules',
      code: 'business_rules.crud_trigger_failed',
      attributes: { event: eventName },
    })
  }
}
