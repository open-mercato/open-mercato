import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from './types'
import type { DataEngine } from '../data/engine'
import type {
  CrudEventAction,
  CrudEventsConfig,
  CrudIndexerConfig,
  CrudEntityIdentifiers,
} from '../crud/types'
import { withAtomicFlush } from './flush'
import { setCustomFieldsIfAny, emitCrudSideEffects } from './helpers'

export type CrudCommandWritePhase = (args: { em: EntityManager }) => void | Promise<void>

export type CrudCommandWriteSideEffectTarget<TEntity> = {
  entity: TEntity
  identifiers: CrudEntityIdentifiers
}

export type CrudCommandWriteScope = {
  tenantId: string | null
  organizationId: string | null
}

export type RunCrudCommandWriteOptions<TEntity> = {
  ctx: CommandRuntimeContext
  entityId: string
  action: CrudEventAction
  scope: CrudCommandWriteScope
  phases: CrudCommandWritePhase[]
  customFields?: Record<string, unknown>
  notifyCustomFields?: boolean
  events?: CrudEventsConfig<TEntity>
  indexer?: CrudIndexerConfig<TEntity>
  syncOrigin?: string | null
  sideEffect: () => CrudCommandWriteSideEffectTarget<TEntity>
  em?: EntityManager
  transaction?: boolean
  /**
   * When true, custom-field sanitization, validation, and EAV storage execute
   * inside the same managed transaction as `phases` before commit, deferring
   * custom-field notifications until commit. Rejects invalid custom-field
   * values or storage failures without leaving the base row or child writes
   * committed behind.
   */
  atomicCustomFields?: boolean
  dataEngine?: DataEngine
}

export type RunCrudCommandWriteResult = { em: EntityManager }

export async function runCrudCommandWrite<TEntity>(
  opts: RunCrudCommandWriteOptions<TEntity>,
): Promise<RunCrudCommandWriteResult> {
  const em = opts.em ?? (opts.ctx.container.resolve('em') as EntityManager).fork()
  const transaction = opts.transaction ?? true
  const hasCustomFields = Boolean(opts.customFields && Object.keys(opts.customFields).length > 0)
  const atomicCustomFields = opts.atomicCustomFields === true

  if (atomicCustomFields && !transaction) {
    throw new Error('[internal] runCrudCommandWrite: atomicCustomFields requires transaction: true')
  }

  let dataEngine: DataEngine | undefined
  let target: CrudCommandWriteSideEffectTarget<TEntity> | undefined

  const flushPhases: Array<() => void | Promise<void>> = opts.phases.map((phase) => () => phase({ em }))
  if (atomicCustomFields && hasCustomFields) {
    dataEngine = opts.dataEngine ?? (opts.ctx.container.resolve('dataEngine') as DataEngine)
    flushPhases.push(async () => {
      target = opts.sideEffect()
      await setCustomFieldsIfAny({
        dataEngine: dataEngine!,
        entityId: opts.entityId,
        recordId: target.identifiers.id,
        tenantId: opts.scope.tenantId,
        organizationId: opts.scope.organizationId,
        values: opts.customFields!,
        notify: opts.notifyCustomFields ?? false,
        transactionalEm: em,
      })
    })
  }

  await withAtomicFlush(em, flushPhases, { transaction })

  const resolvedDataEngine = dataEngine ?? opts.dataEngine ?? (opts.ctx.container.resolve('dataEngine') as DataEngine)
  const resolvedTarget = target ?? opts.sideEffect()

  if (!atomicCustomFields && hasCustomFields) {
    await setCustomFieldsIfAny({
      dataEngine: resolvedDataEngine,
      entityId: opts.entityId,
      recordId: resolvedTarget.identifiers.id,
      tenantId: opts.scope.tenantId,
      organizationId: opts.scope.organizationId,
      values: opts.customFields!,
      notify: opts.notifyCustomFields ?? false,
    })
  }

  await emitCrudSideEffects({
    dataEngine: resolvedDataEngine,
    action: opts.action,
    entity: resolvedTarget.entity,
    identifiers: resolvedTarget.identifiers,
    syncOrigin: opts.syncOrigin ?? null,
    events: opts.events,
    indexer: opts.indexer,
  })

  return { em }
}
