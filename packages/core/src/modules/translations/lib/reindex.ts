import type { EntityManager } from '@mikro-orm/postgresql'
import type { EventBus, SubscriberContext } from '@open-mercato/events'
import { isOrmBackedSystemEntityId } from '@open-mercato/shared/lib/data/engine'
import { hasDatabaseInferredTenant } from '@open-mercato/shared/lib/events/organization-scope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  loadQueryIndexRowScope,
  resolveQueryIndexSourceMetadata,
} from '@open-mercato/core/modules/query_index/lib/subscriber-scope'
import { z } from 'zod'
import { requireTranslationEventScope, type TranslationEventScope } from './event-scope'

const logger = createLogger('translations').child({ component: 'lib/reindex' })

type TranslationReindexPayload = {
  entityType?: string
  entityId?: string
  tenantId?: string | null
  organizationId?: string | null
}

const recordIdSchema = z.guid()

async function resolveReindexScope(
  entityType: string,
  entityId: string,
  payload: TranslationReindexPayload,
  ctx: SubscriberContext,
): Promise<TranslationEventScope | null> {
  if (ctx.eventScope?.allowAllTenants) {
    throw new Error('[internal] Translation subscriber requires matching trusted tenant and organization scope')
  }
  const isLegacyUnscopedJob = !ctx.eventScope || hasDatabaseInferredTenant(ctx)
  if (!isLegacyUnscopedJob) {
    return requireTranslationEventScope(payload, ctx)
  }

  const em = ctx.resolve<EntityManager>('em')
  if (!isOrmBackedSystemEntityId(em, entityType)) return null

  const source = resolveQueryIndexSourceMetadata(em, entityType)
  const sourceScope = await loadQueryIndexRowScope(em, source, entityId)
  if (sourceScope.kind === 'missing' || sourceScope.kind === 'global') return null

  if (ctx.eventScope?.tenantId != null && ctx.eventScope.tenantId !== sourceScope.scope.tenantId) {
    throw new Error('[internal] Translation subscriber requires matching trusted tenant and organization scope')
  }
  if (ctx.eventScope?.organizationId !== undefined && ctx.eventScope.organizationId !== sourceScope.scope.organizationId) {
    throw new Error('[internal] Translation subscriber requires matching trusted tenant and organization scope')
  }
  if (
    (payload.tenantId ?? null) !== sourceScope.scope.tenantId
    || (payload.organizationId ?? null) !== sourceScope.scope.organizationId
  ) {
    throw new Error('[internal] Translation subscriber requires matching trusted tenant and organization scope')
  }

  logger.warn('Reconciled legacy unscoped translation reindex event via authoritative owner scope', {
    entityType,
    entityId,
    tenantId: sourceScope.scope.tenantId,
    organizationId: sourceScope.scope.organizationId,
  })
  return sourceScope.scope
}

export async function reindexTranslatedRecord(
  payload: TranslationReindexPayload,
  ctx: SubscriberContext,
): Promise<void> {
  const entityType = String(payload?.entityType || '')
  const entityId = String(payload?.entityId || '')
  if (!entityType || !entityId) return

  // Field labels are keyed by entity type and field key, without a single indexable record ID.
  if (entityType === 'entities:custom_field_def' && !recordIdSchema.safeParse(entityId).success) return

  const scope = await resolveReindexScope(entityType, entityId, payload, ctx)
  if (!scope) return

  const bus = ctx.resolve<EventBus>('eventBus')
  await bus.emitEvent('query_index.upsert_one', {
    entityType,
    recordId: entityId,
    ...scope,
    translationRefresh: true,
  }, { ...scope, rethrowHandlerErrors: true })
}
