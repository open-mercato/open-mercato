import type { ObjectQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findAndCountWithDecryption, findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ScheduledJobOccurrence } from '../data/entities.js'
import { buildOccurrenceQueueJobId } from './postgresTriggerStore.js'

export type IncidentScope = { tenantId: string; organizationId: string | null; organizationIds?: string[] | null }

function visibleOccurrences(scope: IncidentScope): ObjectQuery<ScheduledJobOccurrence> {
  const organizations = scope.organizationIds === undefined
    ? (scope.organizationId ? [scope.organizationId] : [])
    : scope.organizationIds
  return {
    $or: [
      { scopeType: 'system', tenantId: null, organizationId: null },
      { scopeType: 'tenant', tenantId: scope.tenantId, organizationId: null },
      ...(organizations === null || organizations.length > 0 ? [{
        scopeType: 'organization' as const,
        tenantId: scope.tenantId,
        organizationId: organizations === null ? { $ne: null } : { $in: organizations },
      }] : []),
    ],
  }
}

export async function listOccurrenceIncidents(
  em: EntityManager,
  scope: IncidentScope,
  page: number,
  pageSize: number,
) {
  const [rows, total] = await findAndCountWithDecryption(em, ScheduledJobOccurrence, {
    ...visibleOccurrences(scope),
    executionState: 'attention_required',
    resolvedAt: null,
  }, {
    limit: pageSize,
    offset: (page - 1) * pageSize,
    orderBy: { updatedAt: 'DESC', id: 'DESC' },
  })

  return {
    items: rows.map((row) => ({
      id: row.id,
      scheduleId: row.scheduledJobId,
      queueJobId: row.queueJobId ?? buildOccurrenceQueueJobId(row.id),
      updatedAt: row.updatedAt.toISOString(),
      scheduledAt: row.scheduledAt.toISOString(),
      deliveryState: row.deliveryState,
      reason: row.attentionReason ?? null,
      attempts: row.attemptCount,
    })),
    total,
  }
}

export function findVisibleOccurrence(em: EntityManager, scope: IncidentScope, id: string) {
  return findOneWithDecryption(em, ScheduledJobOccurrence, { ...visibleOccurrences(scope), id })
}

export async function resolveOccurrenceIncident(
  em: EntityManager,
  scope: IncidentScope,
  input: {
    id: string
    actorId: string
    outcome: NonNullable<ScheduledJobOccurrence['resolutionOutcome']>
  },
): Promise<boolean> {
  const resolvedAt = new Date()
  const changed = await em.nativeUpdate(ScheduledJobOccurrence, {
    ...visibleOccurrences(scope),
    id: input.id,
    executionState: 'attention_required',
    resolvedAt: null,
  }, {
    resolvedAt,
    resolvedByUserId: input.actorId,
    resolutionOutcome: input.outcome,
    updatedAt: resolvedAt,
  })
  return changed === 1
}
