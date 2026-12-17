import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import { encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerCompanyIdentifier, CustomerEntity } from '../../data/entities'
import { backfillCompanyIdentifierDigests } from '../backfillCompanyIdentifiers'
import { hashCompanyIdentifier } from '../companyIdentifierLookup'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('../../commands/shared', () => ({ emitQueryIndexUpsertEvents: jest.fn() }))

const find = jest.mocked(findWithDecryption)
const scope = { tenantId: 'tenant', organizationId: 'org' }
const company = { id: 'company' }
const registration = {
  id: 'secondary', companyEntityId: company.id, category: 'registration', type: 'custom_id', country: 'GB',
  value: '00aBc', rawValue: '00 a Bc', normalizationVersion: 3, isPrimary: false, valueHash: null,
  verifiedAt: new Date(), verificationSource: 'fixture', updatedAt: new Date(),
}

function fixture() {
  const encryptionService = {}
  const container = createContainer().register('tenantEncryptionService', asValue(encryptionService))
  const manager = {
    nativeUpdate: jest.fn(async () => 1),
    clear: jest.fn(),
    isInTransaction: jest.fn(() => true),
  }
  const ctx = { ...scope, em: manager as unknown as EntityManager, container }
  return { ctx, manager, encryptionService }
}

beforeEach(() => {
  jest.resetAllMocks()
  jest.replaceProperty(process, 'env', { ...process.env, LOOKUP_HASH_PEPPER: 'identifier-current-test' })
  delete process.env.TENANT_DATA_ENCRYPTION_KEY
  delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
  delete process.env.LOOKUP_HASH_OLD_PEPPER
})

afterEach(() => jest.restoreAllMocks())

it('previews all active identifiers of live companies in one scope without locks or writes', async () => {
  const { ctx, manager, encryptionService } = fixture()
  const readScope = { ...scope, encryptionService }
  find.mockResolvedValueOnce([company]).mockResolvedValueOnce([registration])
  await expect(backfillCompanyIdentifierDigests(ctx)).resolves.toEqual({ scanned: 1, changed: 1 })
  expect(find).toHaveBeenCalledTimes(2)
  expect(find).toHaveBeenNthCalledWith(1, ctx.em, CustomerEntity, {
    ...scope, kind: 'company', deletedAt: null,
  }, expect.not.objectContaining({ lockMode: expect.anything() }), readScope)
  expect(find).toHaveBeenNthCalledWith(2, ctx.em, CustomerCompanyIdentifier, {
    ...scope, companyEntityId: { $in: [company.id] }, deletedAt: null,
  }, expect.objectContaining({ disableIdentityMap: true, limit: 100 }), readScope)
  expect(manager.nativeUpdate).not.toHaveBeenCalled()
})

it.each([true, false])('repairs null and old digests once, with the old lookup key configured=%s', async (retainOld) => {
  const { ctx, manager } = fixture()
  const primary = { id: 'primary', companyEntityId: company.id, value: 'Pl 00  123-A', isPrimary: true, valueHash: null }
  const current = { ...registration, id: 'current', value: '00ABC', valueHash: hashCompanyIdentifier('00ABC', scope.organizationId) }
  process.env.LOOKUP_HASH_PEPPER = 'identifier-previous-test'
  const stale = { ...registration, valueHash: hashCompanyIdentifier(registration.value, scope.organizationId) }
  if (retainOld) process.env.LOOKUP_HASH_OLD_PEPPER = process.env.LOOKUP_HASH_PEPPER
  process.env.LOOKUP_HASH_PEPPER = 'identifier-current-test'
  const repaired = [primary, stale].map((row) => ({ ...row, valueHash: hashCompanyIdentifier(row.value, scope.organizationId) }))
  expect(repaired[1].valueHash).not.toBe(current.valueHash)
  expect(repaired[1].valueHash).not.toBe(stale.valueHash)
  find.mockResolvedValueOnce([company]).mockResolvedValueOnce([primary, stale, current])
  await expect(backfillCompanyIdentifierDigests(ctx, { apply: true })).resolves.toEqual({ scanned: 3, changed: 2 })
  expect(find.mock.calls[0][3]).toMatchObject({ lockMode: LockMode.PESSIMISTIC_WRITE })
  expect(manager.nativeUpdate.mock.calls).toEqual([primary, stale].map(({ id, companyEntityId, valueHash }, index) => [
    CustomerCompanyIdentifier, { ...scope, id, companyEntityId, deletedAt: null, valueHash },
    { valueHash: repaired[index].valueHash },
  ]))
  find.mockResolvedValueOnce([company]).mockResolvedValueOnce([...repaired, current])
  await expect(backfillCompanyIdentifierDigests(ctx, { apply: true })).resolves.toEqual({ scanned: 3, changed: 0 })
  expect(manager.nativeUpdate).toHaveBeenCalledTimes(2)
})

it('advances both scoped keyset cursors when only the last digest needs repair', async () => {
  const { ctx, manager } = fixture()
  const parents = Array.from({ length: 100 }, (_, index) => ({ id: String(index).padStart(3, '0') }))
  const rows = parents.map(({ id }) => ({
    id, companyEntityId: id, value: id, valueHash: hashCompanyIdentifier(id, scope.organizationId),
  }))
  find.mockResolvedValueOnce(parents).mockResolvedValueOnce(rows).mockResolvedValueOnce([])
    .mockResolvedValueOnce([company]).mockResolvedValueOnce([registration])
  await expect(backfillCompanyIdentifierDigests(ctx, { apply: true })).resolves.toEqual({ scanned: 101, changed: 1 })
  expect(find.mock.calls[2][2]).toEqual({
    ...scope, companyEntityId: { $in: parents.map(({ id }) => id) }, deletedAt: null, id: { $gt: '099' },
  })
  expect(find.mock.calls[3][2]).toEqual({ ...scope, kind: 'company', deletedAt: null, id: { $gt: '099' } })
  expect(manager.nativeUpdate).toHaveBeenCalledTimes(1)
})

it.each([{ tenantId: '' }, { organizationId: '  ' }])('refuses incomplete scope %j', async (missing) => {
  const { ctx } = fixture()
  await expect(backfillCompanyIdentifierDigests({ ...ctx, ...missing }, { apply: true })).rejects.toThrow('tenant and organization')
  expect(find).not.toHaveBeenCalled()
})

it.each([true, false])('refuses an old key alone before scanning (apply=%s)', async (apply) => {
  const { ctx, manager } = fixture()
  process.env.LOOKUP_HASH_OLD_PEPPER = process.env.LOOKUP_HASH_PEPPER
  delete process.env.LOOKUP_HASH_PEPPER
  await expect(backfillCompanyIdentifierDigests(ctx, { apply })).rejects.toThrow('active lookup key')
  expect(find).not.toHaveBeenCalled()
  expect(manager.nativeUpdate).not.toHaveBeenCalled()
})

it('requires a transaction for writes', async () => {
  const { ctx, manager } = fixture()
  manager.isInTransaction.mockReturnValue(false)
  await expect(backfillCompanyIdentifierDigests(ctx, { apply: true })).rejects.toThrow('requires a transaction')
  expect(find).not.toHaveBeenCalled()
})

it('refuses unreadable ciphertext even when the previous digest exists', async () => {
  const { ctx, manager } = fixture()
  const value = encryptWithAesGcm(registration.value, generateDek()).raw
  find.mockResolvedValueOnce([company]).mockResolvedValueOnce([{ ...registration, value, valueHash: 'v2:prior' }])
  await expect(backfillCompanyIdentifierDigests(ctx, { apply: true })).rejects.toThrow('readable, non-empty values')
  expect(manager.nativeUpdate).not.toHaveBeenCalled()
})

it('aborts the transaction when the old digest changed after inspection', async () => {
  const { ctx, manager } = fixture()
  manager.nativeUpdate.mockResolvedValueOnce(0)
  find.mockResolvedValueOnce([company]).mockResolvedValueOnce([{ ...registration, valueHash: 'v2:prior' }])
  await expect(backfillCompanyIdentifierDigests(ctx, { apply: true })).rejects.toThrow('changed during digest backfill')
})
