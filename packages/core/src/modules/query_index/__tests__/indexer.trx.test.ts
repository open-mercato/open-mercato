/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import { buildIndexDoc, upsertIndexRow, reindexSearchTokensForRecord, markDeleted } from '../lib/indexer'
import { createTokenDocDecryptor, decryptIndexDocForTokens } from '../lib/decrypt-for-tokens'
import { resolveEncryptedFieldsForTokenPolicy } from '../lib/search-tokens'
import { createSearchTokenGateQueryEngine } from '../lib/search-entity-policy'
import { loadBackfillDocsForChunk } from '../lib/search-tokens-backfill'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { setSearchTokenStorageModeForTests } from '@open-mercato/shared/lib/search/storageMode'
import { registerSearchModuleConfigs } from '@open-mercato/shared/modules/search'

jest.mock('@open-mercato/shared/lib/encryption/customFieldValues', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/customFieldValues'),
  resolveTenantEncryptionService: jest.fn(),
}))

const resolveEncryptionMock = resolveTenantEncryptionService as jest.Mock

function createFakeTrx(baseTable: string, baseRow: Record<string, unknown> | undefined) {
  const queriedTables: string[] = []
  const makeSelect = (table: string): any => {
    queriedTables.push(table)
    const chain: any = {
      select: () => chain,
      selectAll: () => chain,
      distinct: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      offset: () => chain,
      groupBy: () => chain,
      executeTakeFirst: async () => {
        if (table === baseTable) return baseRow
        if (table === 'entity_indexes') return undefined
        return undefined
      },
      execute: async () => {
        if (table === 'search_tokens') return [{ token_count: 0 }]
        return []
      },
    }
    return chain
  }
  const makeMutate = (): any => {
    const chain: any = {
      values: () => chain,
      set: () => chain,
      where: () => chain,
      onConflict: (cb: any) => {
        const oc = { columns: () => oc, doUpdateSet: () => oc }
        cb(oc)
        return chain
      },
      returning: () => chain,
      execute: async () => [],
      executeTakeFirst: async () => ({ numUpdatedRows: 1 }),
    }
    return chain
  }
  const trx: any = {
    isTransaction: true,
    selectFrom: (table: string) => makeSelect(table),
    insertInto: () => makeMutate(),
    updateTable: () => makeMutate(),
    deleteFrom: () => makeMutate(),
    getExecutor: () => ({
      transformQuery: (node: unknown) => node,
      compileQuery: (node: unknown) => ({ sql: String(node), parameters: [], query: node }),
      executeQuery: async () => ({ rows: [] }),
      withPlugins: function () { return this },
      withoutPlugins: function () { return this },
      withPlugin: function () { return this },
      withConnectionProvider: function () { return this },
    }),
  }
  return { trx, queriedTables }
}

describe('query_index transactional executor threading (#11996)', () => {
  const originalEncryptionToggle = process.env.TENANT_DATA_ENCRYPTION
  const originalSearchEnabled = process.env.OM_SEARCH_ENABLED

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.OM_SEARCH_ENABLED = 'true'
    setSearchTokenStorageModeForTests('legacy_v1')
    resolveEncryptionMock.mockReset()
  })

  afterEach(() => {
    if (originalEncryptionToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalEncryptionToggle
    if (originalSearchEnabled === undefined) delete process.env.OM_SEARCH_ENABLED
    else process.env.OM_SEARCH_ENABLED = originalSearchEnabled
    setSearchTokenStorageModeForTests(null)
    registerSearchModuleConfigs([])
  })

  it('threads trx through buildIndexDoc, upsertIndexRow, reindexSearchTokensForRecord, and markDeleted without calling em.getKysely', async () => {
    const tenantId = '11111111-1111-4111-8111-111111111111'
    const organizationId = '22222222-2222-4222-8222-222222222222'
    const recordId = '33333333-3333-4333-8333-333333333333'
    const { trx, queriedTables } = createFakeTrx('todos', {
      id: recordId,
      title: 'Confidential Task',
      tenant_id: tenantId,
      organization_id: organizationId,
    })

    const getKysely = jest.fn(() => {
      throw new Error('em.getKysely must not be called when args.trx is supplied')
    })
    const em = {
      getKysely,
      getMetadata: () => ({ getAll: () => ({}) }),
    } as unknown as EntityManager

    const encryptEntityPayload = jest.fn(async (_e: string, payload: Record<string, unknown>) => payload)
    const decryptEntityPayload = jest.fn(async (_e: string, payload: Record<string, unknown>) => payload)
    const getEncryptedFieldNames = jest.fn(async () => ['title'])
    resolveEncryptionMock.mockReturnValue({
      isEnabled: () => true,
      encryptEntityPayload,
      decryptEntityPayload,
      getEncryptedFieldNames,
    })

    let gateSawTrx = false
    registerSearchModuleConfigs([
      {
        entities: [
          {
            entityId: 'example:todo',
            shouldIndex: async (ctx) => {
              const gateEngine = ctx.queryEngine as any
              gateSawTrx = gateEngine.getDb() === trx
              return true
            },
          },
        ],
      },
    ])

    const built = await buildIndexDoc(em, {
      entityType: 'example:todo',
      recordId,
      tenantId,
      organizationId,
      trx,
    })
    expect(built).toBeTruthy()
    expect(queriedTables).toContain('todos')
    expect(encryptEntityPayload).toHaveBeenCalledWith(
      'example:todo',
      expect.any(Object),
      tenantId,
      organizationId,
      { em, trx },
    )

    await upsertIndexRow(em, {
      entityType: 'example:todo',
      recordId,
      tenantId,
      organizationId,
      trx,
    })
    expect(decryptEntityPayload).toHaveBeenCalledWith(
      'example:todo',
      expect.any(Object),
      tenantId,
      organizationId,
      { status: expect.any(Object), em, trx },
    )
    expect(getEncryptedFieldNames).toHaveBeenCalledWith(
      'example:todo',
      tenantId,
      organizationId,
      { ignoreRuntimeHealth: true, em, trx },
    )
    expect(gateSawTrx).toBe(true)

    await markDeleted(em, {
      entityType: 'example:todo',
      recordId,
      tenantId,
      organizationId,
      trx,
    })

    expect(getKysely).not.toHaveBeenCalled()
  })

  it('forwards trx through decryptIndexDocForTokens, createTokenDocDecryptor, resolveEncryptedFieldsForTokenPolicy, and createSearchTokenGateQueryEngine', async () => {
    const em = { id: 'em-1' } as unknown as EntityManager
    const { trx } = createFakeTrx('todos', undefined)
    const decryptEntityPayload = jest.fn(async (_e: string, doc: Record<string, unknown>) => doc)
    const getEncryptedFieldNames = jest.fn(async () => ['secret'])
    const getEncryptedFieldNamesBatch = jest.fn(async () => new Map<string, readonly string[]>())
    const encryption = {
      isEnabled: () => true,
      decryptEntityPayload,
      getEncryptedFieldNames,
      getEncryptedFieldNamesBatch,
    } as any

    await decryptIndexDocForTokens(
      'example:todo',
      { id: '1', secret: 'enc' },
      { tenantId: 't1', organizationId: 'o1', em, trx },
      encryption,
      new Map(),
      {},
    )
    expect(decryptEntityPayload).toHaveBeenCalledWith(
      'example:todo',
      expect.any(Object),
      't1',
      'o1',
      { status: expect.any(Object), em, trx },
    )

    const { decryptDoc } = createTokenDocDecryptor(encryption)
    await decryptDoc('example:todo', { id: '2', secret: 'enc' }, { tenantId: 't1', organizationId: 'o1', em, trx })
    expect(decryptEntityPayload).toHaveBeenLastCalledWith(
      'example:todo',
      expect.any(Object),
      't1',
      'o1',
      { status: expect.any(Object), em, trx },
    )

    await resolveEncryptedFieldsForTokenPolicy({
      entityType: 'example:todo',
      tenantId: 't1',
      organizationId: 'o1',
      encryption,
      em,
      trx,
    })
    expect(getEncryptedFieldNames).toHaveBeenCalledWith(
      'example:todo',
      't1',
      'o1',
      { ignoreRuntimeHealth: true, em, trx },
    )

    resolveEncryptionMock.mockImplementation((_em: unknown, provided?: unknown) => provided ?? null)
    const gateEngine = createSearchTokenGateQueryEngine(em, trx, encryption) as any
    const wrappedService = gateEngine.getEncryptionService()
    await wrappedService.decryptEntityPayload('attachments:attachment_document_extraction', { id: '1' }, 't1', 'o1')
    expect(decryptEntityPayload).toHaveBeenLastCalledWith(
      'attachments:attachment_document_extraction',
      { id: '1' },
      't1',
      'o1',
      { em, trx },
    )
    await wrappedService.getEncryptedFieldNames('attachments:attachment_partition', 't1', null, { ignoreRuntimeHealth: true })
    expect(getEncryptedFieldNames).toHaveBeenLastCalledWith(
      'attachments:attachment_partition',
      't1',
      null,
      { ignoreRuntimeHealth: true, em, trx },
    )
    await wrappedService.getEncryptedFieldNamesBatch(['attachments:attachment_partition'], 't1', null, { ignoreRuntimeHealth: true })
    expect(getEncryptedFieldNamesBatch).toHaveBeenLastCalledWith(
      ['attachments:attachment_partition'],
      't1',
      null,
      { ignoreRuntimeHealth: true, em, trx },
    )
  })

  it('threads trx in loadBackfillDocsForChunk to decryptDoc and fallback resolveEncryptedFieldsForTokenPolicy', async () => {
    const tenantId = '11111111-1111-4111-8111-111111111111'
    const organizationId = '22222222-2222-4222-8222-222222222222'
    const recordId = '33333333-3333-4333-8333-333333333333'
    const em = { id: 'batch-em' } as unknown as EntityManager
    const { trx } = createFakeTrx('todos', undefined)
    const decryptDoc = jest.fn(async (_e: string, doc: Record<string, unknown>) => doc)
    const getEncryptedFieldNames = jest.fn(async () => ['title'])
    const encryption = {
      isEnabled: () => true,
      getEncryptedFieldNames,
    } as any

    const prepared = await loadBackfillDocsForChunk({
      em,
      db: trx,
      target: {
        entityType: 'example:todo',
        tableName: 'todos',
        isGlobal: false,
        idIsUuid: true,
        hasTenantColumn: true,
        tenantNullable: false,
        hasOrganizationColumn: true,
        hasDeletedColumn: true,
      } as any,
      rows: [{ id: recordId, title: 'Backfill item', tenant_id: tenantId, organization_id: organizationId }],
      optionalTables: {
        hasCustomFieldValues: false,
        hasCustomFieldDefs: false,
        hasEntityTranslations: false,
      },
      inTransaction: true,
      encryptedFieldsByTenant: new Map(), // intentionally cold / cache miss to exercise fallback
      encryption,
      decryptDoc,
      ciphertextGuard: () => false,
      gateQueryEngine: createSearchTokenGateQueryEngine(em, trx, encryption),
    })

    expect(prepared).toHaveLength(1)
    expect(decryptDoc).toHaveBeenCalledWith(
      'example:todo',
      expect.any(Object),
      { tenantId, organizationId, em, trx },
    )
    expect(getEncryptedFieldNames).toHaveBeenCalledWith(
      'example:todo',
      tenantId,
      organizationId,
      { ignoreRuntimeHealth: true, em, trx },
    )
  })
})
