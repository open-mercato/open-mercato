import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CustomerCompanyIdentifier } from '../../data/entities'
import { mergeCompanyIdentifiers } from '../companyIdentifierMirror'

const mockFind = jest.fn()
const mockAccess = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(), findWithDecryption: (...args: unknown[]) => mockFind(...args),
}))
jest.mock('../companyIdentifierRecords', () => ({
  ...jest.requireActual('../companyIdentifierRecords'), requireIdentifierWriteAccess: (...args: unknown[]) => mockAccess(...args),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const survivorId = '33333333-3333-4333-8333-333333333333'
const sourceId = '44444444-4444-4444-8444-444444444444'
const version = new Date('2026-12-01T10:00:00Z')
const ctx = {} as CommandRuntimeContext

function identifier(id: string, companyEntityId: string, value: string, fields: Partial<CustomerCompanyIdentifier> = {}) {
  return Object.assign(new CustomerCompanyIdentifier(), {
    id, tenantId, organizationId, companyEntityId, category: 'tax', type: 'eu_vat', country: 'DE', value, rawValue: value,
    isPrimary: false, createdAt: version, updatedAt: version, deletedAt: null, ...fields,
  })
}

async function merge(rows: CustomerCompanyIdentifier[], taxId: string | null) {
  const activePrimaries: number[] = []
  const em = {
    flush: jest.fn(async () => {
      activePrimaries.push(rows.filter((row) => row.isPrimary && !row.deletedAt).length)
    }),
    create: jest.fn((_entity: unknown, data: object) => Object.assign(new CustomerCompanyIdentifier(), { id: 'created' }, data)),
    persist: jest.fn((row: CustomerCompanyIdentifier) => rows.push(row)),
  }
  mockFind.mockResolvedValue([...rows])
  const changes = await mergeCompanyIdentifiers(em as unknown as EntityManager, { tenantId, organizationId, companyEntityId: survivorId }, sourceId, taxId, ctx)
  return { em, activePrimaries, changes: changes.map(({ row, action }) => [row.id, action]) }
}

beforeEach(() => jest.clearAllMocks())

it('moves source identifiers and promotes the one behind the chosen tax ID', async () => {
  const kept = identifier('kept', survivorId, 'DE1', { isPrimary: true })
  const moved = identifier('moved', sourceId, 'DE2', { isPrimary: true })
  const { changes, activePrimaries } = await merge([kept, moved], 'DE2')
  expect(kept).toMatchObject({ companyEntityId: survivorId, isPrimary: false, deletedAt: null })
  expect(moved).toMatchObject({ companyEntityId: survivorId, isPrimary: true, deletedAt: null })
  expect(moved.updatedAt.getTime()).toBeGreaterThan(version.getTime())
  expect(activePrimaries).toEqual([1, 1])
  expect(changes).toEqual([['kept', 'updated'], ['moved', 'updated']])
  expect(mockAccess).toHaveBeenCalledTimes(2)
})

it('retires a source duplicate and leaves the survivor row untouched', async () => {
  const kept = identifier('kept', survivorId, 'DE1', { isPrimary: true })
  const duplicate = identifier('duplicate', sourceId, 'DE1', { isPrimary: true })
  const { changes } = await merge([duplicate, kept], 'DE1')
  expect(kept).toMatchObject({ isPrimary: true, deletedAt: null, updatedAt: version })
  expect(duplicate.deletedAt).toBeInstanceOf(Date)
  expect(changes).toEqual([['duplicate', 'deleted']])
})

it('keeps identifiers but leaves no primary when the merged company has no tax ID', async () => {
  const kept = identifier('kept', survivorId, 'DE1', { isPrimary: true })
  await merge([kept], null)
  expect(kept).toMatchObject({ isPrimary: false, deletedAt: null })
})

it('adds a primary for a chosen tax ID no identifier carries', async () => {
  const rows = [identifier('moved', sourceId, 'DE2', { isPrimary: true })]
  const { changes } = await merge(rows, 'PL9')
  expect(rows.filter((row) => row.isPrimary)).toEqual([expect.objectContaining({ id: 'created', value: 'PL9', type: 'generic_tax', companyEntityId: survivorId })])
  expect(changes).toEqual([['moved', 'updated'], ['created', 'created']])
})

it('does nothing for companies without identifiers or a tax ID', async () => {
  const { em } = await merge([], null)
  expect(em.flush).not.toHaveBeenCalled()
  expect(mockAccess).not.toHaveBeenCalled()
})
