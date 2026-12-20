import { LockMode } from '@mikro-orm/core'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SalesDocumentAddress, SalesQuote } from '../../data/entities'
import '../documentAddresses'

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn((em: { findOne: (entity: unknown) => unknown }, entity: unknown) => em.findOne(entity)),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

const scope = {
  tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
}

const input = {
  ...scope,
  id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  documentId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  documentKind: 'quote' as const,
  addressLine1: '1 Fixture Street',
  city: 'Original',
}

async function fixture() {
  const handler = commandRegistry.get('sales.document-addresses.update')
  if (!handler?.undo || !handler.captureAfter) throw new Error('Missing document address update handler')
  const { undo: undoAddressUpdate, captureAfter } = handler

  const address = Object.assign(new SalesDocumentAddress(), input)
  const quote = Object.assign(new SalesQuote(), scope, { id: input.documentId })
  const present = { address: true, quote: true }
  const query = {
    selectFrom: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    forNoKeyUpdate: jest.fn().mockReturnThis(),
    executeTakeFirst: jest.fn(async () => present.quote ? { id: quote.id } : undefined),
  }
  const em = {
    findOne: jest.fn((entity: unknown) => {
      if (entity === SalesDocumentAddress) return present.address ? address : null
      return present.quote ? quote : null
    }),
    getKysely: jest.fn(() => query),
    fork: jest.fn().mockReturnThis(),
    getReference: jest.fn(() => quote),
    persist: jest.fn().mockReturnThis(),
    flush: jest.fn().mockResolvedValue(undefined),
    transactional: jest.fn(async (run: (manager: unknown) => Promise<unknown>) => run(em)),
  }
  const ctx = {
    container: { resolve: (name: string) => name === 'em' ? em : {} },
    auth: { tenantId: scope.tenantId, orgId: scope.organizationId },
    selectedOrganizationId: scope.organizationId,
    organizationIds: [scope.organizationId],
  } as unknown as CommandRuntimeContext
  const capture = () => captureAfter(input, { id: input.id }, ctx)
  const before = await capture()
  address.city = 'Edited'
  const after = await capture()
  const undo = (useLegacySnapshot = false) => undoAddressUpdate({
    ctx,
    input,
    logEntry: { commandPayload: { undo: { before, after: useLegacySnapshot ? undefined : after } } },
  })
  jest.mocked(findOneWithDecryption).mockClear()
  return { address, em, present, undo }
}

beforeEach(() => jest.clearAllMocks())

describe('sales document address update undo', () => {
  it('restores a matching address under a scoped row lock', async () => {
    const { address, em, undo } = await fixture()
    await undo()
    expect(address.city).toBe('Original')
    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em,
      SalesDocumentAddress,
      expect.objectContaining({ id: input.id, documentId: input.documentId, deletedAt: null, ...scope }),
      { lockMode: LockMode.PESSIMISTIC_WRITE },
      scope,
    )
    expect(em.persist).toHaveBeenCalledWith(address)
    expect(emitCrudSideEffects).toHaveBeenCalledTimes(1)
  })

  it('leaves later address edits intact', async () => {
    const { address, em, undo } = await fixture()
    address.city = 'Later edit'
    await expect(undo()).rejects.toMatchObject({ status: 409 })
    expect(address.city).toBe('Later edit')
    expect(em.persist).not.toHaveBeenCalled()
    expect(emitCrudSideEffects).not.toHaveBeenCalled()
  })

  it.each(['address', 'quote'] as const)('leaves a removed %s deleted', async (entity) => {
    const { em, present, undo } = await fixture()
    present[entity] = false
    await expect(undo()).rejects.toMatchObject({ status: 409 })
    expect(em.persist).not.toHaveBeenCalled()
    expect(emitCrudSideEffects).not.toHaveBeenCalled()
  })

  it('supports an older saved update when its address still exists', async () => {
    const { address, undo } = await fixture()
    await undo(true)
    expect(address.city).toBe('Original')
  })
})
