jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudUndoSideEffects: jest.fn(async () => undefined),
}))

import { emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { createRowUndo, rawInputId, type RowSnapshot } from '../commands/row-undo'

type Row = { id: string; tenantId: string; organizationId: string; name: string; deletedAt?: Date | null; updatedAt?: Date | null; createdAt?: Date }

const TENANT = 't-1'
const ORG = 'o-1'

function scalar(name: string, type: string) {
  return { name, kind: 'scalar', type, runtimeType: type === 'Date' ? 'Date' : 'string' }
}

/** Minimal EntityManager over an in-memory table. */
function fakeEm(table: Map<string, Row>, withDeletedAt: boolean) {
  const props: Record<string, unknown> = {
    id: scalar('id', 'uuid'),
    tenantId: scalar('tenantId', 'uuid'),
    organizationId: scalar('organizationId', 'uuid'),
    name: scalar('name', 'text'),
    createdAt: scalar('createdAt', 'Date'),
    updatedAt: scalar('updatedAt', 'Date'),
    folder: { name: 'folder', kind: 'm:1' },
  }
  if (withDeletedAt) props.deletedAt = scalar('deletedAt', 'Date')
  const em = {
    fork: () => em,
    getMetadata: () => ({ get: () => ({ properties: props }) }),
    findOne: jest.fn(async (_entity: unknown, where: Partial<Row>) => {
      const row = table.get(where.id!)
      return row && row.tenantId === where.tenantId && row.organizationId === where.organizationId ? row : null
    }),
    assign: (row: Row, values: Partial<Row>) => Object.assign(row, values),
    create: (_entity: unknown, values: Row) => ({ ...values }),
    persist: (row: Row) => {
      table.set(row.id, row)
    },
    remove: (row: Row) => {
      table.delete(row.id)
    },
    flush: jest.fn(async () => undefined),
  }
  return em
}

function ctxFor(em: unknown) {
  return {
    auth: { tenantId: TENANT, orgId: ORG, sub: 'u-1' },
    selectedOrganizationId: ORG,
    container: { resolve: (name: string) => (name === 'em' ? em : {}) },
  } as never
}

const logEntryOf = (payload: unknown, resourceId?: string) => ({ commandPayload: payload, resourceId }) as never

describe('createRowUndo', () => {
  beforeEach(() => jest.clearAllMocks())

  it('reads the id from raw input', () => {
    expect(rawInputId({ id: 'a' })).toBe('a')
    expect(rawInputId({ id: 1 })).toBeUndefined()
    expect(rawInputId(null)).toBeUndefined()
  })

  it('snapshots scalar columns only, dates as ISO strings', async () => {
    const table = new Map<string, Row>([['r-1', { id: 'r-1', tenantId: TENANT, organizationId: ORG, name: 'A', createdAt: new Date('2026-01-01T00:00:00Z'), deletedAt: null }]])
    const undo = createRowUndo<Row>({ entity: 'Row' as never, resourceKind: 'reports.row', indexer: { entityType: 'reports:row' }, events: undefined as never })
    const snapshot = await undo.snapshot(ctxFor(fakeEm(table, true)), 'r-1')
    expect(snapshot).toEqual({ id: 'r-1', tenantId: TENANT, organizationId: ORG, name: 'A', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: null, deletedAt: null })
  })

  it('undo of a delete clears deleted_at and restores the row', async () => {
    const table = new Map<string, Row>([['r-1', { id: 'r-1', tenantId: TENANT, organizationId: ORG, name: 'A', deletedAt: null }]])
    const em = fakeEm(table, true)
    const afterRestore = jest.fn(async () => undefined)
    const undo = createRowUndo<Row>({ entity: 'Row' as never, resourceKind: 'reports.row', indexer: { entityType: 'reports:row' }, events: undefined as never, afterRestore })
    const handler = undo.forChange('Delete row', rawInputId, (result: { id: string }) => result.id)
    const prepared = (await handler.prepare!({ id: 'r-1' } as never, ctxFor(em))) as { before: RowSnapshot }
    table.get('r-1')!.deletedAt = new Date()
    const log = await handler.buildLog!({ result: { id: 'r-1' }, snapshots: { before: prepared.before } } as never)
    expect(log).toMatchObject({ resourceKind: 'reports.row', resourceId: 'r-1', tenantId: TENANT, organizationId: ORG })

    await handler.undo!({ logEntry: logEntryOf((log as { payload: unknown }).payload), ctx: ctxFor(em), input: {} as never })
    expect(table.get('r-1')!.deletedAt).toBeNull()
    expect(table.get('r-1')!.updatedAt).toBeInstanceOf(Date)
    expect(emitCrudUndoSideEffects).toHaveBeenCalledWith(expect.objectContaining({ action: 'updated' }))
    expect(afterRestore).toHaveBeenCalledTimes(1)
  })

  it('undo of an update writes the before values back', async () => {
    const table = new Map<string, Row>([['r-1', { id: 'r-1', tenantId: TENANT, organizationId: ORG, name: 'Before', deletedAt: null }]])
    const em = fakeEm(table, true)
    const undo = createRowUndo<Row>({ entity: 'Row' as never, resourceKind: 'reports.row', indexer: { entityType: 'reports:row' }, events: undefined as never })
    const handler = undo.forChange('Update row', rawInputId, (result: { id: string }) => result.id)
    const prepared = (await handler.prepare!({ id: 'r-1' } as never, ctxFor(em))) as { before: RowSnapshot }
    table.get('r-1')!.name = 'After'
    const after = await handler.captureAfter!({} as never, { id: 'r-1' }, ctxFor(em))
    const log = (await handler.buildLog!({ result: { id: 'r-1' }, snapshots: { before: prepared.before, after } } as never)) as { payload: unknown }
    await handler.undo!({ logEntry: logEntryOf(log.payload), ctx: ctxFor(em), input: {} as never })
    expect(table.get('r-1')!.name).toBe('Before')
  })

  it('undo of a create soft-deletes the row', async () => {
    const table = new Map<string, Row>([['r-2', { id: 'r-2', tenantId: TENANT, organizationId: ORG, name: 'New', deletedAt: null }]])
    const em = fakeEm(table, true)
    const undo = createRowUndo<Row>({ entity: 'Row' as never, resourceKind: 'reports.row', indexer: { entityType: 'reports:row' }, events: undefined as never })
    const handler = undo.forCreate('Create row', (result: { id: string }) => result.id)
    const after = await handler.captureAfter!({} as never, { id: 'r-2' }, ctxFor(em))
    const log = (await handler.buildLog!({ result: { id: 'r-2' }, snapshots: { after } } as never)) as { payload: unknown }
    await handler.undo!({ logEntry: logEntryOf(log.payload), ctx: ctxFor(em), input: {} as never })
    expect(table.get('r-2')!.deletedAt).toBeInstanceOf(Date)
    expect(emitCrudUndoSideEffects).toHaveBeenCalledWith(expect.objectContaining({ action: 'deleted' }))
  })

  it('without deleted_at: undo of a create removes the row, undo of a delete re-inserts it with its id', async () => {
    const table = new Map<string, Row>([['s-1', { id: 's-1', tenantId: TENANT, organizationId: ORG, name: 'share' }]])
    const em = fakeEm(table, false)
    const undo = createRowUndo<Row>({ entity: 'Row' as never, resourceKind: 'reports.share', indexer: { entityType: 'reports:share' }, events: undefined as never })

    const remove = undo.forChange('Remove share', rawInputId, (result: { id: string }) => result.id)
    const prepared = (await remove.prepare!({ id: 's-1' } as never, ctxFor(em))) as { before: RowSnapshot }
    table.delete('s-1')
    const removeLog = (await remove.buildLog!({ result: { id: 's-1' }, snapshots: { before: prepared.before } } as never)) as { payload: unknown }
    await remove.undo!({ logEntry: logEntryOf(removeLog.payload), ctx: ctxFor(em), input: {} as never })
    expect(table.get('s-1')).toMatchObject({ id: 's-1', name: 'share' })

    const create = undo.forCreate('Share', (result: { id: string }) => result.id)
    const after = await create.captureAfter!({} as never, { id: 's-1' }, ctxFor(em))
    const createLog = (await create.buildLog!({ result: { id: 's-1' }, snapshots: { after } } as never)) as { payload: unknown }
    await create.undo!({ logEntry: logEntryOf(createLog.payload), ctx: ctxFor(em), input: {} as never })
    expect(table.has('s-1')).toBe(false)
  })

  it('never restores a snapshot from another tenant or organization', async () => {
    const table = new Map<string, Row>()
    const em = fakeEm(table, true)
    const undo = createRowUndo<Row>({ entity: 'Row' as never, resourceKind: 'reports.row', indexer: { entityType: 'reports:row' }, events: undefined as never })
    const handler = undo.forChange('Delete row', rawInputId, (result: { id: string }) => result.id)
    const foreign = { id: 'x-1', tenantId: 'other', organizationId: ORG, name: 'X', deletedAt: null }
    await handler.undo!({ logEntry: logEntryOf({ undo: { before: foreign, after: null } }), ctx: ctxFor(em), input: {} as never })
    expect(table.size).toBe(0)
    expect(emitCrudUndoSideEffects).not.toHaveBeenCalled()
  })
})
