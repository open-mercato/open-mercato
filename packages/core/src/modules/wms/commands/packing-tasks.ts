import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError, isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { E } from '#generated/entities.ids.generated'
import { PackingTask, PackingTaskLine, PickWave } from '../data/entities'
import {
  packingTaskCompleteSchema,
  packingTaskLinkShipmentSchema,
  packingTaskRecordLinkBlockSchema,
  packingTaskShipmentLinksSchema,
  packingTaskStartSchema,
  type PackingTaskCompleteInput,
  type PackingTaskLinkShipmentInput,
  type PackingTaskRecordLinkBlockInput,
  type PackingTaskShipmentLinksInput,
  type PackingTaskStartInput,
} from '../data/validators'
import { emitWmsEvent } from '../events'
import { withRequiredFeatures } from './featureGuard'
import { ensureOrganizationScope, ensureTenantScope } from './shared'

type Scope = { tenantId: string; organizationId: string }

type CompletedLine = {
  packingTaskLineId: string
  pickTaskId: string
  catalogVariantId: string
  lotId: string | null
  serialNumber: string | null
  quantity: string
}

function resolveEm(ctx: CommandRuntimeContext): EntityManager {
  return (ctx.container.resolve('em') as EntityManager).fork()
}

async function runInTransaction<TResult>(
  em: EntityManager,
  operation: (trx: EntityManager) => Promise<TResult>,
): Promise<TResult> {
  const transactionalEm = em as EntityManager & {
    transactional?: (callback: (trx: EntityManager) => Promise<TResult>) => Promise<TResult>
  }
  if (typeof transactionalEm.transactional === 'function') {
    return transactionalEm.transactional((trx) => operation(trx))
  }
  return operation(em)
}

function relationId(value: { id?: string } | string | null | undefined): string | null {
  if (typeof value === 'string') return value
  return typeof value?.id === 'string' ? value.id : null
}

function quantityText(value: unknown): string {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return '0'
}

async function dataEngineOf(ctx: CommandRuntimeContext): Promise<DataEngine | null> {
  try {
    return ctx.container.resolve('dataEngine') as DataEngine
  } catch {
    return null
  }
}

async function emitUpdated(ctx: CommandRuntimeContext, entity: PackingTask): Promise<void> {
  const dataEngine = await dataEngineOf(ctx)
  if (!dataEngine) return
  await emitCrudSideEffects({
    dataEngine,
    action: 'updated',
    entity,
    identifiers: {
      id: entity.id,
      organizationId: entity.organizationId,
      tenantId: entity.tenantId,
    },
    indexer: { entityType: E.wms.packing_task },
  })
}

async function lockWave(em: EntityManager, ctx: CommandRuntimeContext, waveId: string, scope: Scope) {
  const wave = await findOneWithDecryption(
    em,
    PickWave,
    { id: waveId, deletedAt: null },
    { lockMode: LockMode.PESSIMISTIC_WRITE },
    scope,
  )
  if (!wave) throw new CrudHttpError(404, { error: 'Pick wave not found.' })
  ensureTenantScope(ctx, wave.tenantId)
  ensureOrganizationScope(ctx, wave.organizationId)
  return wave
}

async function lockPackingTask(em: EntityManager, ctx: CommandRuntimeContext, taskId: string, scope: Scope) {
  const task = await findOneWithDecryption(
    em,
    PackingTask,
    { id: taskId, deletedAt: null },
    { lockMode: LockMode.PESSIMISTIC_WRITE },
    scope,
  )
  if (!task) throw new CrudHttpError(404, { error: 'Packing task not found.' })
  ensureTenantScope(ctx, task.tenantId)
  ensureOrganizationScope(ctx, task.organizationId)
  return task
}

async function lockWaveThenPackingTask(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  taskId: string,
  scope: Scope,
) {
  const preview = await findOneWithDecryption(em, PackingTask, { id: taskId, deletedAt: null }, undefined, scope)
  if (!preview) throw new CrudHttpError(404, { error: 'Packing task not found.' })
  const waveId = relationId(preview.pickWave)
  if (!waveId) throw new CrudHttpError(404, { error: 'Pick wave not found.' })
  const wave = await lockWave(em, ctx, waveId, scope)
  const task = await lockPackingTask(em, ctx, taskId, scope)
  return { wave, task }
}

async function loadLines(em: EntityManager, scope: Scope, taskId: string): Promise<PackingTaskLine[]> {
  const lines = await findWithDecryption(
    em,
    PackingTaskLine,
    { packingTask: taskId, organizationId: scope.organizationId, deletedAt: null },
    undefined,
    scope,
  )
  return lines
    .filter((line) => line.deletedAt == null)
    .sort((left, right) => left.id.localeCompare(right.id))
}

const startPackingTaskCommand: CommandHandler<PackingTaskStartInput, { ok: true }> = {
  id: 'wms.packing-tasks.start',
  isUndoable: false,
  async execute(rawInput, ctx) {
    const parsed = packingTaskStartSchema.parse(rawInput ?? {})
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope: Scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = resolveEm(ctx)
    const task = await runInTransaction(em, async (trx) => {
      const locked = await lockWaveThenPackingTask(trx, ctx, parsed.id, scope)
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'wms.packingTask',
        resourceId: locked.task.id,
        current: locked.task.updatedAt,
        request: ctx.request ?? null,
      })
      if (locked.task.status !== 'open') throw new CrudHttpError(409, { error: 'packing_not_open' })
      locked.task.status = 'in_progress'
      await trx.flush()
      return locked.task
    })
    await emitUpdated(ctx, task)
    return { ok: true as const }
  },
  buildLog: async ({ input, ctx }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('wms.audit.packingTask.start', 'Start packing task'),
      resourceKind: 'wms.packingTask',
      resourceId: input?.id ?? null,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    }
  },
}

const completePackingTaskCommand: CommandHandler<PackingTaskCompleteInput, { ok: true; status: 'done' }> = {
  id: 'wms.packing-tasks.complete',
  isUndoable: false,
  async execute(rawInput, ctx) {
    const parsed = packingTaskCompleteSchema.parse(rawInput ?? {})
    if (parsed.quantityPacked !== undefined) {
      throw new CrudHttpError(422, { error: 'packing_quantity_not_accepted' })
    }
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope: Scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = resolveEm(ctx)
    const outcome = await runInTransaction(em, async (trx) => {
      const locked = await lockWaveThenPackingTask(trx, ctx, parsed.id, scope)
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'wms.packingTask',
        resourceId: locked.task.id,
        current: locked.task.updatedAt,
        request: ctx.request ?? null,
      })
      if (locked.task.status !== 'in_progress') {
        throw new CrudHttpError(409, { error: 'packing_not_in_progress' })
      }
      const lines = await loadLines(trx, scope, locked.task.id)
      const payloadLines: CompletedLine[] = lines.map((line) => {
        const quantity = quantityText(line.quantityPicked)
        line.quantityPacked = quantity
        return {
          packingTaskLineId: line.id,
          pickTaskId: line.pickTaskId,
          catalogVariantId: line.catalogVariantId,
          lotId: line.lotId ?? null,
          serialNumber: line.serialNumber ?? null,
          quantity,
        }
      })
      locked.task.status = 'done'
      await trx.flush()
      return { task: locked.task, lines: payloadLines }
    })
    await emitUpdated(ctx, outcome.task)
    await emitWmsEvent('wms.packing.completed', {
      packingTaskId: outcome.task.id,
      pickWaveId: relationId(outcome.task.pickWave),
      warehouseId: relationId(outcome.task.warehouse),
      salesOrderId: outcome.task.salesOrderId,
      packLocationId: outcome.task.packLocationId,
      lines: outcome.lines,
      tenantId: outcome.task.tenantId,
      organizationId: outcome.task.organizationId,
    }).catch(() => undefined)
    return { ok: true as const, status: 'done' as const }
  },
  buildLog: async ({ input, ctx }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('wms.audit.packingTask.complete', 'Complete packing task'),
      resourceKind: 'wms.packingTask',
      resourceId: input?.id ?? null,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    }
  },
}

function assertSystemDispatch(ctx: CommandRuntimeContext): void {
  if (ctx.auth) throw new CrudHttpError(403, { error: 'wms.system_only' })
}

function metadataRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return { ...(value as Record<string, unknown>) }
}

function writeMetadata(task: PackingTask, metadata: Record<string, unknown>): void {
  task.metadata = (Object.keys(metadata).length > 0 ? metadata : null) as PackingTask['metadata']
}

function clearLinkBlockReason(task: PackingTask): boolean {
  const metadata = metadataRecord(task.metadata)
  if (metadata.linkBlockReason === undefined) return false
  delete metadata.linkBlockReason
  writeMetadata(task, metadata)
  return true
}

const SHIPMENT_LINK_INDEX = 'wms_packing_tasks_org_shipment_unique_idx'

const linkPackingShipmentCommand: CommandHandler<PackingTaskLinkShipmentInput, { ok: true; salesShipmentId: string }> = {
  id: 'wms.packing-tasks.link-shipment',
  isUndoable: false,
  async execute(rawInput, ctx) {
    assertSystemDispatch(ctx)
    const parsed = packingTaskLinkShipmentSchema.parse(rawInput ?? {})
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope: Scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = resolveEm(ctx)
    const linked = await runInTransaction(em, async (trx) => {
      const locked = await lockWaveThenPackingTask(trx, ctx, parsed.id, scope)
      if (locked.task.salesShipmentId === parsed.salesShipmentId) {
        const changed = clearLinkBlockReason(locked.task)
        if (changed) {
          locked.task.updatedAt = new Date()
          await trx.flush()
        }
        return { task: locked.task, changed }
      }
      if (locked.task.salesShipmentId) {
        throw new CrudHttpError(409, { error: 'shipment_already_linked' })
      }
      const occupied = await findWithDecryption(
        trx,
        PackingTask,
        { salesShipmentId: parsed.salesShipmentId, deletedAt: null },
        undefined,
        scope,
      )
      const taken = occupied.some((row) => row.id !== locked.task.id && row.deletedAt == null && row.salesShipmentId === parsed.salesShipmentId)
      if (taken) throw new CrudHttpError(409, { error: 'shipment_already_linked' })
      const previousShipmentId = locked.task.salesShipmentId ?? null
      const previousMetadata = locked.task.metadata
      locked.task.salesShipmentId = parsed.salesShipmentId
      clearLinkBlockReason(locked.task)
      locked.task.updatedAt = new Date()
      try {
        await trx.flush()
      } catch (error) {
        locked.task.salesShipmentId = previousShipmentId
        locked.task.metadata = previousMetadata
        if (isUniqueViolation(error, SHIPMENT_LINK_INDEX)) {
          throw new CrudHttpError(409, { error: 'shipment_already_linked' })
        }
        throw error
      }
      return { task: locked.task, changed: true }
    })
    if (linked.changed) await emitUpdated(ctx, linked.task)
    return { ok: true as const, salesShipmentId: parsed.salesShipmentId }
  },
}

const packingShipmentLinksCommand: CommandHandler<
  PackingTaskShipmentLinksInput,
  { salesShipmentId: string | null; occupiedShipmentIds: string[] }
> = {
  id: 'wms.packing-tasks.shipment-links',
  isUndoable: false,
  async execute(rawInput, ctx) {
    assertSystemDispatch(ctx)
    const parsed = packingTaskShipmentLinksSchema.parse(rawInput ?? {})
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope: Scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = resolveEm(ctx)
    const task = await findOneWithDecryption(em, PackingTask, { id: parsed.id, deletedAt: null }, undefined, scope)
    if (!task) throw new CrudHttpError(404, { error: 'Packing task not found.' })
    ensureTenantScope(ctx, task.tenantId)
    ensureOrganizationScope(ctx, task.organizationId)
    const linked = await findWithDecryption(
      em,
      PackingTask,
      { salesShipmentId: { $ne: null }, deletedAt: null },
      undefined,
      scope,
    )
    const occupiedShipmentIds = linked
      .filter((row) => row.id !== task.id && row.deletedAt == null && typeof row.salesShipmentId === 'string')
      .map((row) => row.salesShipmentId as string)
    return { salesShipmentId: task.salesShipmentId ?? null, occupiedShipmentIds }
  },
}

const recordPackingLinkBlockCommand: CommandHandler<PackingTaskRecordLinkBlockInput, { ok: true }> = {
  id: 'wms.packing-tasks.record-link-block',
  isUndoable: false,
  async execute(rawInput, ctx) {
    assertSystemDispatch(ctx)
    const parsed = packingTaskRecordLinkBlockSchema.parse(rawInput ?? {})
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope: Scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = resolveEm(ctx)
    const recorded = await runInTransaction(em, async (trx) => {
      const locked = await lockWaveThenPackingTask(trx, ctx, parsed.id, scope)
      if (locked.task.salesShipmentId) return { task: locked.task, changed: false }
      const metadata = metadataRecord(locked.task.metadata)
      if (parsed.reason == null) delete metadata.linkBlockReason
      else metadata.linkBlockReason = parsed.reason
      writeMetadata(locked.task, metadata)
      locked.task.updatedAt = new Date()
      await trx.flush()
      return { task: locked.task, changed: true }
    })
    if (recorded.changed) await emitUpdated(ctx, recorded.task)
    return { ok: true as const }
  },
}

registerCommand(withRequiredFeatures(startPackingTaskCommand, [['wms.manage_packing']]))
registerCommand(withRequiredFeatures(completePackingTaskCommand, [['wms.manage_packing']]))
registerCommand(linkPackingShipmentCommand)
registerCommand(packingShipmentLinksCommand)
registerCommand(recordPackingLinkBlockCommand)
