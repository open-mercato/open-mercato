import type { EntityManager } from '@mikro-orm/postgresql'
import type { EventBus } from '@open-mercato/events'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { onTransactionLifetimeComplete } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { asValue } from 'awilix'
import { E } from '#generated/entities.ids.generated'
import { CustomerCompanyProfile, CustomerPersonProfile, type CustomerEntity } from '../data/entities'
import { reportContactPointSideEffectFailure } from '../lib/contactPoints/events'
import { emitQueryIndexUpsertEvents, type QueryIndexEventEntry } from './shared'

export const personCrudIndexer: CrudIndexerConfig<CustomerEntity> = {
  entityType: E.customers.customer_person_profile,
}

export const companyCrudIndexer: CrudIndexerConfig<CustomerEntity> = {
  entityType: E.customers.customer_company_profile,
}

export const companyCrudEvents: CrudEventsConfig<CustomerEntity> = {
  module: 'customers',
  entity: 'company',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    entityId: ctx.entity?.id ?? ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

export const personCrudEvents = {
  module: 'customers',
  entity: 'person',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    entityId: ctx.entity?.id ?? ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
    ...(ctx.syncOrigin ? { syncOrigin: ctx.syncOrigin } : {}),
  }),
} satisfies CrudEventsConfig<CustomerEntity>

export function customerEntityIndexEntry(entity: CustomerEntity): QueryIndexEventEntry {
  return {
    entityType: E.customers.customer_entity,
    recordId: entity.id,
    tenantId: entity.tenantId,
    organizationId: entity.organizationId,
  }
}

export async function emitParentVersionSideEffects(
  ctx: CommandRuntimeContext,
  entity: CustomerEntity,
  { undo = false }: { undo?: boolean } = {},
): Promise<void> {
  if (ctx.bulkImport?.skipEvents && ctx.bulkImport.skipReindex) return
  const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em')
  const scope = { tenantId: entity.tenantId, organizationId: entity.organizationId }
  const person = entity.kind === 'person'
  const profile = await findOneWithDecryption<CustomerPersonProfile | CustomerCompanyProfile>(
    em, person ? CustomerPersonProfile : CustomerCompanyProfile, { entity: entity.id, ...scope }, { fields: ['id'] }, scope,
  )
  const identifiers = { id: profile?.id ?? entity.id, ...scope }
  const entry = customerEntityIndexEntry(entity)
  let effects: CommandRuntimeContext['container'] | undefined
  try {
    const engine = ctx.container.resolve<DataEngine>('dataEngine')
    const bus = ctx.container.resolve<EventBus>('eventBus')
    const emitEvent: EventBus['emitEvent'] = async (...args) => {
      try {
        await bus.emitEvent(...args)
      } catch (error) {
        reportContactPointSideEffectFailure(error)
      }
    }
    const container = ctx.container.createScope()
    effects = container
    container.register('eventBus', asValue({ emitEvent }))
    const isolated = engine.createCommandTransactionScope?.(em, container)
    const mark = undo ? emitCrudUndoSideEffects : emitCrudSideEffects
    onTransactionLifetimeComplete(em, async (outcome) => {
      try {
        if (outcome === 'committed') {
          await mark({
            dataEngine: isolated?.dataEngine ?? engine,
            action: 'updated',
            entity,
            identifiers,
            events: person ? personCrudEvents : companyCrudEvents,
            indexer: person ? personCrudIndexer : companyCrudIndexer,
            ...(person ? { syncOrigin: ctx.syncOrigin, actorUserId: ctx.auth?.sub ?? null } : {}),
          }).catch(reportContactPointSideEffectFailure)
        }
        if (isolated) {
          await isolated.complete(outcome, ctx.bulkImport).catch(reportContactPointSideEffectFailure)
        } else if (outcome === 'committed') {
          await engine.flushOrmEntityChanges(ctx.bulkImport).catch(reportContactPointSideEffectFailure)
        }
        if (outcome === 'committed' && !ctx.bulkImport?.skipReindex) {
          await emitQueryIndexUpsertEvents({ ...ctx, container }, [entry]).catch(reportContactPointSideEffectFailure)
        }
      } finally {
        await container.dispose().catch(reportContactPointSideEffectFailure)
      }
    })
  } catch (error) {
    reportContactPointSideEffectFailure(error)
    await effects?.dispose().catch(reportContactPointSideEffectFailure)
  }
}
