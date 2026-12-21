import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import { encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { emitQueryIndexUpsertEvents } from '../../commands/shared'
import { CustomerCompanyIdentifier, CustomerCompanyProfile, CustomerEntity } from '../../data/entities'
import { backfillCompanyIdentifiers } from '../../lib/backfillCompanyIdentifiers'
import { hashCompanyIdentifier } from '../../lib/companyIdentifierLookup'
import { upgradeActions } from '../../upgrades'
import action from '../0.11.0-backfill-company-identifiers'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('../../commands/shared', () => ({ emitQueryIndexUpsertEvents: jest.fn() }))

const scope = { tenantId: 'tenant', organizationId: 'org' }
const company = { id: 'company' }
const taxId = 'Pl 00  123-A'
const profile = { entity: company, taxId }
const existing = {
  id: 'identifier', companyEntityId: company.id, category: 'tax', type: 'generic_tax', country: null,
  value: taxId, valueHash: null, isPrimary: true,
}
const find = jest.mocked(findWithDecryption)

function fixture() {
  const encryptionService = {
    runWithPinnedWriteDek: jest.fn(async (_keyId: string, work: () => Promise<void>) => work()),
  }
  const container = createContainer().register('tenantEncryptionService', asValue(encryptionService))
  const manager = {
    create: jest.fn((_entity: typeof CustomerCompanyIdentifier, data: Record<string, unknown>) => ({ id: existing.id, ...data })),
    persist: jest.fn(),
    nativeUpdate: jest.fn(async () => 1),
    flush: jest.fn(async () => undefined),
    clear: jest.fn(),
  }
  const deferAfterCommit = jest.fn((_callback: () => void | Promise<void>) => undefined)
  const ctx = { em: manager as unknown as EntityManager, container, ...scope, deferAfterCommit }
  return { ctx, manager, encryptionService }
}

beforeEach(() => {
  jest.resetAllMocks()
  jest.replaceProperty(process, 'env', { ...process.env, TENANT_DATA_ENCRYPTION: 'true' })
  delete process.env.LOOKUP_HASH_PEPPER
  delete process.env.TENANT_DATA_ENCRYPTION_KEY
  delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
})

afterEach(() => jest.restoreAllMocks())

it('registers a forward-only organization upgrade', () => {
  expect(upgradeActions).toContain(action)
  expect(action).toMatchObject({ id: 'customers.backfill-company-identifiers', version: '0.11.0', scope: 'organization' })
  expect(action.down).toBeUndefined()
})

it.each([{ tenantId: '' }, { organizationId: '' }])('refuses incomplete scope %j before querying', async (missing) => {
  const { ctx } = fixture()
  await expect(action.run({ ...ctx, ...missing })).rejects.toThrow('requires a tenant and organization')
  expect(find).not.toHaveBeenCalled()
})

it('locks live companies before scoped decryption and only indexes the exact legacy copy after commit', async () => {
  const { ctx, manager, encryptionService } = fixture()
  const readScope = { ...scope, encryptionService }
  const ids = [company.id, 'no-vat']
  find.mockResolvedValueOnce(ids.map((id) => ({ id }))).mockResolvedValueOnce([profile]).mockResolvedValueOnce([])
  await action.run(ctx)
  expect(encryptionService.runWithPinnedWriteDek).toHaveBeenCalledWith(scope.tenantId, expect.any(Function))
  expect(find).toHaveBeenNthCalledWith(1, ctx.em, CustomerEntity, {
    ...scope, kind: 'company', deletedAt: null,
  }, expect.objectContaining({ lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'asc' }, limit: 100, refresh: true }), readScope)
  expect(find).toHaveBeenNthCalledWith(2, ctx.em, CustomerCompanyProfile, {
    ...scope, entity: { $in: ids }, taxId: { $ne: null },
  }, expect.objectContaining({ refresh: true }), readScope)
  expect(find).toHaveBeenNthCalledWith(3, ctx.em, CustomerCompanyIdentifier, expect.objectContaining({
    ...scope, companyEntityId: { $in: ids }, deletedAt: null,
  }), expect.objectContaining({ refresh: true }), readScope)
  expect(manager.create).toHaveBeenCalledTimes(1)
  expect(manager.create).toHaveBeenCalledWith(CustomerCompanyIdentifier, {
    ...scope, companyEntityId: company.id, category: 'tax', type: 'generic_tax', isPrimary: true,
    country: null, value: taxId, rawValue: taxId, valueHash: null, normalizationVersion: 1,
    verifiedAt: null, verificationSource: null,
  })
  expect(manager.persist).toHaveBeenCalledWith([manager.create.mock.results[0].value])
  expect(manager.flush).toHaveBeenCalledTimes(1)
  expect(emitQueryIndexUpsertEvents).not.toHaveBeenCalled()
  await ctx.deferAfterCommit.mock.calls[0][0]()
  expect(emitQueryIndexUpsertEvents).toHaveBeenCalledWith(expect.objectContaining({
    container: ctx.container, tenantId: scope.tenantId, selectedOrganizationId: scope.organizationId,
  }), [{ ...scope, entityType: 'customers:customer_company_identifier', recordId: existing.id }])
})

it('retries without duplicating an unkeyed row, then repairs only missing digests without changing user versions', async () => {
  const { ctx, manager } = fixture()
  const secondary = {
    ...existing, id: 'registration', isPrimary: false, category: 'registration', type: 'custom_id', country: 'GB',
    value: '00aBc', rawValue: '00 a Bc', normalizationVersion: 3, updatedAt: new Date(),
  }
  find.mockResolvedValueOnce([company]).mockResolvedValueOnce([profile]).mockResolvedValueOnce([existing, secondary])
  await action.run(ctx)
  expect(manager.nativeUpdate).not.toHaveBeenCalled()
  process.env.LOOKUP_HASH_PEPPER = 'identifier-backfill-test'
  find.mockResolvedValueOnce([company]).mockResolvedValueOnce([profile]).mockResolvedValueOnce([existing, secondary])
  await backfillCompanyIdentifiers(ctx)
  expect(manager.nativeUpdate).toHaveBeenCalledTimes(2)
  for (const { id, companyEntityId, value } of [existing, secondary]) {
    const valueHash = hashCompanyIdentifier(value, scope.organizationId)
    expect(valueHash).toMatch(/^v2:/)
    expect(manager.nativeUpdate).toHaveBeenCalledWith(CustomerCompanyIdentifier, {
      ...scope, id, companyEntityId, deletedAt: null, valueHash: null,
    }, { valueHash })
  }
  expect(manager.persist).not.toHaveBeenCalled()
  expect(manager.flush).not.toHaveBeenCalled()
  expect(ctx.deferAfterCommit).not.toHaveBeenCalled()
})

it('preserves a matching, country-qualified primary and an already populated digest', async () => {
  process.env.LOOKUP_HASH_PEPPER = 'identifier-backfill-test'
  const { ctx, manager } = fixture()
  const primary = { ...existing, type: 'eu_vat', country: 'PL', valueHash: 'v2:prior', verifiedAt: new Date() }
  const secondary = { ...existing, id: 'secondary', isPrimary: false, valueHash: 'v2:prior' }
  find.mockResolvedValueOnce([company]).mockResolvedValueOnce([profile]).mockResolvedValueOnce([secondary, primary])
  await action.run(ctx)
  expect(manager.create).not.toHaveBeenCalled()
  expect(manager.nativeUpdate).not.toHaveBeenCalled()
  expect(ctx.deferAfterCommit).not.toHaveBeenCalled()
})

it('rejects a failed conditional digest update so the transaction can be retried', async () => {
  process.env.LOOKUP_HASH_PEPPER = 'identifier-backfill-test'
  const { ctx, manager } = fixture()
  manager.nativeUpdate.mockResolvedValueOnce(0)
  find.mockResolvedValueOnce([company]).mockResolvedValueOnce([profile]).mockResolvedValueOnce([existing])
  await expect(action.run(ctx)).rejects.toThrow('changed during digest backfill')
  expect(manager.create).not.toHaveBeenCalled()
  expect(ctx.deferAfterCommit).not.toHaveBeenCalled()
})

it.each(['   ', '0'.repeat(65)])('refuses invalid legacy text without truncating it', async (invalid) => {
  const { ctx, manager } = fixture()
  find.mockResolvedValueOnce([company]).mockResolvedValueOnce([{ ...profile, taxId: invalid }])
  await expect(action.run(ctx)).rejects.toThrow('[internal]')
  expect(manager.create).not.toHaveBeenCalled()
  expect(ctx.deferAfterCommit).not.toHaveBeenCalled()
})

it.each([{ ...existing, value: 'other' }, { ...existing, isPrimary: false }])(
  'fails on a conflicting primary or duplicate secondary without guessing which to keep',
  async (conflict) => {
    const { ctx, manager } = fixture()
    find.mockResolvedValueOnce([company]).mockResolvedValueOnce([profile]).mockResolvedValueOnce([conflict])
    await expect(action.run(ctx)).rejects.toThrow('conflicts with the VAT ID')
    expect(manager.persist).not.toHaveBeenCalled()
    expect(manager.nativeUpdate).not.toHaveBeenCalled()
    expect(ctx.deferAfterCommit).not.toHaveBeenCalled()
  },
)

it('never copies sealed VAT IDs or hashes sealed identifier values when decryption fails', async () => {
  process.env.LOOKUP_HASH_PEPPER = 'identifier-backfill-test'
  const { ctx, manager } = fixture()
  const ciphertext = encryptWithAesGcm(taxId, generateDek()).raw
  find.mockResolvedValueOnce([company]).mockResolvedValueOnce([{ ...profile, taxId: ciphertext }])
  await expect(action.run(ctx)).rejects.toThrow('requires readable, non-empty values')
  find.mockResolvedValueOnce([company]).mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...existing, value: ciphertext }])
  await expect(action.run(ctx)).rejects.toThrow('requires readable, non-empty values')
  expect(manager.create).not.toHaveBeenCalled()
  expect(manager.nativeUpdate).not.toHaveBeenCalled()
  expect(ctx.deferAfterCommit).not.toHaveBeenCalled()
})

it('uses keyset pages for both parent locks and existing identifiers and hashes plaintext with encryption disabled', async () => {
  process.env.TENANT_DATA_ENCRYPTION = 'false'
  process.env.LOOKUP_HASH_PEPPER = 'identifier-backfill-test'
  const { ctx, manager } = fixture()
  const page = Array.from({ length: 100 }, (_, index) => ({ id: String(index).padStart(3, '0') }))
  const children = page.map(({ id }) => ({ ...existing, id, value: id, isPrimary: false, valueHash: 'v2:prior' }))
  find.mockResolvedValueOnce(page).mockResolvedValueOnce([{ entity: page[0], taxId }])
    .mockResolvedValueOnce(children).mockResolvedValueOnce([{ ...existing, companyEntityId: page[0].id, valueHash: 'v2:existing' }])
    .mockResolvedValueOnce([company]).mockResolvedValueOnce([profile]).mockResolvedValueOnce([])
  await action.run(ctx)
  expect(find.mock.calls[3][2]).toMatchObject({ ...scope, id: { $gt: '099' }, companyEntityId: { $in: page.map(({ id }) => id) } })
  expect(find.mock.calls[4][2]).toEqual({ ...scope, kind: 'company', deletedAt: null, id: { $gt: '099' } })
  expect(manager.create).toHaveBeenCalledTimes(1)
  expect(manager.create).toHaveBeenCalledWith(CustomerCompanyIdentifier, expect.objectContaining({
    companyEntityId: company.id, valueHash: hashCompanyIdentifier(taxId, scope.organizationId),
  }))
  expect(ctx.deferAfterCommit).toHaveBeenCalledTimes(1)
})

it('propagates a failed write to the ledger transaction without queuing a refresh', async () => {
  const { ctx, manager } = fixture()
  find.mockResolvedValueOnce([company]).mockResolvedValueOnce([profile]).mockResolvedValueOnce([])
  manager.flush.mockRejectedValueOnce(new Error('transaction aborted'))
  await expect(action.run(ctx)).rejects.toThrow('transaction aborted')
  expect(ctx.deferAfterCommit).not.toHaveBeenCalled()
})
