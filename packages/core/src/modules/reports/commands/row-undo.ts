import type { EntityManager } from '@mikro-orm/postgresql'
import type { EntityName } from '@mikro-orm/core'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { extractUndoPayload, type UndoPayload } from '@open-mercato/shared/lib/commands/undo'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import { requireTenant } from './shared'

/** Scalar columns of a reports row, JSON-safe (dates as ISO strings). */
export type RowSnapshot = Record<string, unknown> & { id: string; tenantId: string; organizationId: string }

type ScopedRow = { id: string; tenantId: string; organizationId: string }

type RowUndoOptions<T extends ScopedRow> = {
  entity: EntityName<T>
  resourceKind: string
  indexer: CrudIndexerConfig<T>
  events: CrudEventsConfig<T>
  /** Extra work after a restore (cache invalidation, materialisation refresh). */
  afterRestore?: (ctx: CommandRuntimeContext, row: T) => Promise<void>
}

type Handler<TInput, TResult> = Pick<CommandHandler<TInput, TResult>, 'prepare' | 'captureAfter' | 'buildLog' | 'undo'>

/**
 * Undo support for the plain reports rows (report, folder, folder share,
 * dashboard, schedule): the row's scalar columns are snapshotted before and
 * after the command and undo writes the earlier snapshot back.
 *
 * - create: undo soft-deletes the row (`deleted_at`), or removes it when the
 *   table has no `deleted_at` (folder shares)
 * - update / move: undo restores the before snapshot
 * - delete: undo restores the before snapshot (clears `deleted_at`, or
 *   re-inserts a hard-deleted row with its original id)
 *
 * These tables hold no encrypted columns (see `encryption.ts`), so the
 * snapshot is the stored row as is.
 */
export function createRowUndo<T extends ScopedRow>(options: RowUndoOptions<T>) {
  const fork = (ctx: CommandRuntimeContext) => (ctx.container.resolve('em') as EntityManager).fork()

  const scalarProps = (em: EntityManager) =>
    Object.values(em.getMetadata().get(options.entity as never).properties).filter(
      (prop) => prop.kind === 'scalar' && prop.persist !== false,
    )

  const isDateProp = (prop: { type?: unknown; runtimeType?: unknown }) =>
    prop.runtimeType === 'Date' || prop.type === 'Date' || prop.type === 'datetime' || String(prop.type).toLowerCase().includes('timestamp')

  const hasDeletedAt = (em: EntityManager) => scalarProps(em).some((prop) => prop.name === 'deletedAt')

  function toSnapshot(em: EntityManager, row: T): RowSnapshot {
    const out: Record<string, unknown> = {}
    for (const prop of scalarProps(em)) {
      const value = (row as Record<string, unknown>)[prop.name]
      out[prop.name] = value instanceof Date ? value.toISOString() : value === undefined ? null : value
    }
    return out as RowSnapshot
  }

  function fromSnapshot(em: EntityManager, snapshot: RowSnapshot): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (const prop of scalarProps(em)) {
      if (!(prop.name in snapshot)) continue
      const value = snapshot[prop.name]
      out[prop.name] = isDateProp(prop) && typeof value === 'string' ? new Date(value) : value
    }
    return out
  }

  async function snapshot(ctx: CommandRuntimeContext, id: string): Promise<RowSnapshot | null> {
    const { tenantId, organizationId } = requireTenant(ctx)
    const em = fork(ctx)
    const row = await em.findOne(options.entity, { id, tenantId, organizationId } as never)
    return row ? toSnapshot(em, row as T) : null
  }

  async function emitUndo(ctx: CommandRuntimeContext, action: 'created' | 'updated' | 'deleted', row: T) {
    await emitCrudUndoSideEffects({
      dataEngine: ctx.container.resolve('dataEngine') as DataEngine,
      action,
      entity: row,
      identifiers: { id: row.id, organizationId: row.organizationId, tenantId: row.tenantId },
      indexer: options.indexer,
      events: options.events,
    })
    if (options.afterRestore) await options.afterRestore(ctx, row)
  }

  /** Remove the row created by the command being undone. */
  async function removeRow(ctx: CommandRuntimeContext, id: string): Promise<void> {
    const { tenantId, organizationId } = requireTenant(ctx)
    const em = fork(ctx)
    const row = (await em.findOne(options.entity, { id, tenantId, organizationId } as never)) as T | null
    if (!row) return
    if (hasDeletedAt(em)) {
      const record = row as unknown as { deletedAt?: Date | null; updatedAt?: Date | null }
      if (record.deletedAt) return
      record.deletedAt = new Date()
      record.updatedAt = new Date()
      await em.flush()
    } else {
      em.remove(row)
      await em.flush()
    }
    await emitUndo(ctx, 'deleted', row)
  }

  /** Write a snapshot back; re-inserts the row (same id) when it was hard-deleted. */
  async function restoreRow(ctx: CommandRuntimeContext, before: RowSnapshot): Promise<void> {
    const { tenantId, organizationId } = requireTenant(ctx)
    if (before.tenantId !== tenantId || before.organizationId !== organizationId) return
    const em = fork(ctx)
    const values = fromSnapshot(em, before)
    let row = (await em.findOne(options.entity, { id: before.id, tenantId, organizationId } as never)) as T | null
    const created = !row
    if (row) em.assign(row, values as never)
    else {
      row = em.create(options.entity, values as never) as T
      em.persist(row)
    }
    const record = row as unknown as { updatedAt?: Date | null }
    if ('updatedAt' in values) record.updatedAt = new Date()
    await em.flush()
    await emitUndo(ctx, created ? 'created' : 'updated', row)
  }

  type Undo = UndoPayload<RowSnapshot>

  const logBase = (label: string, resourceId: string, before: RowSnapshot | null, after: RowSnapshot | null) => ({
    actionLabel: label,
    resourceKind: options.resourceKind,
    resourceId,
    tenantId: before?.tenantId ?? after?.tenantId,
    organizationId: before?.organizationId ?? after?.organizationId,
    snapshotBefore: before,
    snapshotAfter: after,
    payload: { undo: { before, after } satisfies Undo },
  })

  const readSnapshots = (snapshots: { before?: unknown; after?: unknown }) => ({
    before: (snapshots.before as RowSnapshot | null | undefined) ?? null,
    after: (snapshots.after as RowSnapshot | null | undefined) ?? null,
  })

  return {
    snapshot,
    /** Create command: `resultId` reads the new row id from the result. */
    forCreate<TInput, TResult>(label: string, resultId: (result: TResult) => string): Handler<TInput, TResult> {
      return {
        captureAfter: async (_input, result, ctx) => snapshot(ctx, resultId(result)),
        buildLog: async ({ result, snapshots }) => {
          const { after } = readSnapshots(snapshots)
          return logBase(label, resultId(result), null, after)
        },
        undo: async ({ logEntry, ctx }) => {
          const payload = extractUndoPayload<Undo>(logEntry)
          const id = payload?.after?.id ?? (logEntry as { resourceId?: string | null }).resourceId
          if (id) await removeRow(ctx, id)
        },
      }
    },
    /** Update, move or delete command: `inputId` reads the row id from the raw input. */
    forChange<TInput, TResult>(label: string, inputId: (input: TInput) => string | undefined, resultId: (result: TResult) => string): Handler<TInput, TResult> {
      return {
        prepare: async (input, ctx) => {
          const id = inputId(input)
          const before = id ? await snapshot(ctx, id) : null
          return before ? { before } : {}
        },
        captureAfter: async (_input, result, ctx) => snapshot(ctx, resultId(result)),
        buildLog: async ({ result, snapshots }) => {
          const { before, after } = readSnapshots(snapshots)
          return logBase(label, resultId(result), before, after)
        },
        undo: async ({ logEntry, ctx }) => {
          const payload = extractUndoPayload<Undo>(logEntry)
          if (payload?.before) await restoreRow(ctx, payload.before)
        },
      }
    },
  }
}

/** Reads `id` from a raw command input without trusting its shape. */
export function rawInputId(input: unknown): string | undefined {
  const id = (input as { id?: unknown } | null)?.id
  return typeof id === 'string' ? id : undefined
}
