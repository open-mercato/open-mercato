import { registerCommand, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { emitTranslationsEvent } from '../../events'
import '../translations'

jest.mock('@open-mercato/shared/lib/commands', () => ({ registerCommand: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))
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
const after = { ...target, id: 'translated-row', translations: { en: { title: 'Updated title' } } }
const currentRow = {
  id: after.id,
  entity_type: target.entityType,
  entity_id: target.entityId,
  organization_id: target.organizationId,
  tenant_id: target.tenantId,
  translations: after.translations,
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
  const deleteExec = jest.fn().mockResolvedValue([])
  const updateExec = jest.fn().mockResolvedValue([])
  const insertExec = jest.fn().mockResolvedValue([])
  const db = {
    transaction: jest.fn().mockReturnValue({
      execute: jest.fn(async (cb: (trx: typeof db) => Promise<unknown>) => cb(db)),
    }),
    selectFrom: jest.fn().mockReturnValue({
      select: jest.fn().mockReturnThis(),
      selectAll: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      forUpdate: jest.fn().mockReturnThis(),
      executeTakeFirst: selectRow,
    }),
    deleteFrom: jest.fn().mockReturnValue({
      where: jest.fn().mockReturnThis(),
      execute: deleteExec,
    }),
    updateTable: jest.fn().mockReturnValue({
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      execute: updateExec,
    }),
    insertInto: jest.fn().mockReturnValue({
      values: jest.fn().mockReturnThis(),
      execute: insertExec,
    }),
  }
  const ctx: CommandRuntimeContext = {
    container: { resolve: () => ({ getKysely: () => db }) } as unknown as CommandRuntimeContext['container'],
    auth: null,
    selectedOrganizationId: target.organizationId,
    organizationIds: [target.organizationId],
    organizationScope: null,
  }
  return { ctx, selectRow, deleteExec, updateExec, insertExec }
}

describe('translation undo reindex events', () => {
  beforeEach(() => {
    jest.mocked(emitTranslationsEvent).mockClear()
    jest.mocked(reportTelemetryError).mockClear()
  })

  it('emits deleted after undoing a create', async () => {
    const { ctx, selectRow, deleteExec } = fixture()
    selectRow.mockResolvedValue(currentRow)
    deleteExec.mockImplementationOnce(async () => {
      expect(emitTranslationsEvent).not.toHaveBeenCalled()
      return []
    })

    await undoSave({ ctx, input: undefined, logEntry: { commandPayload: { undo: { before: null, after } } } })

    expect(deleteExec).toHaveBeenCalledTimes(1)
    expect(emitTranslationsEvent).toHaveBeenCalledTimes(1)
    expect(emitTranslationsEvent).toHaveBeenCalledWith('translations.translation.deleted', target, { persistent: true })
  })

  it('emits updated after undoing an update', async () => {
    const { ctx, selectRow, updateExec } = fixture()
    selectRow.mockResolvedValue(currentRow)
    updateExec.mockImplementationOnce(async () => {
      expect(emitTranslationsEvent).not.toHaveBeenCalled()
      return []
    })

    await undoSave({ ctx, input: undefined, logEntry: { commandPayload: { undo: { before, after } } } })

    expect(updateExec).toHaveBeenCalledTimes(1)
    expect(emitTranslationsEvent).toHaveBeenCalledTimes(1)
    expect(emitTranslationsEvent).toHaveBeenCalledWith('translations.translation.updated', target, { persistent: true })
  })

  it('emits updated after undoing a delete', async () => {
    const { ctx, insertExec } = fixture()

    await undoDelete({ ctx, input: undefined, logEntry: { commandPayload: { undo: { before } } } })

    expect(insertExec).toHaveBeenCalledTimes(1)
    expect(emitTranslationsEvent).toHaveBeenCalledTimes(1)
    expect(emitTranslationsEvent).toHaveBeenCalledWith('translations.translation.updated', target, { persistent: true })
  })

  it('skips the event when save undo rejects due to conflict', async () => {
    const { ctx, selectRow } = fixture()
    selectRow.mockResolvedValue(undefined)

    await expect(
      undoSave({ ctx, input: undefined, logEntry: { commandPayload: { undo: { before: null, after } } } }),
    ).rejects.toMatchObject({ status: 409 })

    expect(emitTranslationsEvent).not.toHaveBeenCalled()
  })

  it('skips the event when delete undo sees an already-restored row', async () => {
    const { ctx, selectRow, insertExec } = fixture()
    selectRow.mockResolvedValue({ id: before.id, translations: before.translations })

    await undoDelete({ ctx, input: undefined, logEntry: { commandPayload: { undo: { before } } } })

    expect(insertExec).not.toHaveBeenCalled()
    expect(emitTranslationsEvent).not.toHaveBeenCalled()
  })

  it('reports an enqueue failure without failing the committed save undo', async () => {
    const { ctx, selectRow } = fixture()
    selectRow.mockResolvedValue(currentRow)
    const enqueueError = new Error('queue unavailable')
    jest.mocked(emitTranslationsEvent).mockRejectedValueOnce(enqueueError)

    await expect(
      undoSave({ ctx, input: undefined, logEntry: { commandPayload: { undo: { before, after } } } }),
    ).resolves.toBeUndefined()

    expect(reportTelemetryError).toHaveBeenCalledWith(enqueueError, {
      module: 'translations',
      code: 'translations.reindex_event_enqueue_failed',
      attributes: {
        eventId: 'translations.translation.updated',
        ...target,
      },
    })
  })

  it('reports an enqueue failure without failing the committed delete undo', async () => {
    const { ctx } = fixture()
    const enqueueError = new Error('queue unavailable')
    jest.mocked(emitTranslationsEvent).mockRejectedValueOnce(enqueueError)

    await expect(
      undoDelete({ ctx, input: undefined, logEntry: { commandPayload: { undo: { before } } } }),
    ).resolves.toBeUndefined()

    expect(reportTelemetryError).toHaveBeenCalledWith(enqueueError, {
      module: 'translations',
      code: 'translations.reindex_event_enqueue_failed',
      attributes: {
        eventId: 'translations.translation.updated',
        ...target,
      },
    })
  })
})
