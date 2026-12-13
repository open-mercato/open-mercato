/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import * as indexDocModule from '@open-mercato/shared/lib/encryption/indexDoc'
import { createTokenDocDecryptor } from '../lib/decrypt-for-tokens'
import { createSearchTokenGateQueryEngine, passesSearchTokenIndexGates } from '../lib/search-entity-policy'
import { HybridQueryEngine } from '../lib/engine'
import cliCommands from '../cli'
import * as containerModule from '@open-mercato/shared/lib/di/container'
import * as backfillModule from '../lib/search-tokens-backfill'
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'

function makeMockExecutor(opts: {
  isTransaction: boolean
  onExecute?: (sqlText: string) => void | Promise<void>
}) {
  const executed: string[] = []
  const executor = {
    isTransaction: opts.isTransaction,
    getExecutor: () => ({
      transformQuery: (node: unknown) => node,
      compileQuery: (node: any) => ({
        sql: typeof node?.sql === 'string'
          ? node.sql
          : Array.isArray(node?.sqlFragments)
            ? node.sqlFragments.join('')
            : String(node),
        parameters: [],
        query: node,
      }),
      executeQuery: async (compiled: { sql: string }) => {
        executed.push(compiled.sql)
        if (opts.onExecute) await opts.onExecute(compiled.sql)
        return { rows: [] }
      },
      withPlugins: function () {
        return this
      },
      withoutPlugins: function () {
        return this
      },
      withPlugin: function () {
        return this
      },
      withConnectionProvider: function () {
        return this
      },
    }),
  }
  return { executor: executor as any, executed }
}

describe('H2: createTokenDocDecryptor & createSearchTokenGateQueryEngine em threading', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('threads optional em through createTokenDocDecryptor into decryptIndexDocForSearch scope', async () => {
    const spy = jest.spyOn(indexDocModule, 'decryptIndexDocForSearch').mockResolvedValue({ display_name: 'Alice' })
    const batchEm = { id: 'batch-em-1' } as unknown as EntityManager
    const { decryptDoc } = createTokenDocDecryptor(null)

    const result = await decryptDoc(
      'customers:customer_entity',
      { display_name: 'enc:v1:abc' },
      { tenantId: 't-1', organizationId: 'o-1', em: batchEm },
    )

    expect(result).toEqual({ display_name: 'Alice' })
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]?.[2]).toEqual({
      tenantId: 't-1',
      organizationId: 'o-1',
      em: batchEm,
    })
  })

  it('wraps encryption service in createSearchTokenGateQueryEngine so policy lookups receive batchEm', async () => {
    const decryptEntityPayload = jest.fn(async (_e, payload) => payload)
    const getEncryptedFieldNames = jest.fn(async () => ['secret'])
    const fakeService = {
      isEnabled: () => true,
      decryptEntityPayload,
      getEncryptedFieldNames,
    } as any
    const batchEm = { id: 'batch-em-2' } as unknown as EntityManager

    const engine = createSearchTokenGateQueryEngine(batchEm, undefined, fakeService) as any
    const wrappedService = engine.getEncryptionService()
    expect(wrappedService).toBeTruthy()

    await wrappedService.decryptEntityPayload('attachments:attachment_document_extraction', { id: '1' }, 't-1', 'o-1')
    expect(decryptEntityPayload).toHaveBeenCalledWith(
      'attachments:attachment_document_extraction',
      { id: '1' },
      't-1',
      'o-1',
      { em: batchEm },
    )

    await wrappedService.getEncryptedFieldNames('attachments:attachment_partition', 't-1', null, { ignoreRuntimeHealth: true })
    expect(getEncryptedFieldNames).toHaveBeenCalledWith(
      'attachments:attachment_partition',
      't-1',
      null,
      { ignoreRuntimeHealth: true, em: batchEm },
    )
  })
})

describe('H3a: passesSearchTokenIndexGates SAVEPOINT protection on transactional executors', () => {
  const baseInput = {
    recordId: '00000000-0000-4000-8000-000000000001',
    record: { id: '00000000-0000-4000-8000-000000000001' },
    tenantId: 't-1',
    organizationId: 'o-1',
  }

  it('does not issue SAVEPOINT SQL on non-transactional executors', async () => {
    const { executor, executed } = makeMockExecutor({ isTransaction: false })
    const allowed = await passesSearchTokenIndexGates(
      'attachments:attachment_document_section',
      [() => true],
      { ...baseInput, executor },
    )
    expect(allowed).toBe(true)
    expect(executed).toEqual([])
  })

  it('wraps passing gate in SAVEPOINT + RELEASE SAVEPOINT on transactional executor', async () => {
    const { executor, executed } = makeMockExecutor({ isTransaction: true })
    const allowed = await passesSearchTokenIndexGates(
      'attachments:attachment_document_section',
      [() => true],
      { ...baseInput, executor },
    )
    expect(allowed).toBe(true)
    expect(executed).toEqual([
      'SAVEPOINT om_search_token_gate',
      'RELEASE SAVEPOINT om_search_token_gate',
    ])
  })

  it('rolls back and releases SAVEPOINT when gate returns false (e.g. caught internal SQL error)', async () => {
    const { executor, executed } = makeMockExecutor({ isTransaction: true })
    const allowed = await passesSearchTokenIndexGates(
      'attachments:attachment_document_section',
      [async () => false],
      { ...baseInput, executor },
    )
    expect(allowed).toBe(false)
    expect(executed).toEqual([
      'SAVEPOINT om_search_token_gate',
      'ROLLBACK TO SAVEPOINT om_search_token_gate',
      'RELEASE SAVEPOINT om_search_token_gate',
    ])
  })

  it('rolls back and releases SAVEPOINT when gate throws', async () => {
    const { executor, executed } = makeMockExecutor({ isTransaction: true })
    const allowed = await passesSearchTokenIndexGates(
      'attachments:attachment_document_section',
      [async () => {
        throw new Error('SQL error inside gate')
      }],
      { ...baseInput, executor },
    )
    expect(allowed).toBe(false)
    expect(executed).toEqual([
      'SAVEPOINT om_search_token_gate',
      'ROLLBACK TO SAVEPOINT om_search_token_gate',
      'RELEASE SAVEPOINT om_search_token_gate',
    ])
  })

  it('rolls back, releases SAVEPOINT, and fails closed when RELEASE SAVEPOINT fails (aborted subtx)', async () => {
    let releaseAttempts = 0
    const { executor, executed } = makeMockExecutor({
      isTransaction: true,
      onExecute: (sqlText) => {
        if (sqlText === 'RELEASE SAVEPOINT om_search_token_gate') {
          releaseAttempts += 1
          if (releaseAttempts === 1) {
            throw Object.assign(new Error('current transaction is aborted'), { code: '25P02' })
          }
        }
      },
    })
    const allowed = await passesSearchTokenIndexGates(
      'attachments:attachment_document_section',
      [async () => true],
      { ...baseInput, executor },
    )
    expect(allowed).toBe(false)
    expect(executed).toEqual([
      'SAVEPOINT om_search_token_gate',
      'RELEASE SAVEPOINT om_search_token_gate',
      'ROLLBACK TO SAVEPOINT om_search_token_gate',
      'RELEASE SAVEPOINT om_search_token_gate',
    ])
  })
})

describe('M5: HybridQueryEngine rethrows metadata lookup errors inside transactions', () => {
  const originalEncryption = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (originalEncryption === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalEncryption
  })

  it('rethrows in resolveKnownEncryptedLikeFields when db.isTransaction === true and falls back when false', async () => {
    const failure = new Error('boom inside tx')
    const makeEngine = (isTransaction: boolean) => {
      const em = {
        getKysely: () => ({ isTransaction }),
      } as unknown as EntityManager
      return new HybridQueryEngine(
        em,
        {} as any,
        undefined,
        undefined,
        () => ({
          getEncryptedFieldNames: async () => {
            throw failure
          },
        }),
      ) as any
    }

    await expect(
      makeEngine(true).resolveKnownEncryptedLikeFields('customers:customer_entity', 't-tx-1'),
    ).rejects.toBe(failure)

    await expect(
      makeEngine(false).resolveKnownEncryptedLikeFields('customers:customer_entity', 't-notx-1'),
    ).resolves.toBeNull()
  })

  it('rethrows in resolveCustomFieldSearchMeta when db.isTransaction === true and falls back when false', async () => {
    const failure = new Error('cf defs failed in tx')
    const makeEngine = (isTransaction: boolean) => {
      const em = {
        getKysely: () => ({ isTransaction }),
      } as unknown as EntityManager
      const engine = new HybridQueryEngine(em, {} as any) as any
      engine.resolveCustomFieldDefs = async () => {
        throw failure
      }
      return engine
    }

    await expect(
      makeEngine(true).resolveCustomFieldSearchMeta(['customers:customer_entity'], 't-tx-2'),
    ).rejects.toBe(failure)

    const fallback = await makeEngine(false).resolveCustomFieldSearchMeta(['customers:customer_entity'], 't-notx-2')
    expect(fallback.encryptedKeys).toBeNull()
    expect(fallback.multilineKeys).toEqual(new Set())
  })
})

describe('M3 & M4: search-tokens CLI validation, status collision warning, and rekey flags', () => {
  const findCmd = (name: string) => {
    const cmd = cliCommands.find((c) => c.command === name)
    if (!cmd) throw new Error(`Missing CLI command: ${name}`)
    return cmd
  }

  let logSpy: jest.SpyInstance
  let errSpy: jest.SpyInstance
  const prevExitCode = process.exitCode

  beforeEach(() => {
    process.exitCode = undefined
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    errSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    process.exitCode = prevExitCode
    jest.restoreAllMocks()
  })

  it('M4: prints WARNING in search-tokens:status default output when keyVersionCollisionWithOldKey is true', async () => {
    const dispose = jest.fn(async () => {})
    jest.spyOn(containerModule, 'createRequestContainer').mockResolvedValue({
      resolve: () => ({}),
      dispose,
    } as any)
    jest.spyOn(backfillModule, 'getSearchTokensStatus').mockResolvedValue({
      storageMode: 'compact_v2',
      phase: 'completed',
      tables: { hasShadowTable: false, hasLegacyTable: false },
      dictionary: {
        entityTypes: { count: 2, capacity: 32767, warning: false },
        fields: { count: 10, capacity: 2147483647, warning: false },
      },
      shadowIndexes: [],
      backfill: {
        totalPartitions: 1,
        completedPartitions: 1,
        runningPartitions: 0,
        failedPartitions: 0,
        pendingPartitions: 0,
        processedRows: 5,
      },
      keyVersions: [{ tenantId: 't-1', keyVersion: 42, rowCount: 10 }],
      keyVersionCollisionWithOldKey: true,
    })

    await findCmd('search-tokens:status').run([])

    const output = logSpy.mock.calls.map((args) => args.join(' ')).join('\n')
    expect(output).toMatch(/WARNING:.*key_version collision.*search-tokens:rekey --tenant <uuid> --force.*--global --force/i)
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('M4: caps --partitions at PG_INT2_MAX (32767) in both search-tokens:backfill and search-tokens:rekey', async () => {
    const containerSpy = jest.spyOn(containerModule, 'createRequestContainer')

    await findCmd('search-tokens:backfill').run(['--partitions', '32768'])
    expect(process.exitCode).toBe(1)
    expect(errSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/--partitions.*32768.*32767/)
    expect(containerSpy).not.toHaveBeenCalled()

    process.exitCode = undefined
    errSpy.mockClear()

    await findCmd('search-tokens:rekey').run(['--global', '--partitions', '32768'])
    expect(process.exitCode).toBe(1)
    expect(errSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/--partitions.*32768.*32767/)
    expect(containerSpy).not.toHaveBeenCalled()
  })

  it('M3: passes --resume=false to rekeySearchTokens and logs remainingStaleEntityTypes on incomplete rekey', async () => {
    const dispose = jest.fn(async () => {})
    jest.spyOn(containerModule, 'createRequestContainer').mockResolvedValue({
      resolve: (token: string) => (token === 'em' ? {} : null),
      dispose,
    } as any)
    const rekeySpy = jest.spyOn(backfillModule, 'rekeySearchTokens').mockResolvedValue({
      tenantId: '00000000-0000-4000-8000-000000000010',
      targetKeyVersion: 7,
      entitiesScanned: 1,
      recordsScanned: 3,
      recordsRekeyed: 2,
      remainingStaleRows: 4,
      remainingStaleEntityTypes: ['custom:orphan_entity', 'customers:customer_entity'],
    })

    await findCmd('search-tokens:rekey').run([
      '--tenant', '00000000-0000-4000-8000-000000000010',
      '--partitions', '32767',
      '--resume=false',
      '--force',
    ])

    expect(rekeySpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId: '00000000-0000-4000-8000-000000000010',
        partitions: 32767,
        resume: false,
        force: true,
      }),
    )
    expect(process.exitCode).toBe(1)
    const errOutput = errSpy.mock.calls.map((args) => args.join(' ')).join('\n')
    expect(errOutput).toContain('staleEntityTypes=[custom:orphan_entity, customers:customer_entity]')
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('Low-5: search-tokens:status resolves and forwards DI kmsService and tenantEncryptionService', async () => {
    const dispose = jest.fn(async () => {})
    const fakeEm = { id: 'em-status' }
    const fakeKms = { id: 'kms-status' }
    const fakeEncryption = { id: 'enc-status' }
    jest.spyOn(containerModule, 'createRequestContainer').mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'em') return fakeEm
        if (token === 'kmsService') return fakeKms
        if (token === 'tenantEncryptionService') return fakeEncryption
        throw new Error(`unexpected token: ${token}`)
      },
      dispose,
    } as any)
    const statusSpy = jest.spyOn(backfillModule, 'getSearchTokensStatus').mockResolvedValue({
      storageMode: 'compact_v2',
      phase: 'completed',
      tables: { hasShadowTable: false, hasLegacyTable: false },
      dictionary: {
        entityTypes: { count: 1, capacity: 32767, warning: false },
        fields: { count: 1, capacity: 2147483647, warning: false },
      },
      shadowIndexes: [],
      backfill: {
        totalPartitions: 1,
        completedPartitions: 1,
        runningPartitions: 0,
        failedPartitions: 0,
        pendingPartitions: 0,
        processedRows: 1,
      },
      keyVersions: [],
      keyVersionCollisionWithOldKey: false,
    })

    await findCmd('search-tokens:status').run(['--tenant', '00000000-0000-4000-8000-000000000099'])

    expect(statusSpy).toHaveBeenCalledWith(fakeEm, {
      tenantId: '00000000-0000-4000-8000-000000000099',
      kmsService: fakeKms,
      encryptionService: fakeEncryption,
    })
    expect(process.exitCode).toBeUndefined()
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('M7: defaults --partitions to 1 in both search-tokens:backfill and search-tokens:rekey', async () => {
    expect(backfillModule.SEARCH_TOKENS_DEFAULT_PARTITIONS).toBe(1)

    const dispose = jest.fn(async () => {})
    jest.spyOn(containerModule, 'createRequestContainer').mockResolvedValue({
      resolve: (token: string) => (token === 'em' ? {} : null),
      dispose,
    } as any)
    const backfillSpy = jest.spyOn(backfillModule, 'backfillSearchTokens').mockResolvedValue({
      storageMode: 'legacy_v1_with_shadow',
      targetTable: 'search_tokens_v2',
      entitiesProcessed: 1,
      rowsScanned: 10,
      rowsWritten: 10,
      rowsCleared: 0,
      catchUpRowsScanned: 0,
      indexesBuilt: true,
    })
    const rekeySpy = jest.spyOn(backfillModule, 'rekeySearchTokens').mockResolvedValue({
      tenantId: null,
      targetKeyVersion: 3,
      entitiesScanned: 1,
      recordsScanned: 5,
      recordsRekeyed: 5,
      remainingStaleRows: 0,
      remainingStaleEntityTypes: [],
    })

    await findCmd('search-tokens:backfill').run([])
    expect(backfillSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        partitions: 1,
        partitionIndex: undefined,
      }),
    )
    expect(process.exitCode).toBeUndefined()

    await findCmd('search-tokens:rekey').run(['--global'])
    expect(rekeySpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId: null,
        partitions: 1,
        partitionIndex: undefined,
      }),
    )
    expect(process.exitCode).toBeUndefined()
    expect(dispose).toHaveBeenCalledTimes(2)
  })

  it('M7: forwards explicit --partitions N and --partition-index i for backfill and rekey', async () => {
    const dispose = jest.fn(async () => {})
    jest.spyOn(containerModule, 'createRequestContainer').mockResolvedValue({
      resolve: (token: string) => (token === 'em' ? {} : null),
      dispose,
    } as any)
    const backfillSpy = jest.spyOn(backfillModule, 'backfillSearchTokens').mockResolvedValue({
      storageMode: 'legacy_v1_with_shadow',
      targetTable: 'search_tokens_v2',
      entitiesProcessed: 2,
      rowsScanned: 4,
      rowsWritten: 4,
      rowsCleared: 0,
      catchUpRowsScanned: 0,
      indexesBuilt: false,
    })
    const rekeySpy = jest.spyOn(backfillModule, 'rekeySearchTokens').mockResolvedValue({
      tenantId: null,
      targetKeyVersion: 5,
      entitiesScanned: 1,
      recordsScanned: 2,
      recordsRekeyed: 2,
      remainingStaleRows: 0,
      remainingStaleEntityTypes: [],
    })

    await findCmd('search-tokens:backfill').run(['--partitions', '4', '--partition-index', '2'])
    expect(backfillSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        partitions: 4,
        partitionIndex: 2,
      }),
    )
    expect(logSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toContain('partition=2/4')
    expect(process.exitCode).toBeUndefined()

    logSpy.mockClear()
    await findCmd('search-tokens:rekey').run(['--global', '--partitions', '4', '--partition-index', '3'])
    expect(rekeySpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId: null,
        partitions: 4,
        partitionIndex: 3,
      }),
    )
    expect(logSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toContain('partition=3/4')
    expect(process.exitCode).toBeUndefined()
  })

  it('M7: rejects invalid --partition-index values with exit code 1 before opening a container', async () => {
    const containerSpy = jest.spyOn(containerModule, 'createRequestContainer')

    const invalidBackfillCases: string[][] = [
      ['--partition-index', '1'], // out of range for default --partitions 1
      ['--partitions', '4', '--partition-index', '4'], // >= partitions
      ['--partitions', '4', '--partition-index', '-1'], // negative
      ['--partitions', '4', '--partition-index', '1.5'], // non-integer
      ['--partitions', '4', '--partition-index', 'abc'], // non-numeric
      ['--partitions', '4', '--partition-index'], // missing value
    ]
    for (const argv of invalidBackfillCases) {
      process.exitCode = undefined
      errSpy.mockClear()
      await findCmd('search-tokens:backfill').run(argv)
      expect(process.exitCode).toBe(1)
      expect(errSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/--partition-index/)
    }

    const invalidRekeyCases: string[][] = [
      ['--global', '--partition-index', '1'],
      ['--global', '--partitions', '3', '--partition-index', '3'],
      ['--global', '--partitions', '3', '--partition-index', '-1'],
      ['--global', '--partitions', '3', '--partition-index', 'NaN'],
    ]
    for (const argv of invalidRekeyCases) {
      process.exitCode = undefined
      errSpy.mockClear()
      await findCmd('search-tokens:rekey').run(argv)
      expect(process.exitCode).toBe(1)
      expect(errSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/--partition-index/)
    }

    expect(containerSpy).not.toHaveBeenCalled()
  })

  it('M7: programmatic backfillSearchTokens and rekeySearchTokens reject invalid partitionIndex', async () => {
    const fakeEm = {} as unknown as EntityManager
    await expect(
      backfillModule.backfillSearchTokens(fakeEm, { partitions: 3, partitionIndex: 3 }),
    ).rejects.toThrow(/Invalid partitionIndex/)
    await expect(
      backfillModule.backfillSearchTokens(fakeEm, { partitions: 3, partitionIndex: -1 }),
    ).rejects.toThrow(/Invalid partitionIndex/)
    await expect(
      backfillModule.backfillSearchTokens(fakeEm, { partitionIndex: 1 }),
    ).rejects.toThrow(/Invalid partitionIndex/)
    await expect(
      backfillModule.rekeySearchTokens(fakeEm, { tenantId: null, partitions: 2, partitionIndex: 2 }),
    ).rejects.toThrow(/Invalid partitionIndex/)
    await expect(
      backfillModule.rekeySearchTokens(fakeEm, { tenantId: null, partitions: 2, partitionIndex: 0.5 }),
    ).rejects.toThrow(/Invalid partitionIndex/)
  })
})

describe('loadBackfillDocsForChunk entity_translations tenant/organization scoping', () => {
  it('filters entity_translations by tenant_id and organization_id and keys translations by (recordId, tenantId, organizationId)', async () => {
    const executed: Array<{ sql: string; parameters: readonly unknown[] }> = []
    const sharedId = '00000000-0000-4000-8000-000000000010'
    const tenant1 = '00000000-0000-4000-8000-000000000001'
    const orgA = '00000000-0000-4000-8000-0000000000a1'
    const orgB = '00000000-0000-4000-8000-0000000000b2'

    const db = new Kysely<any>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => ({
          init: async () => undefined,
          acquireConnection: async () => ({
            executeQuery: async <R>(compiled: CompiledQuery) => {
              executed.push({ sql: compiled.sql, parameters: compiled.parameters })
              if (compiled.sql.includes('from "entity_translations"')) {
                return {
                  rows: [
                    {
                      entity_id: sharedId,
                      tenant_id: tenant1,
                      organization_id: orgA,
                      translations: { pl: { title: 'OrgA Polish Title' } },
                    },
                    {
                      entity_id: sharedId,
                      tenant_id: tenant1,
                      organization_id: orgB,
                      translations: { pl: { title: 'OrgB Polish Title' } },
                    },
                    {
                      entity_id: sharedId,
                      tenant_id: null,
                      organization_id: null,
                      translations: { pl: { title: 'Global Polish Title' } },
                    },
                  ] as R[],
                }
              }
              return { rows: [] as R[] }
            },
            streamQuery: async function* () { /* not used */ },
          }),
          beginTransaction: async () => undefined,
          commitTransaction: async () => undefined,
          rollbackTransaction: async () => undefined,
          releaseConnection: async () => undefined,
          destroy: async () => undefined,
        }),
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })

    const docs = await backfillModule.loadBackfillDocsForChunk({
      em: {} as unknown as EntityManager,
      db,
      target: {
        entityType: 'catalog:catalog_product',
        tableName: 'catalog_products',
        hasTenantColumn: true,
        hasOrganizationColumn: true,
        hasDeletedAtColumn: true,
        isGlobal: false,
      },
      rows: [
        { id: sharedId, tenant_id: tenant1, organization_id: orgA, title: 'Product A' },
        { id: sharedId, tenant_id: tenant1, organization_id: orgB, title: 'Product B' },
        { id: sharedId, tenant_id: null, organization_id: null, title: 'Global Product' },
      ],
      optionalTables: {
        hasCustomFieldValues: false,
        hasCustomFieldDefs: false,
        hasEntityTranslations: true,
      },
      encryption: null,
      decryptDoc: async (_entityType, doc) => doc,
      ciphertextGuard: () => false,
      gateQueryEngine: {} as any,
    })

    const translationQuery = executed.find((q) => q.sql.includes('from "entity_translations"'))
    expect(translationQuery).toBeDefined()
    expect(translationQuery!.sql).toContain('"tenant_id"')
    expect(translationQuery!.sql).toContain('"organization_id"')
    expect(translationQuery!.parameters).toContain(orgA)
    expect(translationQuery!.parameters).toContain(orgB)

    expect(docs).toHaveLength(3)
    expect(docs[0]?.organizationId).toBe(orgA)
    expect(docs[0]?.doc['l10n:pl:title']).toBe('OrgA Polish Title')
    expect(docs[1]?.organizationId).toBe(orgB)
    expect(docs[1]?.doc['l10n:pl:title']).toBe('OrgB Polish Title')
    expect(docs[2]?.tenantId).toBeNull()
    expect(docs[2]?.organizationId).toBeNull()
    expect(docs[2]?.doc['l10n:pl:title']).toBe('Global Polish Title')
  })
})
