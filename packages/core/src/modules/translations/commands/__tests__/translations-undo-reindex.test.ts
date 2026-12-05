import { registerCommand, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { emitTranslationsEvent } from '../../events'
import '../translations'

jest.mock('@open-mercato/shared/lib/commands', () => ({ registerCommand: jest.fn() }))
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  invalidateTranslationOverlayCache: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({ child: () => ({ error: jest.fn() }) }),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ reportTelemetryError: jest.fn() }))
jest.mock('../../events', () => ({ emitTranslationsEvent: jest.fn().mockResolvedValue(undefined) }))

const target = {
  entityType: 'catalog:catalog_product',
  entityId: '00000000-0000-4000-8000-000000000001',
  organizationId: '00000000-0000-4000-8000-000000000002',
  tenantId: '00000000-0000-4000-8000-000000000003',
}
const before = { ...target, id: 'translated-row', translations: { en: { title: 'Previous title' } } }
const restoreLog = { commandPayload: { undo: { before } } }
const storedRow = {
  entity_type: target.entityType,
  entity_id: target.entityId,
  organization_id: target.organizationId,
  tenant_id: target.tenantId,
}

function undoHandler(id: string) {
  const command = jest.mocked(registerCommand).mock.calls.find(([handler]) => handler.id === id)?.[0]
  if (!command?.undo) throw new Error(`[internal] Missing undo handler for ${id}`)
  return command.undo
}

const undoSave = undoHandler('translations.translation.save')
const undoDelete = undoHandler('translations.translation.delete')

function fixture() {
  const selectRow = jest.fn().mockResolvedValue(undefined)
  const deleteRow = jest.fn().mockResolvedValue(storedRow)
  const updateRow = jest.fn().mockResolvedValue({ numUpdatedRows: 1n })
  const insertRow = jest.fn().mockResolvedValue([])
  const db = {
    selectFrom: jest.fn().mockReturnValue({
      select: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), executeTakeFirst: selectRow,
    }),
    deleteFrom: jest.fn().mockReturnValue({
      where: jest.fn().mockReturnThis(), returning: jest.fn().mockReturnThis(), executeTakeFirst: deleteRow,
    }),
    updateTable: jest.fn().mockReturnValue({
      set: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), executeTakeFirst: updateRow,
    }),
    insertInto: jest.fn().mockReturnValue({ values: jest.fn().mockReturnThis(), execute: insertRow }),
  }
  const ctx: CommandRuntimeContext = {
    container: { resolve: () => ({ getKysely: () => db }) } as unknown as CommandRuntimeContext['container'],
    auth: null,
    selectedOrganizationId: target.organizationId,
    organizationIds: [target.organizationId],
    organizationScope: null,
  }
  return { ctx, selectRow, deleteRow, updateRow, insertRow }
}

describe('translation undo reindex events', () => {
  beforeEach(() => {
    jest.mocked(emitTranslationsEvent).mockClear()
    jest.mocked(reportTelemetryError).mockClear()
  })

  it('emits deleted using the removed row scope when undoing a create with an older log', async () => {
    const { ctx } = fixture()

    await undoSave({ ctx, input: undefined, logEntry: { resourceId: before.id } })

    expect(emitTranslationsEvent).toHaveBeenCalledTimes(1)
    expect(emitTranslationsEvent).toHaveBeenCalledWith('translations.translation.deleted', target, { persistent: true })
  })

  it('emits updated after undoing an update', async () => {
    const { ctx, selectRow, updateRow } = fixture()
    selectRow.mockResolvedValue({ id: before.id })
    updateRow.mockImplementationOnce(async () => {
      expect(emitTranslationsEvent).not.toHaveBeenCalled()
      return { numUpdatedRows: 1n }
    })

    await undoSave({ ctx, input: undefined, logEntry: restoreLog })

    expect(emitTranslationsEvent).toHaveBeenCalledTimes(1)
    expect(emitTranslationsEvent).toHaveBeenCalledWith('translations.translation.updated', target, { persistent: true })
  })

  it('emits updated after undoing a delete', async () => {
    const { ctx, insertRow } = fixture()

    await undoDelete({ ctx, input: undefined, logEntry: restoreLog })

    expect(insertRow).toHaveBeenCalledTimes(1)
    expect(emitTranslationsEvent).toHaveBeenCalledTimes(1)
    expect(emitTranslationsEvent).toHaveBeenCalledWith('translations.translation.updated', target, { persistent: true })
  })

  it('emits updated when undoing an update recreates a missing row', async () => {
    const { ctx, insertRow } = fixture()

    await undoSave({ ctx, input: undefined, logEntry: restoreLog })

    expect(insertRow).toHaveBeenCalledTimes(1)
    expect(emitTranslationsEvent).toHaveBeenCalledTimes(1)
    expect(emitTranslationsEvent).toHaveBeenCalledWith('translations.translation.updated', target, { persistent: true })
  })

  it('skips the event when the row to remove is already gone', async () => {
    const { ctx, deleteRow } = fixture()
    deleteRow.mockResolvedValue(undefined)

    await undoSave({ ctx, input: undefined, logEntry: { resourceId: before.id } })

    expect(emitTranslationsEvent).not.toHaveBeenCalled()
  })

  it('skips the event when there is already a translation for a deleted row', async () => {
    const { ctx, selectRow, insertRow } = fixture()
    selectRow.mockResolvedValue({ id: before.id })

    await undoDelete({ ctx, input: undefined, logEntry: restoreLog })

    expect(insertRow).not.toHaveBeenCalled()
    expect(emitTranslationsEvent).not.toHaveBeenCalled()
  })

  it('skips the event when the update matched no row after lookup', async () => {
    const { ctx, selectRow, updateRow } = fixture()
    selectRow.mockResolvedValue({ id: before.id })
    updateRow.mockResolvedValue({ numUpdatedRows: 0n })

    await undoSave({ ctx, input: undefined, logEntry: restoreLog })

    expect(emitTranslationsEvent).not.toHaveBeenCalled()
  })

  it('skips the event and propagates the error if a restoration write fails', async () => {
    const { ctx, insertRow } = fixture()
    const writeError = new Error('test write failure')
    insertRow.mockRejectedValueOnce(writeError)

    await expect(undoDelete({ ctx, input: undefined, logEntry: restoreLog })).rejects.toBe(writeError)

    expect(emitTranslationsEvent).not.toHaveBeenCalled()
  })

  it.each([['save', undoSave], ['delete', undoDelete]] as const)(
    'reports an enqueue failure without failing the committed %s undo',
    async (kind, undo) => {
      const { ctx, selectRow, updateRow, insertRow } = fixture()
      if (kind === 'save') selectRow.mockResolvedValue({ id: before.id })
      const queueError = new Error('test enqueue failure')
      jest.mocked(emitTranslationsEvent).mockRejectedValueOnce(queueError)

      await expect(undo({ ctx, input: undefined, logEntry: restoreLog })).resolves.toBeUndefined()

      expect(kind === 'save' ? updateRow : insertRow).toHaveBeenCalledTimes(1)
      expect(reportTelemetryError).toHaveBeenCalledTimes(1)
      expect(reportTelemetryError).toHaveBeenCalledWith(queueError, {
        module: 'translations',
        code: 'translations.reindex_event_enqueue_failed',
        attributes: { eventId: 'translations.translation.updated', ...target },
      })
    },
  )
})
