import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { E } from '#generated/entities.ids.generated'
import { SalesDocumentAddress, SalesQuote } from '../../data/entities'
import '../documentAddresses'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (em: { findOne: (entityClass: unknown) => unknown }, entityClass: unknown) =>
    em.findOne(entityClass),
  ),
}))

jest.mock('../shared', () => ({
  ...jest.requireActual('../shared'),
  lockSalesDocumentRow: jest.fn().mockResolvedValue(true),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

const identifiers = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  tenantId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
}

function fixture() {
  const input = {
    ...identifiers,
    documentId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    documentKind: 'quote' as const,
    addressLine1: '1 Test Street',
  }
  const address = Object.assign(new SalesDocumentAddress(), input)
  const quote = Object.assign(new SalesQuote(), { ...identifiers, id: input.documentId })
  const em = {
    transactional: jest.fn(async (run: (manager: unknown) => Promise<unknown>) => run(em)),
    findOne: jest.fn((entityClass: unknown): SalesDocumentAddress | SalesQuote | null => entityClass === SalesDocumentAddress ? address : quote),
    find: jest.fn(async () => []),
    fork: jest.fn().mockReturnThis(),
    create: jest.fn().mockReturnValue(address),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    persist: jest.fn().mockReturnThis(),
    remove: jest.fn().mockReturnThis(),
    flush: jest.fn().mockResolvedValue(undefined),
  }
  const markOrmEntityChange = jest.fn()
  const ctx = {
    container: { resolve: (name: string) => name === 'em' ? em : { markOrmEntityChange } },
    auth: { tenantId: input.tenantId, orgId: input.organizationId },
    selectedOrganizationId: input.organizationId,
    organizationIds: [input.organizationId],
  } as unknown as CommandRuntimeContext
  return { input, address, em, ctx, markOrmEntityChange }
}

describe('sales document address indexing', () => {
  it.each([
    ['create', 'created'],
    ['update', 'updated'],
    ['delete', 'deleted'],
  ])('marks a scoped index change after %s flushes', async (command, action) => {
    const { input, address, em, ctx, markOrmEntityChange } = fixture()
    em.flush.mockImplementation(async () => {
      expect(markOrmEntityChange).not.toHaveBeenCalled()
    })

    const handler = commandRegistry.get('sales.document-addresses.' + command)
    expect(handler).toBeDefined()
    await handler?.execute(input, ctx)

    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(markOrmEntityChange).toHaveBeenCalledTimes(1)
    expect(markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({
      action,
      identifiers,
      indexer: { entityType: E.sales.sales_document_address },
    }))
    expect(markOrmEntityChange.mock.calls[0][0].entity).toBe(address)
  })

  it('does not mark an index change when create fails to flush', async () => {
    const { input, em, ctx, markOrmEntityChange } = fixture()
    em.flush.mockRejectedValueOnce(new Error('test persistence failure'))

    const handler = commandRegistry.get('sales.document-addresses.create')
    expect(handler).toBeDefined()
    await expect(handler?.execute(input, ctx)).rejects.toThrow('test persistence failure')

    expect(markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('keeps the creation snapshot fixed and refuses to undo a later custom value change', async () => {
    const { input, address, em, ctx } = fixture()
    const handler = commandRegistry.get('sales.document-addresses.create')!
    address.customValues = { note: 'Created' }
    const result = await handler.execute(input, ctx)
    address.customValues = { note: 'Changed' }
    const after = await handler.captureAfter?.(input, result, ctx)
    expect(after).toMatchObject({ addressCustomValues: { note: 'Created' } })
    await expect(handler.undo?.({ ctx, input, logEntry: { commandPayload: { undo: { after } } } }))
      .rejects.toMatchObject({ status: 409 })
    expect(em.remove).not.toHaveBeenCalled()
  })

  it('uses the row at deletion for undo and refuses to overwrite a replacement', async () => {
    const { input, address, em, ctx } = fixture()
    const handler = commandRegistry.get('sales.document-addresses.delete')!
    const prepared = await handler.prepare?.(input, ctx)
    address.customValues = { note: 'At deletion' }
    const result = await handler.execute(input, ctx)
    const log = await handler.buildLog?.({ ctx, input, result, snapshots: prepared ?? {} })
    expect(log?.snapshotBefore).toMatchObject({ addressCustomValues: { note: 'At deletion' } })
    address.customValues = { note: 'Restored elsewhere' }
    await expect(handler.undo?.({ ctx, input, logEntry: { commandPayload: log?.payload } }))
      .rejects.toMatchObject({ status: 409 })
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('keeps a subsequently deleted address deleted when undoing a postal-only edit', async () => {
    const { input, em, ctx } = fixture()
    const handler = commandRegistry.get('sales.document-addresses.update')!
    const result = await handler.execute(input, ctx)
    const log = await handler.buildLog?.({ ctx, input, result, snapshots: {} })
    em.findOne.mockReturnValue(null)
    await expect(handler.undo?.({ ctx, input, logEntry: { commandPayload: log?.payload } }))
      .rejects.toMatchObject({ status: 409 })
    expect(em.create).not.toHaveBeenCalled()
  })

  it('refuses with 409 when a non-custom scalar field changed after the logged update', async () => {
    const { input, address, em, ctx } = fixture()
    const handler = commandRegistry.get('sales.document-addresses.update')!
    const updateInput = { ...input, city: 'Warsaw' }
    const result = await handler.execute(updateInput, ctx)
    const log = await handler.buildLog?.({ ctx, input: updateInput, result, snapshots: {} })
    expect(log).not.toBeNull()
    em.flush.mockClear()

    address.city = 'Krakow'
    await expect(handler.undo?.({ ctx, input: updateInput, logEntry: { commandPayload: log?.payload } }))
      .rejects.toMatchObject({ status: 409 })
    expect(address.city).toBe('Krakow')
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('restores a postal-only edit and preserves later custom values', async () => {
    const { input, address, em, ctx } = fixture()
    const handler = commandRegistry.get('sales.document-addresses.update')!
    address.city = 'Gdansk'
    const updateInput = { ...input, city: 'Warsaw' }
    const result = await handler.execute(updateInput, ctx)
    const log = await handler.buildLog?.({ ctx, input: updateInput, result, snapshots: {} })
    em.flush.mockClear()

    address.customValues = { note: 'Later custom edit' }
    await handler.undo?.({ ctx, input: updateInput, logEntry: { commandPayload: log?.payload } })
    expect(address.city).toBe('Gdansk')
    expect(address.customValues).toEqual({ note: 'Later custom edit' })
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('restores a custom-values-only edit and preserves later postal fields', async () => {
    const { input, address, em, ctx } = fixture()
    const handler = commandRegistry.get('sales.document-addresses.update')!
    address.city = 'Gdansk'
    address.customValues = null
    const unchangedAddress = { ...input, city: address.city }
    const result = await handler.execute(unchangedAddress, ctx)
    const log = await handler.buildLog?.({ ctx, input: unchangedAddress, result, snapshots: {} })
    const before = log?.snapshotBefore as Record<string, unknown>
    const after = { ...before, addressCustomValues: { note: 'Edited value' } }
    em.flush.mockClear()

    address.city = 'Krakow'
    address.customValues = after.addressCustomValues
    await handler.undo?.({ ctx, input, logEntry: { commandPayload: { undo: { before, after } } } })
    expect(address.city).toBe('Krakow')
    expect(address.customValues).toBeNull()
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('restores before when the address still matches the after snapshot', async () => {
    const { input, address, em, ctx } = fixture()
    const handler = commandRegistry.get('sales.document-addresses.update')!
    address.city = 'Gdansk'
    const updateInput = { ...input, city: 'Warsaw' }
    const result = await handler.execute(updateInput, ctx)
    const log = await handler.buildLog?.({ ctx, input: updateInput, result, snapshots: {} })
    em.flush.mockClear()

    await handler.undo?.({ ctx, input: updateInput, logEntry: { commandPayload: log?.payload } })
    expect(address.city).toBe('Gdansk')
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('refuses a stale additional-address patch or source change and validates a current patch against active definitions', async () => {
    const { input, address, em, ctx } = fixture()
    const handler = commandRegistry.get('sales.document-addresses.update')!
    const saved = { ...input, addressCustomValues: { note: 'After undo' } }
    const logEntry = { commandPayload: { undo: { before: saved, after: { ...saved, addressCustomValues: { note: 'Direct patch' } } } } }
    const patch = { ...input, customValues: { note: 'Direct patch' } }
    address.customValues = { note: 'Later edit' }
    await expect(handler.redo?.({ input: patch, ctx, logEntry })).rejects.toMatchObject({ status: 409 })
    address.customerAddressId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    await expect(handler.redo?.({ input: { ...input, customerAddressId: null }, ctx, logEntry })).rejects.toMatchObject({ status: 409 })
    address.customValues = saved.addressCustomValues
    await expect(handler.redo?.({ input: patch, ctx, logEntry })).rejects.toMatchObject({ status: 400 })
    expect(em.flush).not.toHaveBeenCalled()
  })
})
