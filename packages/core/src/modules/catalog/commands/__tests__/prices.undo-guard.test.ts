import { LockMode } from '@mikro-orm/core'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CatalogPriceKind, CatalogProductPrice } from '../../data/entities'
import '../prices'

jest.mock('../../lib/omnibus', () => ({ capturePriceHistoryEntry: jest.fn() }))

jest.mock('@open-mercato/shared/lib/commands/customFieldSnapshots', () => ({
  loadCustomFieldSnapshot: jest.fn().mockResolvedValue({}),
  buildCustomFieldResetMap: jest.fn().mockReturnValue({}),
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
const priceId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const priceKind = Object.assign(new CatalogPriceKind(), { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', code: 'regular' })

async function fixture() {
  const create = commandRegistry.get('catalog.prices.create')
  const update = commandRegistry.get('catalog.prices.update')
  if (!create?.captureAfter || !create.undo || !update?.undo) throw new Error('Missing catalog price undo handlers')
  const { captureAfter, undo: undoCreate } = create
  const { undo: undoUpdate } = update
  const record = Object.assign(new CatalogProductPrice(), {
    ...scope,
    id: priceId,
    currencyCode: 'USD',
    kind: 'regular',
    priceKind,
    minQuantity: 1,
    unitPriceGross: '100.0000',
    createdAt: new Date('2026-01-01T10:00:00Z'),
    updatedAt: new Date('2026-01-01T10:00:00Z'),
  })
  const state = { exists: true }
  const em = {
    findOne: jest.fn(() => state.exists ? record : null),
    fork: jest.fn().mockReturnThis(),
    getReference: jest.fn(() => priceKind),
    create: jest.fn(),
    remove: jest.fn(),
    flush: jest.fn().mockResolvedValue(undefined),
    transactional: jest.fn(async (run: (manager: unknown) => Promise<unknown>) => run(em)),
  }
  const ctx = {
    container: { resolve: (name: string) => name === 'em' ? em : {} },
    auth: { tenantId: scope.tenantId, orgId: scope.organizationId },
    selectedOrganizationId: scope.organizationId,
    organizationIds: [scope.organizationId],
  } as unknown as CommandRuntimeContext
  const capture = () => captureAfter({}, { priceId }, ctx)
  const before = await capture()
  record.unitPriceGross = '80.0000'
  const after = await capture()
  em.findOne.mockClear()
  const undo = (action: 'create' | 'update', legacy = false) => (action === 'create' ? undoCreate : undoUpdate)({
    ctx,
    input: {},
    logEntry: { commandPayload: { undo: { before, after: legacy ? undefined : after } } },
  })
  return { em, record, state, undo }
}

describe('catalog price undo guards', () => {
  it.each(['create', 'update'] as const)('leaves a removed price absent on %s undo', async (action) => {
    const { em, state, undo } = await fixture()
    state.exists = false
    await expect(undo(action)).rejects.toMatchObject({ status: 409, body: { code: 'catalog.prices.errors.undoRemoved' } })
    expect(em.create).not.toHaveBeenCalled()
    expect(em.remove).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it.each(['create', 'update'] as const)('keeps a later price on %s undo', async (action) => {
    const { em, record, undo } = await fixture()
    record.unitPriceGross = '60.0000'
    await expect(undo(action)).rejects.toMatchObject({ status: 409, body: { code: 'catalog.prices.errors.undoStale' } })
    expect(record.unitPriceGross).toBe('60.0000')
    expect(em.remove).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('uses a scoped row lock and treats equivalent decimal scales as matching', async () => {
    const { em, record, undo } = await fixture()
    record.unitPriceGross = '80'
    await undo('create')
    expect(em.findOne).toHaveBeenCalledWith(CatalogProductPrice, { id: priceId, ...scope }, { lockMode: LockMode.PESSIMISTIC_WRITE })
    expect(em.remove).toHaveBeenCalledWith(record)
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('restores a matching live price on update undo with legacy snapshot %s', async (legacy) => {
    const { em, record, undo } = await fixture()
    await undo('update', legacy)
    expect(record.unitPriceGross).toBe('100.0000')
    expect(em.remove).not.toHaveBeenCalled()
    expect(em.flush).toHaveBeenCalledTimes(1)
  })
})
