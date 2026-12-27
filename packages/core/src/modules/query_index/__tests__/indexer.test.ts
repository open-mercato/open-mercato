import { buildIndexDoc, upsertIndexRow, markDeleted, reindexSearchTokensForRecord } from '../../query_index/lib/indexer'
import { upsertIndexBatch } from '../../query_index/lib/batch'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { encryptIndexDocForStorage } from '@open-mercato/shared/lib/encryption/indexDoc'
import { buildIndexDocument, type AggregateSearchOptions } from '../lib/document'
import { registerSearchModuleConfigs } from '@open-mercato/shared/modules/search'
import type { EntityManager } from '@mikro-orm/postgresql'
import { recordIndexerError } from '@open-mercato/shared/lib/indexers/error-log'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { getEntityIds, registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import handleDeleteOne from '../subscribers/delete_one'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { setSearchTokenStorageModeForTests } from '@open-mercato/shared/lib/search/storageMode'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'

jest.mock('@open-mercato/shared/lib/indexers/error-log', () => ({
  recordIndexerError: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/customFieldValues', () => ({
  resolveTenantEncryptionService: jest.fn(),
}))

// Lets a single test force the aggregate-search-field step to throw while every other test
// keeps the real implementation. The `mock` prefix is what allows jest's hoisted factory to
// close over it.
let mockAggregateOverride: ((doc: Record<string, unknown>) => Record<string, unknown>) | null = null

jest.mock('../lib/document', () => {
  const actual = jest.requireActual('../lib/document')
  return {
    ...actual,
    attachAggregateSearchField: (doc: Record<string, unknown>, options?: AggregateSearchOptions) => (
      mockAggregateOverride ? mockAggregateOverride(doc) : actual.attachAggregateSearchField(doc, options)
    ),
  }
})

type TableData = {
  baseTable: string
  baseRows: any[]
  cfValues: any[]
  cfDefs?: any[]
  indexRows?: any[]
  tokenDeleteError?: Error
}

function createFakeKysely(data: TableData) {
  setSearchTokenStorageModeForTests('legacy_v1')
  const inserts: any[] = []
  const updates: any[] = []
  const deletes: any[] = []
  const transactions: any[] = []
  const indexRows = Array.isArray(data.indexRows) ? [...data.indexRows] : []
  let tokenDeleteError = data.tokenDeleteError

  const makeExecutor = (onResolve: () => any): any => {
    const exec = async () => onResolve()
    return exec
  }

  const makeSelect = (table: string): any => {
    const state = {
      where: [] as any[],
      selects: [] as any[],
    }
    const chain: any = {
      _ops: state,
      select: (..._cols: any[]) => chain,
      selectAll: () => chain,
      distinct: () => chain,
      where: (..._args: any[]) => { state.where.push(_args); return chain },
      orderBy: () => chain,
      limit: () => chain,
      offset: () => chain,
      groupBy: () => chain,
      executeTakeFirst: async () => {
        if (table === data.baseTable) return data.baseRows[0]
        if (table === 'entity_indexes') return indexRows[0]
        if (table === 'entity_translations') return undefined
        return undefined
      },
      execute: async () => {
        if (table === 'custom_field_values') return data.cfValues
        if (table === 'custom_field_defs') return data.cfDefs ?? []
        if (table === data.baseTable) return data.baseRows
        return []
      },
    }
    return chain
  }

  const makeInsert = (table: string): any => {
    const entry: any = { table, payload: null, conflictColumns: null, merge: null }
    inserts.push(entry)
    const chain: any = {
      values: (payload: any) => { entry.payload = payload; return chain },
      onConflict: (cb: any) => {
        const ocBuilder: any = {
          columns: (cols: string[]) => { entry.conflictColumns = cols; return ocBuilder },
          doUpdateSet: (merge: any) => { entry.merge = merge; return ocBuilder },
        }
        cb(ocBuilder)
        return chain
      },
      returning: () => chain,
      execute: async () => (table === 'entity_indexes' ? [] : []),
      executeTakeFirst: async () => ({ numInsertedOrUpdatedRows: 1 }),
    }
    return chain
  }

  const makeUpdate = (table: string): any => {
    const entry: any = { table, payload: null, where: [] as any[] }
    updates.push(entry)
    const chain: any = {
      set: (payload: any) => { entry.payload = payload; return chain },
      where: (...args: any[]) => { entry.where.push(args); return chain },
      execute: async () => [{ numUpdatedRows: 1n }],
      executeTakeFirst: async () => ({ numUpdatedRows: 1n }),
    }
    return chain
  }

  const makeDelete = (table: string): any => {
    const entry: any = { table, where: [] as any[] }
    deletes.push(entry)
    const chain: any = {
      where: (...args: any[]) => { entry.where.push(args); return chain },
      execute: async () => {
        if (table === 'search_tokens' && tokenDeleteError) throw tokenDeleteError
        if (table === 'entity_indexes') indexRows.length = 0
        return [{ numDeletedRows: 1n }]
      },
    }
    return chain
  }

  const db: any = {
    selectFrom: (table: any) => makeSelect(String(table)),
    insertInto: (table: any) => makeInsert(String(table)),
    updateTable: (table: any) => makeUpdate(String(table)),
    deleteFrom: (table: any) => makeDelete(String(table)),
    transaction: () => ({
      execute: async (fn: (trx: any) => Promise<any>) => {
        transactions.push({})
        return fn(db)
      },
    }),
  }

  return { db, inserts, updates, deletes, transactions, clearTokenDeleteError: () => { tokenDeleteError = undefined } }
}

const resolveEncryptionMock = resolveTenantEncryptionService as jest.Mock

describe('Indexer', () => {
  beforeEach(() => {
    resolveEncryptionMock.mockReset()
    mockAggregateOverride = null
    jest.mocked(recordIndexerError).mockClear()
    jest.mocked(reportTelemetryError).mockClear()
  })

  test('buildIndexDoc composes base row and custom fields (singleton and arrays)', async () => {
    const fake = createFakeKysely({
      baseTable: 'todos',
      baseRows: [{ id: '1', title: 'A', organization_id: 'org1', tenant_id: 't1' }],
      cfValues: [
        { field_key: 'vip', value_bool: true },
        { field_key: 'tags', value_text: 'a' },
        { field_key: 'tags', value_text: 'b' },
      ],
    })
    const em: any = { getKysely: () => fake.db }
    const doc = await buildIndexDoc(em, { entityType: 'example:todo', recordId: '1', organizationId: 'org1', tenantId: 't1' })
    expect(doc).toBeTruthy()
    expect(doc!.id).toBe('1')
    expect(doc!['cf:vip']).toBe(true)
    expect(doc!['cf:tags']).toEqual(['a', 'b'])
    expect(doc!.search_text).toContain('A')
    expect(doc!.search_text).toContain('b')
  })

  test('excludes CRM lookup digests from the document and aggregate, including values added by encryption', async () => {
    const fake = createFakeKysely({
      baseTable: 'customer_entities',
      baseRows: [{ id: '1', display_name: 'Visible Name', primary_email_hash: 'persisted-digest' }],
      cfValues: [],
    })
    const encryptEntityPayload = jest.fn(async (_entityId: string, payload: Record<string, unknown>) => ({
      ...payload,
      primary_email_hash: 'generated-digest',
    }))
    resolveEncryptionMock.mockReturnValue({ isEnabled: () => true, encryptEntityPayload })

    const doc = await buildIndexDoc(
      { getKysely: () => fake.db } as unknown as Parameters<typeof buildIndexDoc>[0],
      { entityType: 'customers:customer_entity', recordId: '1', organizationId: 'org1', tenantId: 't1' },
    )

    expect(encryptEntityPayload).toHaveBeenCalled()
    expect(doc).not.toHaveProperty('primary_email_hash')
    expect(doc?.search_text).toBe('Visible Name')
  })

  test('customer document builders keep the phone digest private', async () => {
    const digest = 'v2:private-lookup'
    const row = { id: '1', display_name: 'Name', primary_phone_digits_hash: digest }
    const fake = createFakeKysely({ baseTable: 'customer_entities', baseRows: [row], cfValues: [] })
    const em = { getKysely: () => fake.db } as unknown as Parameters<typeof buildIndexDoc>[0]

    const incremental = await buildIndexDoc(em, {
      entityType: 'customers:customer_entity',
      recordId: '1',
    })
    expect(incremental).toMatchObject({ id: '1', search_text: 'Name' })
    expect(incremental).not.toHaveProperty('primary_phone_digits_hash')

    const batch = buildIndexDocument(row, [], {}, { entityType: 'customers:customer_person_profile' })
    expect(batch).toMatchObject({ id: '1', search_text: 'Name' })
    expect(batch).not.toHaveProperty('primary_phone_digits_hash')
  })

  test.each(['event', 'batch'] as const)('filters the final JSON document on the %s path', async (path) => {
    const encryptionToggle = process.env.TENANT_DATA_ENCRYPTION
    const configuredBlocklist = process.env.OM_SEARCH_FIELD_BLOCKLIST
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.OM_SEARCH_FIELD_BLOCKLIST = 'private_note,example:todo@description'
    try {
      const entityType = 'example:todo'
      const tenantId = 'tenant1'
      const organizationId = 'org1'
      const row = {
        id: '1',
        tenant_id: tenantId,
        organization_id: organizationId,
        title: 'Visible title',
        description: 'A presenter field',
        password_hash: 'synthetic digest',
        private_note: 'synthetic note',
        lookup_value: 'legacy plaintext fixture',
        'cf:secret_label': 'Custom value',
        'l10n:pl:secret_label': 'Translated value',
      }
      const fake = createFakeKysely({ baseTable: 'todos', baseRows: [row], cfValues: [] })
      const em = { getKysely: () => fake.db } as unknown as EntityManager
      const dek = { tenantId, key: Buffer.alloc(32, 7).toString('base64'), fetchedAt: Date.now() }
      const service = new TenantDataEncryptionService({
        execute: async () => [{
          entity_id: entityType,
          tenant_id: tenantId,
          organization_id: organizationId,
          fields_json: [{ field: 'lookup_value', hashField: 'lookup_value_hash' }],
        }],
      } as unknown as EntityManager, {
        kms: {
          isHealthy: () => true,
          getTenantDek: async () => dek,
          createTenantDek: async () => dek,
        },
        isolatedKeyCache: true,
      })
      const encrypt = jest.spyOn(service, 'encryptEntityPayload')
      resolveEncryptionMock.mockReturnValue(service)

      if (path === 'event') {
        await upsertIndexRow(em, { entityType, recordId: row.id, tenantId, organizationId, deferSearchTokens: true })
      } else {
        await upsertIndexBatch(fake.db, entityType, [row], { tenantId, organizationId }, {
          encryptDoc: (type, doc, scope) => encryptIndexDocForStorage(type, doc, scope, service),
        })
      }

      const encrypted = await encrypt.mock.results[0].value
      expect(encrypted).toHaveProperty('lookup_value_hash', expect.any(String))
      const insert = fake.inserts.find((entry) => entry.table === 'entity_indexes')
      const payload = path === 'event' ? insert?.payload : insert?.payload[0]
      expect(payload).toBeDefined()
      const stored = JSON.parse(payload.doc.toOperationNode().parameters[0].value)
      expect(stored).toMatchObject({
        id: row.id,
        organization_id: organizationId,
        tenant_id: tenantId,
        title: row.title,
        description: row.description,
        lookup_value: encrypted.lookup_value,
        'cf:secret_label': row['cf:secret_label'],
        'l10n:pl:secret_label': row['l10n:pl:secret_label'],
      })
      expect(stored.lookup_value).not.toBe(row.lookup_value)
      expect(stored).not.toHaveProperty('password_hash')
      expect(stored).not.toHaveProperty('private_note')
      expect(stored).not.toHaveProperty('lookup_value_hash')
      if (path === 'event') {
        expect(insert.merge.doc).toBe(payload.doc)
        expect(fake.deletes).toEqual([])
      }
    } finally {
      if (encryptionToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = encryptionToggle
      if (configuredBlocklist === undefined) delete process.env.OM_SEARCH_FIELD_BLOCKLIST
      else process.env.OM_SEARCH_FIELD_BLOCKLIST = configuredBlocklist
    }
  })

  test('buildIndexDoc preserves a singleton value as an array for multi custom fields', async () => {
    const fake = createFakeKysely({
      baseTable: 'todos',
      baseRows: [{ id: '1', title: 'A', organization_id: 'org1', tenant_id: 't1' }],
      cfValues: [{ field_key: 'labels', value_text: 'qa-label' }],
      cfDefs: [{ key: 'labels', config_json: { multi: true } }],
    })
    const em: any = { getKysely: () => fake.db }

    const doc = await buildIndexDoc(em, {
      entityType: 'example:todo',
      recordId: '1',
      organizationId: 'org1',
      tenantId: 't1',
    })

    expect(doc?.['cf:labels']).toEqual(['qa-label'])
  })

  test('buildIndexDoc applies the entity-scoped aggregate field blocklist', async () => {
    const originalBlocklist = process.env.OM_SEARCH_FIELD_BLOCKLIST
    process.env.OM_SEARCH_FIELD_BLOCKLIST = 'example:todo@title'
    try {
      const fake = createFakeKysely({
        baseTable: 'todos',
        baseRows: [{
          id: '1',
          title: 'Blocked title',
          description: 'Visible description',
          organization_id: 'org1',
          tenant_id: 't1',
        }],
        cfValues: [],
      })
      const em: any = { getKysely: () => fake.db }

      const doc = await buildIndexDoc(em, {
        entityType: 'example:todo',
        recordId: '1',
        organizationId: 'org1',
        tenantId: 't1',
      })

      expect(doc?.search_text).toContain('Visible description')
      expect(doc?.search_text).not.toContain('Blocked title')
    } finally {
      if (originalBlocklist === undefined) delete process.env.OM_SEARCH_FIELD_BLOCKLIST
      else process.env.OM_SEARCH_FIELD_BLOCKLIST = originalBlocklist
    }
  })

  test('buildIndexDoc keeps encrypted payload (no decryption on write)', async () => {
    resolveEncryptionMock.mockReturnValue({
      isEnabled: () => true,
      decryptEntityPayload: async (_entityId: string, payload: Record<string, unknown>) => ({
        ...payload,
        title: 'Decrypted',
      }),
    })
    const fake = createFakeKysely({
      baseTable: 'todos',
      baseRows: [{ id: '1', title: 'Encrypted', organization_id: 'org1', tenant_id: 't1' }],
      cfValues: [{ field_key: 'secret', value_text: 'enc' }],
    })
    const em: any = { getKysely: () => fake.db }
    const doc = await buildIndexDoc(em, { entityType: 'example:todo', recordId: '1', organizationId: 'org1', tenantId: 't1' })
    expect(doc).toBeTruthy()
    expect(doc!.title).toBe('Encrypted')
    expect(doc!['cf:secret']).toBe('enc')
  })

  test('buildIndexDoc returns the encrypted document when encryption succeeds', async () => {
    resolveEncryptionMock.mockReturnValue({
      isEnabled: () => true,
      encryptEntityPayload: async (_entityId: string, payload: Record<string, unknown>) => ({
        ...payload,
        title: 'enc:A',
      }),
    })
    const fake = createFakeKysely({
      baseTable: 'todos',
      baseRows: [{ id: '1', title: 'A', organization_id: 'org1', tenant_id: 't1' }],
      cfValues: [],
    })
    const em: any = { getKysely: () => fake.db }
    const doc = await buildIndexDoc(em, { entityType: 'example:todo', recordId: '1', organizationId: 'org1', tenantId: 't1' })
    expect(doc!.title).toBe('enc:A')
  })

  test('buildIndexDoc rejects instead of returning the plaintext document when encryption throws', async () => {
    resolveEncryptionMock.mockReturnValue({
      isEnabled: () => true,
      encryptEntityPayload: async () => { throw new Error('kms unavailable') },
    })
    const fake = createFakeKysely({
      baseTable: 'todos',
      baseRows: [{ id: '1', title: 'Sensitive', organization_id: 'org1', tenant_id: 't1' }],
      cfValues: [{ field_key: 'secret', value_text: 'plaintext-secret' }],
    })
    const em: any = { getKysely: () => fake.db }
    await expect(
      buildIndexDoc(em, { entityType: 'example:todo', recordId: '1', organizationId: 'org1', tenantId: 't1' }),
    ).rejects.toThrow('kms unavailable')
  })

  test('upsertIndexRow writes nothing and keeps the existing row when encryption throws', async () => {
    resolveEncryptionMock.mockReturnValue({
      isEnabled: () => true,
      encryptEntityPayload: async () => { throw new Error('kms unavailable') },
    })
    const fake = createFakeKysely({
      baseTable: 'todos',
      baseRows: [{ id: '1', title: 'Sensitive', organization_id: 'org1', tenant_id: 't1' }],
      cfValues: [],
      indexRows: [{ entity_type: 'example:todo', entity_id: '1', organization_id: 'org1', deleted_at: null }],
    })
    const em: any = { getKysely: () => fake.db }
    await expect(
      upsertIndexRow(em, { entityType: 'example:todo', recordId: '1', organizationId: 'org1', tenantId: 't1' }),
    ).rejects.toThrow('kms unavailable')
    // No plaintext document reaches `entity_indexes`, and the healthy row is not treated as
    // a missing record and deleted.
    expect(fake.inserts.filter((entry) => entry.table === 'entity_indexes')).toHaveLength(0)
    expect(fake.updates.filter((entry) => entry.table === 'entity_indexes')).toHaveLength(0)
    expect(fake.deletes.filter((entry) => entry.table === 'entity_indexes')).toHaveLength(0)
  })

  describe('with a real encryption service and no tenant key', () => {
    const originalEnv = { ...process.env }
    const unhealthyKms: KmsService = {
      isHealthy: () => false,
      getTenantDek: async () => null,
      createTenantDek: async () => null,
      getCachedTenantDek: () => null,
    }
    const mapEm = {
      execute: async (_sql: string, params: unknown[]) => [
        { entity_id: params[0], tenant_id: null, organization_id: null, fields_json: [{ field: 'title' }] },
      ],
      getComparator: () => undefined,
      getMetadata: () => undefined,
    }

    beforeEach(() => {
      process.env.TENANT_DATA_ENCRYPTION = 'yes'
      delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
      delete process.env.OM_KMS_DRIVER
      resolveEncryptionMock.mockReturnValue(
        new TenantDataEncryptionService(mapEm as never, { kms: unhealthyKms, isolatedKeyCache: true }),
      )
    })

    afterAll(() => {
      process.env = { ...originalEnv }
    })

    test('upsertIndexRow writes no row under reject and never a plaintext document', async () => {
      const fake = createFakeKysely({
        baseTable: 'todos',
        baseRows: [{ id: '1', title: 'Sensitive', organization_id: 'org1', tenant_id: 't1' }],
        cfValues: [],
      })
      const em: any = { getKysely: () => fake.db }
      await expect(
        upsertIndexRow(em, { entityType: 'example:todo', recordId: '1', organizationId: 'org1', tenantId: 't1' }),
      ).rejects.toMatchObject({ status: 503, code: 'ENCRYPTION_UNAVAILABLE' })
      expect(fake.inserts.filter((entry) => entry.table === 'entity_indexes')).toHaveLength(0)
      expect(fake.updates.filter((entry) => entry.table === 'entity_indexes')).toHaveLength(0)
      expect(JSON.stringify(fake.inserts)).not.toContain('Sensitive')
    })
  })

  test('buildIndexDoc surfaces an aggregate-search-field failure instead of skipping encryption', async () => {
    mockAggregateOverride = () => { throw new TypeError('scoped.includes is not a function') }
    const encryptEntityPayload = jest.fn()
    resolveEncryptionMock.mockReturnValue({ isEnabled: () => true, encryptEntityPayload })
    const fake = createFakeKysely({
      baseTable: 'todos',
      baseRows: [{ id: '1', title: 'Sensitive', organization_id: 'org1', tenant_id: 't1' }],
      cfValues: [],
    })
    const em: any = { getKysely: () => fake.db }
    await expect(
      buildIndexDoc(em, { entityType: 'example:todo', recordId: '1', organizationId: 'org1', tenantId: 't1' }),
    ).rejects.toThrow('scoped.includes is not a function')
    expect(encryptEntityPayload).not.toHaveBeenCalled()
  })

  test('upsertIndexRow inserts or merges index row with built doc', async () => {
    const fake = createFakeKysely({
      baseTable: 'todos',
      baseRows: [{ id: '1', title: 'A' }],
      cfValues: [{ field_key: 'vip', value_bool: false }],
    })
    const em: any = { getKysely: () => fake.db }
    await upsertIndexRow(em, { entityType: 'example:todo', recordId: '1', organizationId: 'org1', tenantId: 't1' })
    const lastInsert = fake.inserts[fake.inserts.length - 1]
    expect(lastInsert.table).toBe('entity_indexes')
    expect(lastInsert.conflictColumns).toEqual(['entity_type', 'entity_id', 'organization_id_coalesced'])
    expect(lastInsert.payload.entity_type).toBe('example:todo')
    expect(lastInsert.payload.entity_id).toBe('1')
    expect(lastInsert.payload.organization_id).toBe('org1')
    expect(lastInsert.payload.tenant_id).toBe('t1')
    // merge payload contains the doc stamp via raw sql fragment (JSON); presence suffices here
    expect(lastInsert.merge).toBeTruthy()
    expect(lastInsert.merge.index_version).toBe(1)
  })

  test('upsertIndexRow uses an explicit search token doc when provided', async () => {
    const fake = createFakeKysely({
      baseTable: 'todos',
      baseRows: [{ id: '1', title: 'x' }],
      cfValues: [],
    })
    const em: any = { getKysely: () => fake.db }

    await upsertIndexRow(em, {
      entityType: 'example:todo',
      recordId: '1',
      organizationId: 'org1',
      tenantId: 't1',
      searchTokenDoc: { title: 'Plain Title' },
    })

    const tokenInserts = fake.inserts.filter((entry) => entry.table === 'search_tokens')
    expect(tokenInserts.length).toBeGreaterThan(0)
    const tokenPayloads = tokenInserts.flatMap((entry) => {
      if (Array.isArray(entry.payload)) return entry.payload
      return entry.payload ? [entry.payload] : []
    })
    expect(tokenPayloads).toEqual(expect.arrayContaining([
      expect.objectContaining({
        entity_type: 'example:todo',
        entity_id: '1',
        field: 'title',
      }),
    ]))
  })

  test('upsertIndexRow with deferSearchTokens updates the projection but skips token writes', async () => {
    const fake = createFakeKysely({
      baseTable: 'todos',
      baseRows: [{ id: '1', title: 'x' }],
      cfValues: [],
    })
    const em: any = { getKysely: () => fake.db }

    await upsertIndexRow(em, {
      entityType: 'example:todo',
      recordId: '1',
      organizationId: 'org1',
      tenantId: 't1',
      searchTokenDoc: { title: 'Plain Title' },
      deferSearchTokens: true,
    })

    const projectionInserts = fake.inserts.filter((entry) => entry.table === 'entity_indexes')
    expect(projectionInserts.length).toBeGreaterThan(0)
    const tokenInserts = fake.inserts.filter((entry) => entry.table === 'search_tokens')
    const tokenDeletes = fake.deletes.filter((entry) => entry.table === 'search_tokens')
    expect(tokenInserts.length).toBe(0)
    expect(tokenDeletes.length).toBe(0)
  })

  test('reindexSearchTokensForRecord writes tokens for a provided doc', async () => {
    const fake = createFakeKysely({ baseTable: 'todos', baseRows: [{ id: '1', title: 'x' }], cfValues: [] })
    const em: any = { getKysely: () => fake.db }

    await reindexSearchTokensForRecord(em, {
      entityType: 'example:todo',
      recordId: '1',
      organizationId: 'org1',
      tenantId: 't1',
      doc: { id: '1', title: 'x' },
      searchTokenDoc: { title: 'Plain Title' },
    })

    const tokenInserts = fake.inserts.filter((entry) => entry.table === 'search_tokens')
    expect(tokenInserts.length).toBeGreaterThan(0)
  })

  describe('reindexSearchTokensForRecord with a shouldIndex gate', () => {
    const runGated = async (shouldIndex: (ctx: any) => boolean | Promise<boolean>) => {
      const fake = createFakeKysely({ baseTable: 'todos', baseRows: [{ id: '1', title: 'x' }], cfValues: [] })
      const em: any = { getKysely: () => fake.db }
      const gate = jest.fn(shouldIndex)
      registerSearchModuleConfigs([{ entities: [{ entityId: 'example:todo', shouldIndex: gate }] }])
      try {
        await reindexSearchTokensForRecord(em, {
          entityType: 'example:todo',
          recordId: '1',
          organizationId: 'org1',
          tenantId: 't1',
          doc: { id: '1', title: 'x' },
          searchTokenDoc: { title: 'Plain Title', 'cf:priority': 'high' },
        })
      } finally {
        registerSearchModuleConfigs([])
      }
      return {
        gate,
        tokenInserts: fake.inserts.filter((entry) => entry.table === 'search_tokens'),
        tokenDeletes: fake.deletes.filter((entry) => entry.table === 'search_tokens'),
      }
    }

    test('writes tokens for a record the gate accepts, passing a search build context', async () => {
      const { gate, tokenInserts } = await runGated(() => true)

      expect(tokenInserts.length).toBeGreaterThan(0)
      expect(gate).toHaveBeenCalledTimes(1)
      const context = gate.mock.calls[0][0]
      expect(context.record).toEqual(expect.objectContaining({ title: 'Plain Title' }))
      expect(context.customFields).toEqual({ priority: 'high' })
      expect(context.tenantId).toBe('t1')
      expect(context.organizationId).toBe('org1')
      expect(typeof context.queryEngine?.query).toBe('function')
    })

    test('deletes the tokens of a record the gate rejects', async () => {
      const { tokenInserts, tokenDeletes } = await runGated(() => false)

      expect(tokenInserts).toHaveLength(0)
      expect(tokenDeletes.length).toBeGreaterThan(0)
    })

    test('fails closed when the gate throws', async () => {
      const { tokenInserts, tokenDeletes } = await runGated(() => {
        throw new Error('lookup failed')
      })

      expect(tokenInserts).toHaveLength(0)
      expect(tokenDeletes.length).toBeGreaterThan(0)
    })
  })

  test('reindexSearchTokensForRecord reuses an injected transaction for token replacement', async () => {
    const fake = createFakeKysely({ baseTable: 'todos', baseRows: [{ id: '1', title: 'x' }], cfValues: [] })
    const em: any = { getKysely: () => fake.db }

    await reindexSearchTokensForRecord(em, {
      entityType: 'example:todo',
      recordId: '1',
      organizationId: 'org1',
      tenantId: 't1',
      doc: { id: '1', title: 'x' },
      searchTokenDoc: { title: 'Plain Title' },
      trx: fake.db,
    })

    expect(fake.transactions).toHaveLength(0)
    expect(fake.inserts.some((entry) => entry.table === 'search_tokens')).toBe(true)
  })

  test('reindexSearchTokensForRecord clears tokens when doc is null', async () => {
    const fake = createFakeKysely({ baseTable: 'todos', baseRows: [], cfValues: [] })
    const em: any = { getKysely: () => fake.db }

    await reindexSearchTokensForRecord(em, {
      entityType: 'example:todo',
      recordId: '1',
      organizationId: 'org1',
      tenantId: 't1',
      doc: null,
    })

    const tokenDeletes = fake.deletes.filter((entry) => entry.table === 'search_tokens')
    expect(tokenDeletes.length).toBeGreaterThan(0)
    const tokenInserts = fake.inserts.filter((entry) => entry.table === 'search_tokens')
    expect(tokenInserts.length).toBe(0)
  })

  test('reindexSearchTokensForRecord reuses an injected transaction for token deletion', async () => {
    const fake = createFakeKysely({ baseTable: 'todos', baseRows: [], cfValues: [] })
    const em: any = { getKysely: () => fake.db }

    await reindexSearchTokensForRecord(em, {
      entityType: 'example:todo',
      recordId: '1',
      organizationId: 'org1',
      tenantId: 't1',
      doc: null,
      trx: fake.db,
    })

    expect(fake.transactions).toHaveLength(0)
    expect(fake.deletes.some((entry) => entry.table === 'search_tokens')).toBe(true)
  })

  test('upsertIndexRow removes index row when base row missing', async () => {
    const fake = createFakeKysely({
      baseTable: 'todos',
      baseRows: [],
      cfValues: [],
      indexRows: [{ entity_type: 'example:todo', entity_id: 'x', organization_id: 'org1', deleted_at: null }],
    })
    const em: any = { getKysely: () => fake.db }
    await upsertIndexRow(em, { entityType: 'example:todo', recordId: 'x', organizationId: 'org1' })
    const lastDelete = fake.deletes[fake.deletes.length - 1]
    expect(lastDelete.table).toBe('entity_indexes')
    // Verify scoping via where-args contains entity_type and entity_id
    const flatArgs = lastDelete.where.flat(2).map((v: unknown) => String(v))
    expect(flatArgs).toEqual(expect.arrayContaining(['entity_type', 'example:todo']))
    expect(flatArgs).toEqual(expect.arrayContaining(['entity_id', 'x']))
  })

  test('upsertIndexRow reuses an injected transaction for projection and token writes', async () => {
    const fake = createFakeKysely({
      baseTable: 'todos',
      baseRows: [{ id: '1', title: 'x' }],
      cfValues: [],
    })
    const em: any = { getKysely: () => fake.db }

    await upsertIndexRow(em, {
      entityType: 'example:todo',
      recordId: '1',
      organizationId: 'org1',
      tenantId: 't1',
      searchTokenDoc: { title: 'Plain Title' },
      trx: fake.db,
    })

    expect(fake.transactions).toHaveLength(0)
    expect(fake.inserts.some((entry) => entry.table === 'entity_indexes')).toBe(true)
    expect(fake.inserts.some((entry) => entry.table === 'search_tokens')).toBe(true)
  })

  test('markDeleted removes index row', async () => {
    const fake = createFakeKysely({
      baseTable: 'todos',
      baseRows: [],
      cfValues: [],
      indexRows: [{ entity_type: 'example:todo', entity_id: '1', organization_id: 'org1', deleted_at: null }],
    })
    const em: any = { getKysely: () => fake.db }
    await markDeleted(em, { entityType: 'example:todo', recordId: '1', organizationId: 'org1' })
    const del = fake.deletes[fake.deletes.length - 1]
    expect(del.table).toBe('entity_indexes')
  })

  test('markDeleted deletes entity_indexes before search_tokens when given a shared transaction', async () => {
    const fake = createFakeKysely({
      baseTable: 'todos',
      baseRows: [],
      cfValues: [],
      indexRows: [{ entity_type: 'example:todo', entity_id: '1', organization_id: 'org1', deleted_at: null }],
    })
    const em: any = { getKysely: () => fake.db }
    await markDeleted(em, {
      entityType: 'example:todo',
      recordId: '1',
      organizationId: 'org1',
      trx: fake.db,
    })
    expect(fake.deletes.map((entry) => entry.table)).toEqual(['entity_indexes', 'search_tokens'])
  })

  test('delete subscriber preserves the projection for retry when token cleanup fails', async () => {
    const failure = new Error('token cleanup unavailable')
    const fake = createFakeKysely({
      baseTable: 'todos', baseRows: [], cfValues: [],
      indexRows: [{ deleted_at: null }], tokenDeleteError: failure,
    })
    const metadata = {
      className: 'Todo', tableName: 'todos',
      properties: {
        tenantId: { fieldNames: ['tenant_id'] },
        organizationId: { fieldNames: ['organization_id'] },
      },
    }
    const em = {
      getKysely: () => fake.db,
      getMetadata: () => ({ getAll: () => new Map([['Todo', metadata]]) }),
    }
    const emitEvent = jest.fn(async () => undefined)
    const ctx = {
      resolve: <Service>(name: string): Service => {
        if (name === 'em') return em as Service
        if (name === 'eventBus') return { emitEvent } as Service
        throw new Error(`[internal] Unexpected service: ${name}`)
      },
    }
    const previousEntityIds = getEntityIds(false)
    registerEntityIds({ example: { todo: 'example:todo' } })
    const payload = {
      entityType: 'example:todo', recordId: '1', organizationId: 'org1', tenantId: 't1',
      suppressCoverage: true, coverageBaseDelta: 0, coverageIndexDelta: 0,
    }
    try {
      await expect(handleDeleteOne(payload, ctx)).rejects.toBe(failure)
      expect(recordIndexerError).toHaveBeenCalledWith({ em }, expect.objectContaining({
        handler: 'event:query_index.delete_one', error: failure, tenantId: 't1', organizationId: 'org1',
      }))
      expect(emitEvent).not.toHaveBeenCalled()
      expect(fake.deletes.filter((entry) => entry.table === 'entity_indexes')).toHaveLength(0)

      fake.clearTokenDeleteError()
      await handleDeleteOne(payload, ctx)
      await new Promise<void>((resolve) => setImmediate(resolve))

      expect(fake.deletes.map((entry) => entry.table)).toEqual(['search_tokens', 'search_tokens', 'entity_indexes'])
      expect(emitEvent).toHaveBeenCalledWith('search.delete_record', {
        entityId: 'example:todo', recordId: '1', organizationId: 'org1', tenantId: 't1',
      }, { organizationId: null, tenantId: null })
    } finally {
      registerEntityIds(previousEntityIds)
    }
  })

  test.each([false, true])('reports best-effort token maintenance failures with missing source %s', async (missingSource) => {
    const failure = new Error('token cleanup unavailable')
    const fake = createFakeKysely({
      baseTable: 'todos',
      baseRows: missingSource ? [] : [{ id: '1', title: 'Private title' }],
      cfValues: [],
      indexRows: [{ deleted_at: null }],
      tokenDeleteError: failure,
    })
    const em = { getKysely: () => fake.db } as unknown as EntityManager
    const scope = { entityType: 'example:todo', recordId: '1', organizationId: 'org1', tenantId: 't1' }

    await expect(upsertIndexRow(em, scope)).resolves.toBeDefined()
    expect(recordIndexerError).toHaveBeenCalledWith({ em }, expect.objectContaining({
      source: 'query_index',
      error: failure,
      ...scope,
    }))
    expect(jest.mocked(recordIndexerError).mock.calls[0][1]).not.toHaveProperty('payload')
    expect(reportTelemetryError).toHaveBeenCalledWith(failure, expect.objectContaining({
      module: 'query_index', code: 'query_index.search_token_maintenance_failed',
    }))
  })

  test('transactional token maintenance errors propagate without best-effort error writes', async () => {
    const failure = new Error('token cleanup unavailable')
    const fake = createFakeKysely({
      baseTable: 'todos',
      baseRows: [{ id: '1', title: 'Private title' }],
      cfValues: [],
      tokenDeleteError: failure,
    })
    const em = { getKysely: () => fake.db } as unknown as EntityManager

    await expect(upsertIndexRow(em, {
      entityType: 'example:todo', recordId: '1', organizationId: 'org1', tenantId: 't1', trx: fake.db,
    })).rejects.toBe(failure)
    expect(recordIndexerError).not.toHaveBeenCalled()
  })

  test('markDeleted reuses an injected transaction for projection and token deletion', async () => {
    const fake = createFakeKysely({
      baseTable: 'todos',
      baseRows: [],
      cfValues: [],
      indexRows: [{ entity_type: 'example:todo', entity_id: '1', organization_id: 'org1', deleted_at: null }],
    })
    const em: any = { getKysely: () => fake.db }

    await markDeleted(em, { entityType: 'example:todo', recordId: '1', organizationId: 'org1', trx: fake.db })

    expect(fake.transactions).toHaveLength(0)
    expect(fake.deletes.some((entry) => entry.table === 'search_tokens')).toBe(true)
    expect(fake.deletes.some((entry) => entry.table === 'entity_indexes')).toBe(true)
  })

  test('M6: reindexSearchTokensForRecord wraps custom_field_defs in SAVEPOINT om_search_token_cf_defs and rolls back on SQL error without aborting trx', async () => {
    const rawSql: string[] = []
    const makeTrx = (failCfDefs: boolean) => {
      const fake = createFakeKysely({
        baseTable: 'todos',
        baseRows: [],
        cfValues: [],
        cfDefs: [{ key: 'bio', kind: 'multiline', config_json: { encrypted: true }, organization_id: 'org1', tenant_id: 't1', deleted_at: null, updated_at: null }],
      })
      const originalSelectFrom = fake.db.selectFrom.bind(fake.db)
      fake.db.isTransaction = true
      fake.db.getExecutor = () => ({
        transformQuery: (node: unknown) => node,
        compileQuery: (node: any) => {
          const fragments = Array.isArray(node?.sqlFragments) ? node.sqlFragments.join('') : ''
          return { sql: fragments, parameters: [] }
        },
        executeQuery: async (compiled: { sql: string }) => {
          if (compiled.sql) rawSql.push(compiled.sql)
          return { rows: [] }
        },
      })
      fake.db.selectFrom = (table: any) => {
        const chain = originalSelectFrom(table)
        if (String(table) === 'custom_field_defs' && failCfDefs) {
          chain.execute = async () => {
            throw Object.assign(new Error('column custom_field_defs.config_json does not exist'), { code: '42703' })
          }
        }
        return chain
      }
      return fake
    }

    // Success path: SAVEPOINT -> RELEASE SAVEPOINT
    const okFake = makeTrx(false)
    await reindexSearchTokensForRecord({ getKysely: () => okFake.db } as unknown as EntityManager, {
      entityType: 'example:todo',
      recordId: '1',
      organizationId: 'org1',
      tenantId: 't1',
      doc: { title: 'alpha', 'cf:bio': 'secret text' },
      trx: okFake.db,
    })
    expect(rawSql).toEqual([
      'SAVEPOINT om_search_token_cf_defs',
      'RELEASE SAVEPOINT om_search_token_cf_defs',
    ])

    // Error path: SAVEPOINT -> ROLLBACK TO SAVEPOINT -> RELEASE SAVEPOINT, fails closed without throwing
    rawSql.length = 0
    const errFake = makeTrx(true)
    await expect(reindexSearchTokensForRecord({ getKysely: () => errFake.db } as unknown as EntityManager, {
      entityType: 'example:todo',
      recordId: '1',
      organizationId: 'org1',
      tenantId: 't1',
      doc: { title: 'alpha', 'cf:bio': 'secret text' },
      trx: errFake.db,
    })).resolves.toBeUndefined()
    expect(rawSql).toEqual([
      'SAVEPOINT om_search_token_cf_defs',
      'ROLLBACK TO SAVEPOINT om_search_token_cf_defs',
      'RELEASE SAVEPOINT om_search_token_cf_defs',
    ])
  })

  test('M6: reindexSearchTokensForRecord passes trx and encryption to search-token gates for SAVEPOINT isolation', async () => {
    const rawSql: string[] = []
    const fake = createFakeKysely({ baseTable: 'todos', baseRows: [], cfValues: [] })
    fake.db.isTransaction = true
    fake.db.getExecutor = () => ({
      transformQuery: (node: unknown) => node,
      compileQuery: (node: any) => ({
        sql: Array.isArray(node?.sqlFragments) ? node.sqlFragments.join('') : '',
        parameters: [],
      }),
      executeQuery: async (compiled: { sql: string }) => {
        if (compiled.sql) rawSql.push(compiled.sql)
        return { rows: [] }
      },
    })
    const em = { getKysely: () => fake.db } as unknown as EntityManager
    const gateSpy = jest.fn(async (ctx: any) => {
      // Verify the gate queryEngine received the caller's trx executor (not outer db)
      expect(ctx.queryEngine).toBeDefined()
      return false
    })
    registerSearchModuleConfigs([{
      entities: [{ entityId: 'example:gated_todo', shouldIndex: gateSpy }],
    }])
    try {
      await reindexSearchTokensForRecord(em, {
        entityType: 'example:gated_todo',
        recordId: '1',
        organizationId: 'org1',
        tenantId: 't1',
        doc: { title: 'alpha' },
        trx: fake.db,
      })
      expect(gateSpy).toHaveBeenCalledTimes(1)
      expect(rawSql).toEqual([
        'SAVEPOINT om_search_token_gate',
        'ROLLBACK TO SAVEPOINT om_search_token_gate',
        'RELEASE SAVEPOINT om_search_token_gate',
      ])
    } finally {
      registerSearchModuleConfigs([])
    }
  })

  test('Low: reindexSearchTokensForRecord forwards em to encryption.getEncryptedFieldNames', async () => {
    const fake = createFakeKysely({ baseTable: 'todos', baseRows: [], cfValues: [] })
    const em = { getKysely: () => fake.db } as unknown as EntityManager
    const getEncryptedFieldNames = jest.fn(async () => ['status'])
    resolveEncryptionMock.mockReturnValue({
      isEnabled: () => true,
      getEncryptedFieldNames,
      decryptEntityPayload: async (_e: string, doc: Record<string, unknown>) => doc,
    })

    await reindexSearchTokensForRecord(em, {
      entityType: 'example:todo',
      recordId: '1',
      organizationId: 'org1',
      tenantId: 't1',
      doc: { title: 'alpha', status: 'active' },
      searchTokenDoc: { title: 'alpha', status: 'active' },
    })

    expect(getEncryptedFieldNames).toHaveBeenCalledWith(
      'example:todo',
      't1',
      'org1',
      { ignoreRuntimeHealth: true, em },
    )
  })

  test('H1: upsertIndexBatch preserves org-scoped custom_field_defs (encrypted & multiline) via batchOrgIds', async () => {
    const prevPartials = process.env.OM_SEARCH_ENABLE_PARTIAL
    const prevLongText = process.env.OM_SEARCH_LONG_TEXT_PARTIALS
    process.env.OM_SEARCH_ENABLE_PARTIAL = 'true'
    process.env.OM_SEARCH_LONG_TEXT_PARTIALS = 'false'
    const fake = createFakeKysely({
      baseTable: 'todos',
      baseRows: [],
      cfValues: [
        { record_id: '1', field_key: 'org_notes', value_text: 'superlongtoken', value_multiline: null, value_int: null, value_float: null, value_bool: null, organization_id: 'org-1', tenant_id: 't1' },
      ],
      cfDefs: [
        {
          key: 'org_notes',
          kind: 'multiline',
          config_json: { encrypted: true },
          organization_id: 'org-1',
          tenant_id: 't1',
          deleted_at: null,
          updated_at: null,
        },
      ],
    })
    try {
      await upsertIndexBatch(
        fake.db,
        'example:todo',
        [{ id: '1', title: 'alpha', organization_id: 'org-1', tenant_id: 't1' }],
        { tenantId: 't1' },
      )

      const tokenInsert = fake.inserts.find((entry) => entry.table === 'search_tokens')
      expect(tokenInsert).toBeDefined()
      const cfRows = (tokenInsert.payload as Array<{ field: string; token_hash: string }>).filter((r) => r.field === 'cf:org_notes')
      // Because the org-scoped `kind: 'multiline'` definition is now retained via `organizationIds: batchOrgIds`
      // and `OM_SEARCH_LONG_TEXT_PARTIALS=false`, only the exact token (1 row) is written instead of partial prefixes.
      expect(cfRows).toHaveLength(1)
    } finally {
      if (prevPartials === undefined) delete process.env.OM_SEARCH_ENABLE_PARTIAL
      else process.env.OM_SEARCH_ENABLE_PARTIAL = prevPartials
      if (prevLongText === undefined) delete process.env.OM_SEARCH_LONG_TEXT_PARTIALS
      else process.env.OM_SEARCH_LONG_TEXT_PARTIALS = prevLongText
    }
  })
})
