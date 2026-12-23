import { translationEditorVersion } from '../../lib/editor-version'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

const registerCommand = jest.fn()

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('../../events', () => ({
  emitTranslationsEvent: jest.fn().mockResolvedValue(undefined),
}))

const mockDropCache = jest.fn().mockResolvedValue(undefined)
const mockDeleteByTags = jest.fn().mockResolvedValue(1)
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  invalidateTranslationOverlayCache: mockDropCache,
  resolveCrudCache: () => ({ deleteByTags: mockDeleteByTags }),
}))

const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
  reportTelemetryError: (...args: unknown[]) => mockReportError(...args),
}))

type Translations = Record<string, Record<string, string | null>>
type Row = {
  id: string
  entity_type: string
  entity_id: string
  organization_id: string | null
  tenant_id: string
  translations: Translations
  created_at: string
  updated_at: string
}
type OutboxRow = {
  id: string
  entity_type: string
  entity_id: string
  organization_id: string | null
  tenant_id: string | null
  event_id: 'translations.translation.updated' | 'translations.translation.deleted'
  dispatch_token: string
  attempts: number
  last_error: string | null
  next_attempt_at: Date
  created_at: Date
  updated_at: Date
}
type Where = { column: string; operator: string; value: unknown }

const KEY = {
  entityType: 'catalog:catalog_product',
  entityId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
  tenantId: '33333333-3333-4333-8333-333333333333',
}

class FakeDb {
  rows: Row[] = []
  outboxRows: OutboxRow[] = []
  nextId = 1
  nextClockMs = Date.UTC(2026, 11, 16, 12, 0, 0)
  lockedReads = 0
  failNextInsertWithUniqueViolation = false
  nextCommitError: Error | null = null

  private tickDate(): Date {
    this.nextClockMs += 1
    return new Date(this.nextClockMs)
  }

  private resolveValue(value: unknown, asDate = false): unknown {
    const node = (value as { toOperationNode?: () => { parameters?: Array<{ value?: unknown }> } } | null)?.toOperationNode?.()
    if (!node) return value
    const parameter = node.parameters?.[0]?.value
    if (typeof parameter === 'string') return JSON.parse(parameter)
    const now = this.tickDate()
    return asDate ? now : now.toISOString()
  }

  selectFrom(table: string) {
    return this.query('select', table)
  }

  updateTable(table: string) {
    return this.query('update', table)
  }

  insertInto(table: string) {
    return this.query('insert', table)
  }

  deleteFrom(table: string) {
    return this.query('delete', table)
  }

  transaction() {
    return {
      execute: async <T>(callback: (trx: FakeDb) => Promise<T>) => {
        const beforeRows = structuredClone(this.rows)
        const beforeOutbox = structuredClone(this.outboxRows)
        try {
          const result = await callback(this)
          if (this.nextCommitError) {
            const error = this.nextCommitError
            this.nextCommitError = null
            throw error
          }
          return result
        } catch (error) {
          this.rows = beforeRows
          this.outboxRows = beforeOutbox
          throw error
        }
      },
    }
  }

  private query(kind: 'select' | 'update' | 'insert' | 'delete', table: string) {
    const db = this
    const isOutbox = table === 'entity_translation_reindex_outbox'
    const wheres: Where[] = []
    let patch: Record<string, unknown> = {}
    let conflictUpdate: Record<string, unknown> | null = null
    let columns: string[] | null = null
    let returningColumns: string[] | null = null
    let returnDeletedRow = false
    let rowLimit: number | null = null

    const getTable = (): Array<Record<string, unknown>> => (
      isOutbox ? db.outboxRows as unknown as Array<Record<string, unknown>> : db.rows as unknown as Array<Record<string, unknown>>
    )
    const setTable = (next: Array<Record<string, unknown>>) => {
      if (isOutbox) db.outboxRows = next as unknown as OutboxRow[]
      else db.rows = next as unknown as Row[]
    }

    const equalsValue = (left: unknown, right: unknown): boolean => {
      if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime()
      if (left instanceof Date && typeof right === 'string') return left.toISOString() === right
      if (typeof left === 'string' && right instanceof Date) return left === right.toISOString()
      return left === right
    }

    const matches = (row: Record<string, unknown>) => wheres.every((where) => {
      const actual = row[where.column]
      if (where.operator === '=') return equalsValue(actual, where.value)
      if (where.operator === 'is') return actual === where.value
      if (where.operator === 'in') return Array.isArray(where.value) && where.value.some((v) => equalsValue(actual, v))
      if (where.operator === '<=') {
        const leftMs = actual instanceof Date ? actual.getTime() : Date.parse(String(actual))
        const rightMs = where.value instanceof Date ? where.value.getTime() : Date.parse(String(where.value))
        return leftMs <= rightMs
      }
      if (where.operator === '<') {
        return Number(actual) < Number(where.value)
      }
      return true
    })

    const project = (row: Record<string, unknown>, selected: string[] | null) => {
      if (!selected) return { ...row }
      return Object.fromEntries(selected.map((column) => [column, row[column]]))
    }

    const run = async (single: boolean): Promise<any> => {
      if (kind === 'select') {
        let found = getTable().filter(matches)
        if (isOutbox) {
          found = [...found].sort((a, b) => {
            const aTime = (a.next_attempt_at as Date).getTime()
            const bTime = (b.next_attempt_at as Date).getTime()
            if (aTime !== bTime) return aTime - bTime
            return String(a.id).localeCompare(String(b.id))
          })
        }
        if (rowLimit !== null) found = found.slice(0, rowLimit)
        if (single) {
          const row = found[0]
          return row ? project(row, columns) : undefined
        }
        return found.map((row) => project(row, columns))
      }

      if (kind === 'update') {
        const targets = getTable().filter(matches)
        for (const row of targets) {
          for (const [column, value] of Object.entries(patch)) {
            row[column] = db.resolveValue(value, isOutbox)
          }
        }
        if (returningColumns) {
          const projected = targets.map((row) => project(row, returningColumns))
          return single ? projected[0] : projected
        }
        return single ? { numUpdatedRows: BigInt(targets.length) } : [{ numUpdatedRows: BigInt(targets.length) }]
      }

      if (kind === 'delete') {
        const deleted = getTable().find(matches)
        setTable(getTable().filter((row) => !matches(row)))
        if (returnDeletedRow) return single ? deleted : (deleted ? [deleted] : [])
        return single
          ? { numDeletedRows: BigInt(Number(Boolean(deleted))) }
          : [{ numDeletedRows: BigInt(Number(Boolean(deleted))) }]
      }

      // insert
      if (!isOutbox && db.failNextInsertWithUniqueViolation) {
        db.failNextInsertWithUniqueViolation = false
        throw Object.assign(new Error('duplicate key value violates unique constraint'), {
          code: '23505',
          constraint: 'entity_translations_scope_uq',
        })
      }

      if (isOutbox && conflictUpdate) {
        const existing = db.outboxRows.find((row) => (
          row.entity_type === patch.entity_type
          && row.entity_id === patch.entity_id
          && (row.organization_id ?? null) === (patch.organization_id ?? null)
          && (row.tenant_id ?? null) === (patch.tenant_id ?? null)
        ))
        if (existing) {
          for (const [column, value] of Object.entries(conflictUpdate)) {
            (existing as Record<string, unknown>)[column] = db.resolveValue(value, true)
          }
          const projected = project(existing as unknown as Record<string, unknown>, returningColumns)
          return single ? projected : [projected]
        }
      }

      const inserted: Record<string, unknown> = { id: `${isOutbox ? 'outbox' : 'row'}-${db.nextId++}` }
      for (const [column, value] of Object.entries(patch)) {
        inserted[column] = db.resolveValue(value, isOutbox)
      }
      getTable().push(inserted)
      if (returningColumns) {
        const projected = project(inserted, returningColumns)
        return single ? projected : [projected]
      }
      return undefined
    }

    const builder: any = {
      selectAll() { return builder },
      returningAll() { returnDeletedRow = true; return builder },
      returning(selected: string[]) { returningColumns = selected; return builder },
      select(selected: string[]) { columns = selected; return builder },
      forUpdate() { db.lockedReads += 1; return builder },
      skipLocked() { return builder },
      orderBy() { return builder },
      limit(count: number) { rowLimit = count; return builder },
      where(...args: unknown[]) {
        if (args.length === 3) {
          wheres.push({ column: String(args[0]), operator: String(args[1]), value: args[2] })
        }
        return builder
      },
      set(values: Record<string, unknown>) { patch = values; return builder },
      values(values: Record<string, unknown>) { patch = values; return builder },
      onConflict(callback: (oc: any) => any) {
        const oc = {
          expression: () => oc,
          columns: () => oc,
          doUpdateSet: (values: Record<string, unknown>) => {
            conflictUpdate = values
            return oc
          },
        }
        callback(oc)
        return builder
      },
      async executeTakeFirst() {
        return run(true)
      },
      async executeTakeFirstOrThrow() {
        const result = await run(true)
        if (result === undefined) throw new Error('no result')
        return result
      },
      async execute() {
        return run(false)
      },
    }
    return builder
  }
}

type EditorInput = { editorVersion?: string; editableFields?: string[] }
type SaveHandler = CommandHandler<typeof KEY & EditorInput & { translations: Translations }, { rowId: string }>
type DeleteHandler = CommandHandler<typeof KEY & EditorInput, { deleted: boolean }>
type LogEntry = Record<string, unknown>

function loadHandlers(): {
  save: SaveHandler
  remove: DeleteHandler
  emit: jest.Mock
  reconcileOutbox: typeof import('../../lib/reindex-outbox').reconcileTranslationReindexOutbox
  dispatchOutbox: typeof import('../../lib/reindex-outbox').dispatchTranslationReindexIntent
} {
  let save: SaveHandler | undefined
  let remove: DeleteHandler | undefined
  let emit: jest.Mock | undefined
  let reconcileOutbox: typeof import('../../lib/reindex-outbox').reconcileTranslationReindexOutbox | undefined
  let dispatchOutbox: typeof import('../../lib/reindex-outbox').dispatchTranslationReindexIntent | undefined
  jest.isolateModules(() => {
    require('../translations')
    emit = require('../../events').emitTranslationsEvent
    const outboxModule = require('../../lib/reindex-outbox')
    reconcileOutbox = outboxModule.reconcileTranslationReindexOutbox
    dispatchOutbox = outboxModule.dispatchTranslationReindexIntent
    save = registerCommand.mock.calls.find(([handler]) => handler.id === 'translations.translation.save')?.[0]
    remove = registerCommand.mock.calls.find(([handler]) => handler.id === 'translations.translation.delete')?.[0]
  })
  if (!save || !remove || !emit || !reconcileOutbox || !dispatchOutbox) {
    throw new Error('translation commands were not registered')
  }
  return { save, remove, emit, reconcileOutbox, dispatchOutbox }
}

function makeCtx(db: FakeDb): CommandRuntimeContext {
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return { getKysely: () => db }
        throw new Error(`unexpected resolve(${name})`)
      },
    },
    auth: null,
    organizationScope: null,
    selectedOrganizationId: KEY.organizationId,
    organizationIds: [KEY.organizationId],
  } as unknown as CommandRuntimeContext
}

async function runSave(handler: SaveHandler, ctx: CommandRuntimeContext, translations: Translations): Promise<LogEntry> {
  const input = { ...KEY, translations }
  const prepared = await handler.prepare!(input, ctx)
  const result = await handler.execute(input, ctx)
  const after = await handler.captureAfter!(input, result, ctx)
  const log = await handler.buildLog!({ input, result, ctx, snapshots: { before: prepared?.before, after } } as never)
  return JSON.parse(JSON.stringify(log)) as LogEntry
}

async function runSaveWithLaterSaveBeforeCapture(
  handler: SaveHandler,
  ctx: CommandRuntimeContext,
  translations: Translations,
  laterTranslations: Translations,
): Promise<LogEntry> {
  const input = { ...KEY, translations }
  const prepared = await handler.prepare!(input, ctx)
  const result = await handler.execute(input, ctx)
  await runSave(handler, ctx, laterTranslations)
  const after = await handler.captureAfter!(input, result, ctx)
  const log = await handler.buildLog!({ input, result, ctx, snapshots: { before: prepared?.before, after } } as never)
  return JSON.parse(JSON.stringify(log)) as LogEntry
}

async function runDelete(handler: DeleteHandler, ctx: CommandRuntimeContext): Promise<LogEntry> {
  const prepared = await handler.prepare!(KEY, ctx)
  const result = await handler.execute(KEY, ctx)
  const log = await handler.buildLog!({ input: KEY, result, ctx, snapshots: { before: prepared?.before } } as never)
  return JSON.parse(JSON.stringify(log)) as LogEntry
}

function undo(handler: SaveHandler | DeleteHandler, ctx: CommandRuntimeContext, logEntry: LogEntry) {
  return handler.undo!({ input: {} as never, ctx, logEntry: logEntry as never })
}

function insertRow(db: FakeDb, translations: Translations): void {
  db.rows.push({
    id: `row-${db.nextId++}`,
    entity_type: KEY.entityType,
    entity_id: KEY.entityId,
    organization_id: KEY.organizationId,
    tenant_id: KEY.tenantId,
    translations,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  })
}

const conflict = expect.objectContaining({
  status: 409,
  body: expect.objectContaining({ code: 'translations.errors.undoConflict' }),
})

describe('translations undo refuses to overwrite later changes', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.resetModules()
  })

  it('clears cached field definitions on save, undo and delete of a field translation', async () => {
    const { save, remove } = loadHandlers()
    const ctx = makeCtx(new FakeDb())
    const target = { ...KEY, entityType: 'entities:custom_field_def', entityId: 'customers:customer_person_profile:nickname' }
    const definitionTag = `entities:definitions:${KEY.tenantId}:entity:customers:customer_person_profile`
    const input = { ...target, translations: { pl: { label: 'Pseudonim' } } }

    const result = await save.execute(input, ctx)
    expect(mockDeleteByTags).toHaveBeenLastCalledWith(expect.arrayContaining([definitionTag]))

    const after = await save.captureAfter!(input, result, ctx)
    const log = await save.buildLog!({ input, result, ctx, snapshots: { after } } as never)
    await undo(save, ctx, JSON.parse(JSON.stringify(log)))
    expect(mockDeleteByTags).toHaveBeenCalledTimes(2)

    await remove.execute(target, ctx)
    expect(mockDeleteByTags).toHaveBeenCalledTimes(3)
  })

  it('leaves field definitions cached when another record type is translated', async () => {
    const { save } = loadHandlers()
    await runSave(save, makeCtx(new FakeDb()), { de: { title: 'Schuh' } })
    expect(mockDeleteByTags).not.toHaveBeenCalled()
  })

  it('returns an editor conflict if another first save wins the scoped unique constraint race', async () => {
    const { save } = loadHandlers()
    const db = new FakeDb()
    db.failNextInsertWithUniqueViolation = true
    await expect(save.execute({ ...KEY, translations: { en: { title: 'Draft' } },
      editorVersion: 'absent', editableFields: ['title'] }, makeCtx(db))).rejects.toMatchObject({
      status: 409, body: { code: 'translation_editor_conflict' },
    })
    expect(db.outboxRows).toHaveLength(0)
  })

  it('preserves hidden fields when all visible fields are removed and refuses stale saves and deletes', async () => {
    const { save, remove } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    insertRow(db, { en: { title: 'Original', hidden: null }, de: { title: 'Schuh' } })
    const editor = { ...KEY, editorVersion: translationEditorVersion(db.rows[0]), editableFields: ['title'] }
    await expect(remove.execute(editor, ctx)).rejects.toMatchObject({ status: 409 })
    await save.execute({ ...editor, translations: {} }, ctx)
    expect(db.rows[0].translations).toEqual({ en: { hidden: null } })
    await expect(save.execute({ ...editor, translations: { en: { title: 'Stale' } } }, ctx)).rejects.toMatchObject({ status: 409 })
    await expect(remove.execute(editor, ctx)).rejects.toMatchObject({ status: 409 })
    expect(db.rows[0].translations).toEqual({ en: { hidden: null } })
  })

  it('lets a valid edit overwrite a legacy non-string value and ignores malformed locale entries', async () => {
    const { save } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    insertRow(db, {
      en: { title: { legacy: 1 }, secret: 'keep' },
      de: null,
    } as unknown as Translations)
    const editor = { ...KEY, editorVersion: translationEditorVersion(db.rows[0]), editableFields: ['title'] }
    await save.execute({ ...editor, translations: { en: { title: 'Fixed title' } } }, ctx)
    expect(db.rows[0].translations).toEqual({ en: { title: 'Fixed title', secret: 'keep' } })
  })

  it('restores the previous translations when nothing changed after the save', async () => {
    const { save } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    await runSave(save, ctx, { en: { name: 'Shoe' } })
    const updateLog = await runSave(save, ctx, { en: { name: 'Sneaker' } })

    await undo(save, ctx, updateLog)

    expect(db.rows).toHaveLength(1)
    expect(db.rows[0].translations).toEqual({ en: { name: 'Shoe' } })
    expect(db.lockedReads).toBeGreaterThan(0)
  })

  it('restores the row the save actually replaced when another save ran after prepare', async () => {
    const { save } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    const intervening = { en: { name: 'Intervening save' } }
    await runSave(save, ctx, { en: { name: 'Original' } })
    const input = { ...KEY, translations: { en: { name: 'Final save' } } }
    const prepared = await save.prepare!(input, ctx)
    await runSave(save, ctx, intervening)

    const result = await save.execute(input, ctx)
    const after = await save.captureAfter!(input, result, ctx)
    const log = await save.buildLog!({ input, result, ctx, snapshots: { before: prepared?.before, after } } as never)
    await undo(save, ctx, log as LogEntry)

    expect(db.rows[0].translations).toEqual(intervening)
  })

  it('restores the row the delete actually removed when another save ran after prepare', async () => {
    const { save, remove } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    const intervening = { en: { name: 'Intervening save' } }
    await runSave(save, ctx, { en: { name: 'Original' } })
    const prepared = await remove.prepare!(KEY, ctx)
    await runSave(save, ctx, intervening)

    const result = await remove.execute(KEY, ctx)
    const log = await remove.buildLog!({ input: KEY, result, ctx, snapshots: { before: prepared?.before } } as never)
    await undo(remove, ctx, log as LogEntry)

    expect(db.rows[0].translations).toEqual(intervening)
  })

  it('refuses to undo an update after another operator saved the record', async () => {
    const { save } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    await runSave(save, ctx, { en: { name: 'Shoe' } })
    const updateLog = await runSave(save, ctx, { en: { name: 'Sneaker' } })
    await runSave(save, ctx, { en: { name: 'Sneaker' }, fr: { name: 'Baskets' } })

    await expect(undo(save, ctx, updateLog)).rejects.toEqual(conflict)

    expect(db.rows[0].translations).toEqual({ en: { name: 'Sneaker' }, fr: { name: 'Baskets' } })
  })

  it('refuses to undo an update when another save committed before its after snapshot was taken', async () => {
    const { save } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    await runSave(save, ctx, { en: { name: 'Shoe' } })
    const newer = { en: { name: 'Sneaker' }, fr: { name: 'Baskets' } }
    const updateLog = await runSaveWithLaterSaveBeforeCapture(save, ctx, { en: { name: 'Sneaker' } }, newer)

    await expect(undo(save, ctx, updateLog)).rejects.toEqual(conflict)

    expect(db.rows[0].translations).toEqual(newer)
  })

  it('refuses to undo a create when another save committed before its after snapshot was taken', async () => {
    const { save } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    const newer = { en: { name: 'Shoe' }, de: { name: 'Schuh' } }
    const createLog = await runSaveWithLaterSaveBeforeCapture(save, ctx, { en: { name: 'Shoe' } }, newer)

    await expect(undo(save, ctx, createLog)).rejects.toEqual(conflict)

    expect(db.rows).toHaveLength(1)
    expect(db.rows[0].translations).toEqual(newer)
  })

  it('refuses to undo an update after another operator deleted the record', async () => {
    const { save, remove } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    await runSave(save, ctx, { en: { name: 'Shoe' } })
    const updateLog = await runSave(save, ctx, { en: { name: 'Sneaker' } })
    await runDelete(remove, ctx)

    await expect(undo(save, ctx, updateLog)).rejects.toEqual(conflict)

    expect(db.rows).toHaveLength(0)
  })

  it('refuses to undo a create after another operator saved the record', async () => {
    const { save } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    const createLog = await runSave(save, ctx, { en: { name: 'Shoe' } })
    await runSave(save, ctx, { en: { name: 'Shoe' }, de: { name: 'Schuh' } })

    await expect(undo(save, ctx, createLog)).rejects.toEqual(conflict)

    expect(db.rows).toHaveLength(1)
    expect(db.rows[0].translations).toEqual({ en: { name: 'Shoe' }, de: { name: 'Schuh' } })
  })

  it('removes the record when undoing an unchanged create', async () => {
    const { save } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    const createLog = await runSave(save, ctx, { en: { name: 'Shoe' } })

    await undo(save, ctx, createLog)

    expect(db.rows).toHaveLength(0)
  })

  it('refuses to undo a delete when different translations exist again', async () => {
    const { save, remove } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    await runSave(save, ctx, { en: { name: 'Shoe' } })
    const deleteLog = await runDelete(remove, ctx)
    insertRow(db, { de: { name: 'Schuh' } })

    await expect(undo(remove, ctx, deleteLog)).rejects.toEqual(conflict)

    expect(db.rows).toHaveLength(1)
    expect(db.rows[0].translations).toEqual({ de: { name: 'Schuh' } })
  })

  it('accepts a delete undo when the same translations already exist again', async () => {
    const { save, remove } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    await runSave(save, ctx, { en: { name: 'Shoe' }, de: { name: 'Schuh' } })
    const deleteLog = await runDelete(remove, ctx)
    insertRow(db, { de: { name: 'Schuh' }, en: { name: 'Shoe' } })

    await expect(undo(remove, ctx, deleteLog)).resolves.toBeUndefined()

    expect(db.rows).toHaveLength(1)
  })

  it('restores a deleted record when nothing replaced it', async () => {
    const { save, remove } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    await runSave(save, ctx, { en: { name: 'Shoe' } })
    const deleteLog = await runDelete(remove, ctx)

    await undo(remove, ctx, deleteLog)

    expect(db.rows).toHaveLength(1)
    expect(db.rows[0].translations).toEqual({ en: { name: 'Shoe' } })
  })

  it('keeps a single operator undo chain working through a delete undo', async () => {
    const { save, remove } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    await runSave(save, ctx, { en: { name: 'Shoe' } })
    const updateLog = await runSave(save, ctx, { en: { name: 'Sneaker' } })
    const deleteLog = await runDelete(remove, ctx)

    await undo(remove, ctx, deleteLog)
    await undo(save, ctx, updateLog)

    expect(db.rows).toHaveLength(1)
    expect(db.rows[0].translations).toEqual({ en: { name: 'Shoe' } })
  })

  it('keeps a create undo working after its delete was undone', async () => {
    const { save, remove } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    const createLog = await runSave(save, ctx, { en: { name: 'Shoe' } })
    const createdId = db.rows[0].id
    const deleteLog = await runDelete(remove, ctx)

    await undo(remove, ctx, deleteLog)
    expect(db.rows.map((row) => row.id)).toEqual([createdId])
    await undo(save, ctx, createLog)

    expect(db.rows).toHaveLength(0)
  })

  it('maps a concurrent re-create during delete undo to a conflict', async () => {
    const { save, remove } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    await runSave(save, ctx, { en: { name: 'Shoe' } })
    const deleteLog = await runDelete(remove, ctx)
    db.failNextInsertWithUniqueViolation = true

    await expect(undo(remove, ctx, deleteLog)).rejects.toEqual(conflict)
  })
})

describe('translations undo emits reindex events and persists outbox recovery', () => {
  const eventPayload = {
    entityType: KEY.entityType,
    entityId: KEY.entityId,
    organizationId: KEY.organizationId,
    tenantId: KEY.tenantId,
  }
  const eventOptions = { persistent: true, tenantId: KEY.tenantId, organizationId: KEY.organizationId }

  beforeEach(() => {
    jest.clearAllMocks()
    jest.resetModules()
  })

  it('emits an updated event and clears the outbox when undoing an update restores previous translations', async () => {
    const { save, emit } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    await runSave(save, ctx, { en: { name: 'Shoe' } })
    const updateLog = await runSave(save, ctx, { en: { name: 'Sneaker' } })
    emit.mockClear()
    mockDropCache.mockClear()

    await undo(save, ctx, updateLog)

    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith('translations.translation.updated', eventPayload, eventOptions)
    expect(db.outboxRows).toHaveLength(0)
  })

  it('emits a deleted event and clears the outbox when undoing a create removes translations', async () => {
    const { save, emit } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    const createLog = await runSave(save, ctx, { en: { name: 'Shoe' } })
    emit.mockClear()
    mockDropCache.mockClear()

    await undo(save, ctx, createLog)

    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith('translations.translation.deleted', eventPayload, eventOptions)
    expect(db.outboxRows).toHaveLength(0)
  })

  it('emits an updated event and clears the outbox when undoing a delete restores translations', async () => {
    const { save, remove, emit } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    await runSave(save, ctx, { en: { name: 'Shoe' } })
    const deleteLog = await runDelete(remove, ctx)
    emit.mockClear()
    mockDropCache.mockClear()

    await undo(remove, ctx, deleteLog)

    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith('translations.translation.updated', eventPayload, eventOptions)
    expect(db.outboxRows).toHaveLength(0)
  })

  it('does not write an outbox row or emit when a delete undo finds the same translations already restored', async () => {
    const { save, remove, emit } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    await runSave(save, ctx, { en: { name: 'Shoe' } })
    const deleteLog = await runDelete(remove, ctx)
    insertRow(db, { en: { name: 'Shoe' } })
    emit.mockClear()
    mockDropCache.mockClear()

    await undo(remove, ctx, deleteLog)

    expect(emit).not.toHaveBeenCalled()
    expect(mockDropCache).not.toHaveBeenCalled()
    expect(db.outboxRows).toHaveLength(0)
  })

  it('does not write an outbox row or emit when a save undo is refused as a conflict', async () => {
    const { save, emit } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    await runSave(save, ctx, { en: { name: 'Shoe' } })
    const updateLog = await runSave(save, ctx, { en: { name: 'Sneaker' } })
    await runSave(save, ctx, { en: { name: 'Trainer' } })
    emit.mockClear()
    mockDropCache.mockClear()

    await expect(undo(save, ctx, updateLog)).rejects.toEqual(conflict)

    expect(emit).not.toHaveBeenCalled()
    expect(mockDropCache).not.toHaveBeenCalled()
    expect(db.outboxRows).toHaveLength(0)
  })

  it.each([
    ['save', 'translations.translation.updated'],
    ['delete', 'translations.translation.updated'],
  ] as const)('keeps outbox row with backoff on failed %s undo enqueue and drains it once the queue recovers', async (kind, eventId) => {
    const { save, remove, emit, reconcileOutbox } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    await runSave(save, ctx, { en: { name: 'Shoe' } })
    const log = kind === 'save'
      ? await runSave(save, ctx, { en: { name: 'Sneaker' } })
      : await runDelete(remove, ctx)
    const enqueueError = new Error('queue unavailable')
    emit.mockClear()
    mockDropCache.mockClear()
    emit.mockRejectedValueOnce(enqueueError)

    await expect(undo(kind === 'save' ? save : remove, ctx, log)).resolves.toBeUndefined()

    expect(db.rows[0].translations).toEqual({ en: { name: 'Shoe' } })
    expect(mockReportError).toHaveBeenCalledTimes(1)
    expect(mockReportError).toHaveBeenCalledWith(enqueueError, expect.objectContaining({
      module: 'translations',
      code: 'translations.reindex_event_enqueue_failed',
      attributes: expect.objectContaining({ eventId, ...eventPayload }),
    }))
    expect(db.outboxRows).toHaveLength(1)
    expect(db.outboxRows[0]).toMatchObject({
      entity_type: KEY.entityType,
      entity_id: KEY.entityId,
      organization_id: KEY.organizationId,
      tenant_id: KEY.tenantId,
      event_id: eventId,
      attempts: 1,
      last_error: 'queue unavailable',
    })

    // Before backoff elapses, sweeper leaves the row untouched.
    const em = { getKysely: () => db } as unknown as EntityManager
    const beforeDue = new Date(db.outboxRows[0].next_attempt_at.getTime() - 1000)
    expect(await reconcileOutbox(em, { tenantId: KEY.tenantId, now: beforeDue })).toEqual({
      processed: 0,
      succeeded: 0,
      failed: 0,
    })
    expect(db.outboxRows).toHaveLength(1)

    // Once due and emit recovers, sweeper dispatches with trusted scope and removes the row.
    emit.mockClear()
    const atDue = new Date(db.outboxRows[0].next_attempt_at.getTime() + 1000)
    expect(await reconcileOutbox(em, { tenantId: KEY.tenantId, now: atDue })).toEqual({
      processed: 1,
      succeeded: 1,
      failed: 0,
    })
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith(eventId, eventPayload, eventOptions)
    expect(db.outboxRows).toHaveLength(0)
  })

  it('preserves a newer mutation outbox row via CAS dispatch_token guard when an older dispatch completes', async () => {
    const { save, emit, dispatchOutbox } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    emit.mockRejectedValueOnce(new Error('transient outage'))
    await runSave(save, ctx, { en: { name: 'First' } })
    expect(db.outboxRows).toHaveLength(1)
    const staleIntent = {
      id: db.outboxRows[0].id,
      entityType: KEY.entityType,
      entityId: KEY.entityId,
      organizationId: KEY.organizationId,
      tenantId: KEY.tenantId,
      eventId: 'translations.translation.updated' as const,
      dispatchToken: db.outboxRows[0].dispatch_token,
      attempts: db.outboxRows[0].attempts,
      updatedAt: db.outboxRows[0].updated_at,
    }

    // Newer mutation overwrites the coalesced outbox row and fails its enqueue too.
    emit.mockRejectedValueOnce(new Error('still unavailable'))
    await runSave(save, ctx, { en: { name: 'Second' } })
    expect(db.outboxRows).toHaveLength(1)
    const newerDispatchToken = db.outboxRows[0].dispatch_token
    expect(newerDispatchToken).not.toBe(staleIntent.dispatchToken)

    // Now the older dispatch succeeds, but its CAS delete must NOT remove the newer outbox row.
    emit.mockResolvedValueOnce(undefined)
    await expect(dispatchOutbox(db as never, staleIntent)).resolves.toBe(true)
    expect(db.outboxRows).toHaveLength(1)
    expect(db.outboxRows[0].dispatch_token).toBe(newerDispatchToken)
  })

  it('refuses unscoped reconcileTranslationReindexOutbox unless allowAllTenants is explicitly set', async () => {
    const { reconcileOutbox } = loadHandlers()
    const db = new FakeDb()
    const em = { getKysely: () => db } as unknown as EntityManager
    await expect(reconcileOutbox(em, {})).rejects.toThrow('requires tenantId or explicit allowAllTenants')
    await expect(reconcileOutbox(em, { allowAllTenants: true })).resolves.toEqual({
      processed: 0,
      succeeded: 0,
      failed: 0,
    })
  })

  it('dead-letters rows that reach the maximum retry attempts cap so they do not starve fresh rows', async () => {
    const { save, emit, reconcileOutbox } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    emit.mockRejectedValueOnce(new Error('permanent failure'))
    await runSave(save, ctx, { en: { name: 'Poisoned' } })
    expect(db.outboxRows).toHaveLength(1)
    db.outboxRows[0].attempts = 19
    db.outboxRows[0].next_attempt_at = new Date(Date.now() - 10_000)

    const em = { getKysely: () => db } as unknown as EntityManager
    mockReportError.mockClear()
    emit.mockRejectedValueOnce(new Error('still failing'))
    expect(await reconcileOutbox(em, { tenantId: KEY.tenantId })).toEqual({
      processed: 1,
      succeeded: 0,
      failed: 1,
    })
    expect(db.outboxRows[0].attempts).toBe(20)
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      module: 'translations',
      code: 'translations.reindex_outbox_dead_lettered',
    }))

    // Subsequent sweeps skip the dead-lettered row.
    const farFuture = new Date(Date.now() + 3_600_000)
    expect(await reconcileOutbox(em, { tenantId: KEY.tenantId, now: farFuture })).toEqual({
      processed: 0,
      succeeded: 0,
      failed: 0,
    })
  })

  it.each(['create', 'update'] as const)('has no side effects or outbox row on a rolled-back %s undo', async (kind) => {
    const { save, emit } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    const createLog = await runSave(save, ctx, { en: { name: 'Shoe' } })
    const log = kind === 'create' ? createLog : await runSave(save, ctx, { en: { name: 'Sneaker' } })
    const current = structuredClone(db.rows)
    const commitError = new Error('[internal] transaction did not commit')
    db.nextCommitError = commitError
    emit.mockClear()
    mockDropCache.mockClear()

    await expect(undo(save, ctx, log)).rejects.toThrow(commitError)

    expect(db.rows).toEqual(current)
    expect(db.outboxRows).toHaveLength(0)
    expect(emit).not.toHaveBeenCalled()
    expect(mockDropCache).not.toHaveBeenCalled()
  })

  it('has no side effects or outbox row when a concurrent mutation wins the delete restore', async () => {
    const { save, remove, emit } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    await runSave(save, ctx, { en: { name: 'Shoe' } })
    const log = await runDelete(remove, ctx)
    db.failNextInsertWithUniqueViolation = true
    emit.mockClear()
    mockDropCache.mockClear()

    await expect(undo(remove, ctx, log)).rejects.toEqual(conflict)

    expect(db.outboxRows).toHaveLength(0)
    expect(emit).not.toHaveBeenCalled()
    expect(mockDropCache).not.toHaveBeenCalled()
  })

  it('does not emit or write an outbox row when a delete undo is refused as a conflict', async () => {
    const { save, remove, emit } = loadHandlers()
    const db = new FakeDb()
    const ctx = makeCtx(db)
    await runSave(save, ctx, { en: { name: 'Shoe' } })
    const deleteLog = await runDelete(remove, ctx)
    insertRow(db, { de: { name: 'Schuh' } })
    emit.mockClear()
    mockDropCache.mockClear()

    await expect(undo(remove, ctx, deleteLog)).rejects.toEqual(conflict)

    expect(db.outboxRows).toHaveLength(0)
    expect(emit).not.toHaveBeenCalled()
    expect(mockDropCache).not.toHaveBeenCalled()
  })
})
