import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { conflict, CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { JsonValue } from '@open-mercato/shared/lib/json'
import type { EntityManager } from '@mikro-orm/postgresql'
import { E } from '#generated/entities.ids.generated'
import { PickTask, PickWave, Warehouse, type PickWaveStatus } from '../data/entities'
import { pickWaveCreateSchema, pickWaveUpdateSchema, type PickWaveCreateInput, type PickWaveUpdateInput } from '../data/validators'
import { withRequiredFeatures } from './featureGuard'
import { ensureOrganizationScope, ensureTenantScope, requireId } from './shared'

type PickWaveSnapshot = {
  id: string
  organizationId: string
  tenantId: string
  warehouseId: string
  name: string
  status: PickWaveStatus
  priority: number
  metadata: JsonValue | null
  createdAt: string
  updatedAt: string
}

type PickWaveUndoPayload = {
  before?: PickWaveSnapshot
  after?: PickWaveSnapshot
}

function resolveScope(ctx: CommandRuntimeContext) {
  return {
    tenantId: ctx.auth?.tenantId ?? null,
    organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
  }
}

function toJsonValue(value: Record<string, unknown> | null | undefined): JsonValue | null | undefined {
  if (value === undefined) return undefined
  return (value ?? null) as JsonValue | null
}

function rejectInvalidWaveStatus(): never {
  throw new CrudHttpError(422, { error: 'invalid_wave_status' })
}

async function loadWarehouse(em: EntityManager, ctx: CommandRuntimeContext, id: string) {
  const warehouse = await findOneWithDecryption(em, Warehouse, { id, deletedAt: null }, undefined, resolveScope(ctx))
  if (!warehouse) throw new CrudHttpError(404, { error: 'Warehouse not found.' })
  ensureTenantScope(ctx, warehouse.tenantId)
  ensureOrganizationScope(ctx, warehouse.organizationId)
  return warehouse
}

async function loadWave(em: EntityManager, ctx: CommandRuntimeContext, id: string) {
  const wave = await findOneWithDecryption(em, PickWave, { id, deletedAt: null }, undefined, resolveScope(ctx))
  if (!wave) throw new CrudHttpError(404, { error: 'Pick wave not found.' })
  ensureTenantScope(ctx, wave.tenantId)
  ensureOrganizationScope(ctx, wave.organizationId)
  return wave
}

function snapshotWave(record: PickWave): PickWaveSnapshot {
  return {
    id: record.id,
    organizationId: record.organizationId,
    tenantId: record.tenantId,
    warehouseId: typeof record.warehouse === 'string' ? record.warehouse : record.warehouse.id,
    name: record.name,
    status: record.status,
    priority: record.priority,
    metadata: (record.metadata ?? null) as JsonValue | null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  }
}

async function emitWaveSideEffects(
  ctx: CommandRuntimeContext,
  action: 'created' | 'updated' | 'deleted',
  wave: PickWave,
  origin: 'write' | 'undo' = 'write',
) {
  const options = {
    dataEngine: ctx.container.resolve('dataEngine') as DataEngine,
    action,
    entity: wave,
    identifiers: {
      id: wave.id,
      organizationId: wave.organizationId,
      tenantId: wave.tenantId,
    },
    indexer: { entityType: E.wms.pick_wave },
  }
  if (origin === 'undo') {
    await emitCrudUndoSideEffects(options)
    return
  }
  await emitCrudSideEffects(options)
}

async function buildCrudLog(
  ctx: CommandRuntimeContext,
  input: { tenantId?: string | null; organizationId?: string | null; id?: string | null } | undefined,
  resultId: string | null,
  actionKey: string,
  fallbackLabel: string,
) {
  const { translate } = await resolveTranslations()
  return {
    actionLabel: translate(actionKey, fallbackLabel),
    resourceKind: 'wms.pickWave',
    resourceId: resultId ?? input?.id ?? null,
    tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
    organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
  }
}

async function assertDraftHasNoTasks(em: EntityManager, ctx: CommandRuntimeContext, wave: PickWave) {
  if (wave.status !== 'draft') throw conflict('wave_delete_requires_draft')
  const tasks = await findWithDecryption(
    em,
    PickTask,
    { pickWave: wave.id, deletedAt: null },
    undefined,
    resolveScope(ctx),
  )
  if (tasks.length > 0) throw conflict('wave_delete_requires_draft')
}

async function restoreWave(em: EntityManager, before: PickWaveSnapshot): Promise<PickWave> {
  const scope = { tenantId: before.tenantId, organizationId: before.organizationId }
  const warehouse = await findOneWithDecryption(em, Warehouse, { id: before.warehouseId }, undefined, scope)
  if (!warehouse) throw conflict('Cannot undo pick wave: parent warehouse no longer exists.')
  let record = await findOneWithDecryption(em, PickWave, { id: before.id }, undefined, scope)
  if (!record) {
    record = em.create(PickWave, {
      id: before.id,
      organizationId: before.organizationId,
      tenantId: before.tenantId,
      warehouse,
      name: before.name,
      status: before.status,
      priority: before.priority,
      metadata: before.metadata,
      createdAt: new Date(before.createdAt),
      updatedAt: new Date(before.updatedAt),
    })
    em.persist(record)
  } else {
    record.warehouse = warehouse
    record.name = before.name
    record.status = before.status
    record.priority = before.priority
    record.metadata = before.metadata
    record.deletedAt = null
  }
  return record
}

const createPickWaveCommand: CommandHandler<PickWaveCreateInput, { waveId: string }> = {
  id: 'wms.pick-waves.create',
  async execute(rawInput, ctx) {
    const parsed = pickWaveCreateSchema.parse(rawInput ?? {})
    if (parsed.status !== undefined && parsed.status !== 'draft') rejectInvalidWaveStatus()
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const warehouse = await loadWarehouse(em, ctx, parsed.warehouseId)
    const wave = em.create(PickWave, {
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      warehouse,
      name: parsed.name,
      status: 'draft',
      priority: parsed.priority ?? 0,
      metadata: toJsonValue(parsed.metadata),
    })
    await em.persist(wave).flush()
    await emitWaveSideEffects(ctx, 'created', wave)
    return { waveId: wave.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return snapshotWave(await loadWave(em, ctx, result.waveId))
  },
  buildLog: async ({ input, result, ctx, snapshots }) => {
    const base = await buildCrudLog(ctx, input, result?.waveId ?? null, 'wms.audit.pickWave.create', 'Create pick wave')
    const after = snapshots?.after as PickWaveSnapshot | undefined
    return { ...base, snapshotAfter: after, payload: { undo: { after } satisfies PickWaveUndoPayload } }
  },
  undo: async ({ logEntry, ctx }) => {
    const after = extractUndoPayload<PickWaveUndoPayload>(logEntry)?.after
    if (!after) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await findOneWithDecryption(
      em,
      PickWave,
      { id: after.id },
      undefined,
      resolveScope(ctx),
    )
    if (!record) return
    ensureTenantScope(ctx, record.tenantId)
    ensureOrganizationScope(ctx, record.organizationId)
    record.deletedAt = new Date()
    await em.flush()
    await emitWaveSideEffects(ctx, 'deleted', record, 'undo')
  },
}

const updatePickWaveCommand: CommandHandler<PickWaveUpdateInput, { waveId: string }> = {
  id: 'wms.pick-waves.update',
  prepare: async (input, ctx) => {
    const id = requireId(input?.id, 'Pick wave')
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const before = await findOneWithDecryption(em, PickWave, { id, deletedAt: null }, undefined, resolveScope(ctx))
    return before ? { before: snapshotWave(before) } : {}
  },
  async execute(rawInput, ctx) {
    const parsed = pickWaveUpdateSchema.parse(rawInput ?? {})
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const wave = await loadWave(em, ctx, parsed.id)
    if (wave.status !== 'draft') throw conflict('wave_not_draft')
    if (parsed.status !== undefined && parsed.status !== 'draft') rejectInvalidWaveStatus()
    if (parsed.name !== undefined) wave.name = parsed.name
    if (parsed.priority !== undefined) wave.priority = parsed.priority
    if (parsed.metadata !== undefined) wave.metadata = toJsonValue(parsed.metadata)
    await em.flush()
    await emitWaveSideEffects(ctx, 'updated', wave)
    return { waveId: wave.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return snapshotWave(await loadWave(em, ctx, result.waveId))
  },
  buildLog: async ({ input, result, ctx, snapshots }) => {
    const base = await buildCrudLog(ctx, input, result?.waveId ?? null, 'wms.audit.pickWave.update', 'Update pick wave')
    const before = snapshots?.before as PickWaveSnapshot | undefined
    const after = snapshots?.after as PickWaveSnapshot | undefined
    return { ...base, snapshotBefore: before, snapshotAfter: after, payload: { undo: { before, after } satisfies PickWaveUndoPayload } }
  },
  undo: async ({ logEntry, ctx }) => {
    const before = extractUndoPayload<PickWaveUndoPayload>(logEntry)?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    const record = await restoreWave(em, before)
    await em.flush()
    await emitWaveSideEffects(ctx, 'updated', record, 'undo')
  },
}

const deletePickWaveCommand: CommandHandler<{ id?: string }, { waveId: string }> = {
  id: 'wms.pick-waves.delete',
  prepare: async (input, ctx) => {
    const id = requireId(input?.id, 'Pick wave')
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const before = await findOneWithDecryption(em, PickWave, { id, deletedAt: null }, undefined, resolveScope(ctx))
    return before ? { before: snapshotWave(before) } : {}
  },
  async execute(input, ctx) {
    const waveId = requireId(input?.id, 'Pick wave')
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const wave = await loadWave(em, ctx, waveId)
    await assertDraftHasNoTasks(em, ctx, wave)
    wave.deletedAt = new Date()
    await em.flush()
    await emitWaveSideEffects(ctx, 'deleted', wave)
    return { waveId: wave.id }
  },
  buildLog: async ({ input, result, ctx, snapshots }) => {
    const base = await buildCrudLog(ctx, input, result?.waveId ?? null, 'wms.audit.pickWave.delete', 'Delete pick wave')
    const before = snapshots?.before as PickWaveSnapshot | undefined
    return { ...base, snapshotBefore: before, payload: { undo: { before } satisfies PickWaveUndoPayload } }
  },
  undo: async ({ logEntry, ctx }) => {
    const before = extractUndoPayload<PickWaveUndoPayload>(logEntry)?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    const record = await restoreWave(em, before)
    await em.flush()
    await emitWaveSideEffects(ctx, 'created', record, 'undo')
  },
}

registerCommand(withRequiredFeatures(createPickWaveCommand, [['wms.manage_pick_waves']]))
registerCommand(withRequiredFeatures(updatePickWaveCommand, [['wms.manage_pick_waves']]))
registerCommand(withRequiredFeatures(deletePickWaveCommand, [['wms.manage_pick_waves']]))
