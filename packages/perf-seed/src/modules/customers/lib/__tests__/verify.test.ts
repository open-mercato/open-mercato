const findWithDecryptionMock = jest.fn()
const decryptCustomFieldValueMock = jest.fn(async (stored: unknown) => {
  if (typeof stored === 'string' && stored.startsWith('cf-enc:')) return stored.slice('cf-enc:'.length)
  return stored
})
const countScopedRowsMock = jest.fn()
const countTagsBySlugMock = jest.fn()
const selectRowsByIdsMock = jest.fn()
const selectCustomFieldRowsMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/customFieldValues', () => ({
  decryptCustomFieldValue: (...args: unknown[]) => decryptCustomFieldValueMock(args[0]),
}))

jest.mock('../insert', () => ({
  countScopedRows: (...args: unknown[]) => countScopedRowsMock(...args),
  countTagsBySlug: (...args: unknown[]) => countTagsBySlugMock(...args),
  selectRowsByIds: (...args: unknown[]) => selectRowsByIdsMock(...args),
  selectCustomFieldRows: (...args: unknown[]) => selectCustomFieldRowsMock(...args),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  CustomerCompanyProfile,
  CustomerEntity,
  CustomerInteraction,
  CustomerPersonProfile,
} from '@open-mercato/core/modules/customers/data/entities'
import type { CustomFieldDefIndex } from '../encryption'
import { ENCRYPTION_ENTITY_BY_TABLE, buildEntityBundle } from '../generator'
import type { PerfSeedDb } from '../insert'
import { emptyManifestCounts, MANIFEST_COUNT_KEYS, type ManifestCounts, type SqlRow } from '../types'
import { compareCounts, sampleEntityIndices, verifySeed } from '../verify'
import { buildTestContext } from './fixtures'

function toCamel(row: SqlRow): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(row)) {
    const camel = key.replace(/_([a-z])/g, (_, char: string) => char.toUpperCase())
    out[camel] = value
  }
  return out
}

function buildVerifyFixture(entityCount = 10) {
  const ctx = buildTestContext({ entityCount })
  const indices = sampleEntityIndices(entityCount)
  const bundles = indices.map((index) => buildEntityBundle(ctx, index))
  const entityRows = bundles.flatMap((b) => b.rows.customer_entities)
  const personRows = bundles.flatMap((b) => b.rows.customer_people)
  const companyRows = bundles.flatMap((b) => b.rows.customer_companies)
  const interactionRows = bundles.flatMap((b) => b.rows.customer_interactions.slice(0, 1))
  const cfDrafts = bundles
    .flatMap((b) => b.customFields)
    .filter((draft) => draft.entityId !== ENCRYPTION_ENTITY_BY_TABLE.customer_interactions)

  const expected: ManifestCounts = {
    ...emptyManifestCounts(),
    customer_entities: entityCount,
    customer_tags: 2,
  }
  const baseline = emptyManifestCounts()

  const customFieldDefs: CustomFieldDefIndex = new Map([
    ['customers:customer_person_profile', new Map([['buying_role', { kind: 'select', encrypted: true }]])],
    ['customers:customer_company_profile', new Map([['account_tier', { kind: 'select', encrypted: false }]])],
  ])

  const encryptedFieldMap: Record<string, string[]> = {
    [ENCRYPTION_ENTITY_BY_TABLE.customer_entities]: ['display_name', 'primary_email'],
    [ENCRYPTION_ENTITY_BY_TABLE.customer_people]: ['first_name', 'last_name'],
    [ENCRYPTION_ENTITY_BY_TABLE.customer_companies]: ['legal_name', 'brand_name'],
    [ENCRYPTION_ENTITY_BY_TABLE.customer_interactions]: ['title', 'body'],
  }

  const rawByTable: Record<string, SqlRow[]> = {
    customer_entities: entityRows.map((row) => ({ ...row, display_name: `enc:${String(row.display_name)}`, primary_email: `enc:${String(row.primary_email)}` })),
    customer_people: personRows.map((row) => ({ ...row, first_name: `enc:${String(row.first_name)}`, last_name: `enc:${String(row.last_name)}` })),
    customer_companies: companyRows.map((row) => ({ ...row, legal_name: `enc:${String(row.legal_name)}`, brand_name: `enc:${String(row.brand_name)}` })),
    customer_interactions: interactionRows.map((row) => ({ ...row, title: `enc:${String(row.title)}`, body: `enc:${String(row.body)}` })),
  }

  const cfRows: SqlRow[] = cfDrafts.map((draft) => {
    const def = customFieldDefs.get(draft.entityId)?.get(draft.fieldKey)
    const encrypted = def?.encrypted === true
    return {
      entity_id: draft.entityId,
      record_id: draft.recordId,
      field_key: draft.fieldKey,
      value_text: encrypted ? `cf-enc:${String(draft.value)}` : typeof draft.value === 'string' ? draft.value : null,
      value_multiline: null,
      value_int: typeof draft.value === 'number' && Number.isInteger(draft.value) ? draft.value : null,
      value_float: typeof draft.value === 'number' && !Number.isInteger(draft.value) ? draft.value : null,
      value_bool: typeof draft.value === 'boolean' ? draft.value : null,
    }
  })

  return { ctx, entityRows, personRows, companyRows, interactionRows, cfDrafts, cfRows, expected, baseline, customFieldDefs, encryptedFieldMap, rawByTable }
}

describe('perf seed verification', () => {
  const prevEnc = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.TENANT_DATA_ENCRYPTION = 'true'
  })

  afterAll(() => {
    if (prevEnc === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = prevEnc
  })

  it('samples evenly across entityCount and compares table counts against baseline', () => {
    expect(sampleEntityIndices(5, 100)).toEqual([0, 1, 2, 3, 4])
    expect(sampleEntityIndices(1000, 10)).toHaveLength(10)
    const expected = { ...emptyManifestCounts(), customer_entities: 100, customer_tags: 5 }
    const baseline = { ...emptyManifestCounts(), customer_entities: 10 }
    const current = { ...emptyManifestCounts(), customer_entities: 110 }
    const diffs = compareCounts(expected, baseline, current, 5)
    expect(diffs).toHaveLength(MANIFEST_COUNT_KEYS.length)
    expect(diffs.every((entry) => entry.actual === entry.expected)).toBe(true)
  })

  it('passes when counts, decrypted rows, ciphertext at rest (including customer_companies), and custom fields match', async () => {
    const fix = buildVerifyFixture(10)
    const em = { marker: 'verify-em' } as unknown as EntityManager
    const db = {} as unknown as PerfSeedDb
    const getEncryptedFieldNames = jest.fn(async (entityId: string) => fix.encryptedFieldMap[entityId] ?? [])
    const service = {
      isEnabled: () => true,
      getEncryptedFieldNames,
    } as unknown as TenantDataEncryptionService

    countScopedRowsMock.mockImplementation(async (_db: unknown, table: keyof ManifestCounts) => fix.expected[table])
    countTagsBySlugMock.mockResolvedValue(2)
    findWithDecryptionMock.mockImplementation(async (_em: unknown, entityClass: unknown) => {
      if (entityClass === CustomerEntity) return fix.entityRows.map(toCamel)
      if (entityClass === CustomerPersonProfile) return fix.personRows.map(toCamel)
      if (entityClass === CustomerCompanyProfile) return fix.companyRows.map(toCamel)
      if (entityClass === CustomerInteraction) return fix.interactionRows.map(toCamel)
      return []
    })
    selectRowsByIdsMock.mockImplementation(async (_db: unknown, table: string) => fix.rawByTable[table] ?? [])
    selectCustomFieldRowsMock.mockResolvedValue(fix.cfRows)

    const result = await verifySeed({
      ctx: fix.ctx,
      db,
      em,
      service,
      customFieldDefs: fix.customFieldDefs,
      expected: fix.expected,
      baseline: fix.baseline,
      tagSlugs: ['perf-tag-1', 'perf-tag-2'],
    })

    expect(result.ok).toBe(true)
    expect(result.failures).toEqual([])
    expect(result.checked.counts).toBe(MANIFEST_COUNT_KEYS.length)
    expect(getEncryptedFieldNames).toHaveBeenCalledWith(
      ENCRYPTION_ENTITY_BY_TABLE.customer_companies,
      fix.ctx.scope.tenantId,
      fix.ctx.scope.organizationId,
      { ignoreRuntimeHealth: true, em },
    )
    expect(selectRowsByIdsMock).toHaveBeenCalledWith(db, 'customer_companies', fix.ctx.scope, expect.any(Array))
  })

  it('detects plaintext stored on customer_companies even when KMS reports unhealthy (isEnabled=false)', async () => {
    const fix = buildVerifyFixture(10)
    const em = { marker: 'verify-em' } as unknown as EntityManager
    const db = {} as unknown as PerfSeedDb
    const getEncryptedFieldNames = jest.fn(async (entityId: string) => fix.encryptedFieldMap[entityId] ?? [])
    const unhealthyService = {
      isEnabled: () => false,
      getEncryptedFieldNames,
    } as unknown as TenantDataEncryptionService

    countScopedRowsMock.mockImplementation(async (_db: unknown, table: keyof ManifestCounts) => fix.expected[table])
    countTagsBySlugMock.mockResolvedValue(2)
    findWithDecryptionMock.mockImplementation(async (_em: unknown, entityClass: unknown) => {
      if (entityClass === CustomerEntity) return fix.entityRows.map(toCamel)
      if (entityClass === CustomerPersonProfile) return fix.personRows.map(toCamel)
      if (entityClass === CustomerCompanyProfile) return fix.companyRows.map(toCamel)
      if (entityClass === CustomerInteraction) return fix.interactionRows.map(toCamel)
      return []
    })
    // Leave customer_companies.legal_name as plaintext
    selectRowsByIdsMock.mockImplementation(async (_db: unknown, table: string) => {
      if (table === 'customer_companies') return fix.companyRows
      return fix.rawByTable[table] ?? []
    })
    selectCustomFieldRowsMock.mockResolvedValue(fix.cfRows)

    const result = await verifySeed({
      ctx: fix.ctx,
      db,
      em,
      service: unhealthyService,
      customFieldDefs: fix.customFieldDefs,
      expected: fix.expected,
      baseline: fix.baseline,
      tagSlugs: ['perf-tag-1', 'perf-tag-2'],
    })

    expect(result.ok).toBe(false)
    expect(result.failures.some((f) => f.includes('customer_companies.legal_name: stored as plaintext'))).toBe(true)
  })

  it('fails closed when encryption is enabled by env but encryption service is null, and reports count and custom field mismatches', async () => {
    const fix = buildVerifyFixture(10)
    const em = { marker: 'verify-em' } as unknown as EntityManager
    const db = {} as unknown as PerfSeedDb

    countScopedRowsMock.mockImplementation(async (_db: unknown, table: keyof ManifestCounts) => (
      table === 'customer_entities' ? fix.expected[table] - 1 : fix.expected[table]
    ))
    countTagsBySlugMock.mockResolvedValue(2)
    findWithDecryptionMock.mockImplementation(async (_em: unknown, entityClass: unknown) => {
      if (entityClass === CustomerEntity) return fix.entityRows.map(toCamel)
      if (entityClass === CustomerPersonProfile) return fix.personRows.map(toCamel)
      if (entityClass === CustomerCompanyProfile) return fix.companyRows.map(toCamel)
      if (entityClass === CustomerInteraction) return fix.interactionRows.map(toCamel)
      return []
    })
    // Drop first custom field row and corrupt second
    const badCfRows = fix.cfRows.slice(1).map((row, idx) => (
      idx === 0 ? { ...row, value_text: 'wrong-value', value_int: null, value_float: null, value_bool: null } : row
    ))
    selectCustomFieldRowsMock.mockResolvedValue(badCfRows)

    const result = await verifySeed({
      ctx: fix.ctx,
      db,
      em,
      service: null,
      customFieldDefs: fix.customFieldDefs,
      expected: fix.expected,
      baseline: fix.baseline,
      tagSlugs: ['perf-tag-1', 'perf-tag-2'],
    })

    expect(result.ok).toBe(false)
    expect(result.failures.some((f) => f.includes('count customer_entities: expected 10, found 9'))).toBe(true)
    expect(result.failures.some((f) => f.includes('TenantDataEncryptionService is unavailable'))).toBe(true)
    expect(result.failures.some((f) => f.includes('custom_field_values: missing'))).toBe(true)
  })

  it('detects encrypted custom fields stored as plaintext while tenant data encryption is enabled', async () => {
    const fix = buildVerifyFixture(10)
    const encryptedDraft = fix.cfDrafts.find(
      (draft) => fix.customFieldDefs.get(draft.entityId)?.get(draft.fieldKey)?.encrypted === true,
    )
    expect(encryptedDraft).toBeDefined()

    const em = { marker: 'verify-em' } as unknown as EntityManager
    const db = {} as unknown as PerfSeedDb
    const service = {
      isEnabled: () => true,
      getEncryptedFieldNames: jest.fn(async (entityId: string) => fix.encryptedFieldMap[entityId] ?? []),
    } as unknown as TenantDataEncryptionService

    countScopedRowsMock.mockImplementation(async (_db: unknown, table: keyof ManifestCounts) => fix.expected[table])
    countTagsBySlugMock.mockResolvedValue(2)
    findWithDecryptionMock.mockImplementation(async (_em: unknown, entityClass: unknown) => {
      if (entityClass === CustomerEntity) return fix.entityRows.map(toCamel)
      if (entityClass === CustomerPersonProfile) return fix.personRows.map(toCamel)
      if (entityClass === CustomerCompanyProfile) return fix.companyRows.map(toCamel)
      if (entityClass === CustomerInteraction) return fix.interactionRows.map(toCamel)
      return []
    })
    selectRowsByIdsMock.mockImplementation(async (_db: unknown, table: string) => fix.rawByTable[table] ?? [])
    // Store the encrypted custom field as plaintext (as would happen under OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext)
    const plaintextCfRows = fix.cfRows.map((row) => (
      row.entity_id === encryptedDraft!.entityId
        && row.record_id === encryptedDraft!.recordId
        && row.field_key === encryptedDraft!.fieldKey
        ? { ...row, value_text: String(encryptedDraft!.value) }
        : row
    ))
    selectCustomFieldRowsMock.mockResolvedValue(plaintextCfRows)

    const result = await verifySeed({
      ctx: fix.ctx,
      db,
      em,
      service,
      customFieldDefs: fix.customFieldDefs,
      expected: fix.expected,
      baseline: fix.baseline,
      tagSlugs: ['perf-tag-1', 'perf-tag-2'],
    })

    expect(result.ok).toBe(false)
    expect(
      result.failures.some((f) =>
        f.includes(`custom_field_values: ${encryptedDraft!.entityId}.${encryptedDraft!.fieldKey} for ${encryptedDraft!.recordId} stored as plaintext`),
      ),
    ).toBe(true)
  })
})
