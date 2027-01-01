/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import * as customFieldValuesEncryption from '@open-mercato/shared/lib/encryption/customFieldValues'
import * as indexDocModule from '@open-mercato/shared/lib/encryption/indexDoc'
import * as containerModule from '@open-mercato/shared/lib/di/container'
import { reindexSearchTokensForRecord } from '../lib/indexer'
import { upsertIndexBatch } from '../lib/batch'
import { backfillSearchTokens, rekeySearchTokens } from '../lib/search-tokens-backfill'
import * as searchTokensModule from '../lib/search-tokens'
import cliCommands from '../cli'

function createTrackingKysely(options?: {
  isTransaction?: boolean
  customFieldRows?: Array<Record<string, unknown>>
}) {
  const selectTables: string[] = []
  const insertTables: string[] = []
  const rawSql: string[] = []

  const db: any = {
    isTransaction: options?.isTransaction === true,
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
        rawSql.push(compiled.sql)
        return { rows: [] }
      },
      withPlugins() { return this },
      withoutPlugins() { return this },
      withPlugin() { return this },
      withConnectionProvider() { return this },
    }),
    selectFrom: (table: string) => {
      selectTables.push(table)
      const chain: any = {
        select: () => chain,
        selectAll: () => chain,
        where: () => chain,
        execute: async () => (table === 'custom_field_values' ? (options?.customFieldRows ?? []) : []),
        executeTakeFirst: async () => undefined,
      }
      return chain
    },
    insertInto: (table: string) => {
      insertTables.push(table)
      const oc: any = {
        columns: () => oc,
        doUpdateSet: () => oc,
        doNothing: () => oc,
      }
      const chain: any = {
        values: () => chain,
        onConflict: (cb: (builder: any) => unknown) => {
          if (typeof cb === 'function') cb(oc)
          return chain
        },
        execute: async () => [],
      }
      return chain
    },
  }

  return { db, selectTables, insertTables, rawSql }
}

describe('OM_SEARCH_ENABLED=false short-circuits query_index search-token work', () => {
  const originalEnv = { ...process.env }

  afterEach(() => {
    process.env = { ...originalEnv }
    process.exitCode = undefined
    jest.restoreAllMocks()
  })

  it.each(['false', '0', 'no', 'off'])(
    'reindexSearchTokensForRecord skips decryption, SAVEPOINT, custom_field_defs, and encryption_maps when OM_SEARCH_ENABLED=%s',
    async (rawValue) => {
      process.env.OM_SEARCH_ENABLED = rawValue
      const { db, selectTables, rawSql } = createTrackingKysely({ isTransaction: true })
      const decryptSpy = jest.spyOn(indexDocModule, 'decryptIndexDocForSearch')
      const resolveEncSpy = jest.spyOn(customFieldValuesEncryption, 'resolveTenantEncryptionService')
      const resolvePolicySpy = jest.spyOn(searchTokensModule, 'resolveEncryptedFieldsForTokenPolicy')
      const replaceSpy = jest.spyOn(searchTokensModule, 'replaceSearchTokensForRecord')

      const fakeEm = { getKysely: () => db } as unknown as EntityManager

      await reindexSearchTokensForRecord(fakeEm, {
        entityType: 'customers:customer_entity',
        recordId: '11111111-1111-4111-8111-111111111111',
        tenantId: '22222222-2222-4222-8222-222222222222',
        organizationId: '33333333-3333-4333-8333-333333333333',
        doc: {
          id: '11111111-1111-4111-8111-111111111111',
          display_name: 'Alice',
          'cf:notes': 'Encrypted note',
        },
        trx: db,
      })

      expect(decryptSpy).not.toHaveBeenCalled()
      expect(resolveEncSpy).not.toHaveBeenCalled()
      expect(resolvePolicySpy).not.toHaveBeenCalled()
      expect(replaceSpy).not.toHaveBeenCalled()
      expect(selectTables).toEqual([])
      expect(rawSql).toEqual([])
    },
  )

  it('upsertIndexBatch writes entity_indexes while skipping decryptDoc, custom_field_defs, encryption_maps, and token writes when OM_SEARCH_ENABLED=false', async () => {
    process.env.OM_SEARCH_ENABLED = 'false'
    const recordId = '11111111-1111-4111-8111-111111111111'
    const tenantId = '22222222-2222-4222-8222-222222222222'
    const organizationId = '33333333-3333-4333-8333-333333333333'
    const { db, selectTables, insertTables } = createTrackingKysely({
      customFieldRows: [
        {
          record_id: recordId,
          field_key: 'notes',
          value_text: 'hello',
          value_multiline: null,
          value_int: null,
          value_float: null,
          value_bool: null,
          organization_id: organizationId,
          tenant_id: tenantId,
        },
      ],
    })
    const decryptDoc = jest.fn(async (_entityType, doc) => doc)
    const getEncryptedFieldNames = jest.fn(async () => ['display_name'])
    const resolvePolicySpy = jest.spyOn(searchTokensModule, 'resolveEncryptedFieldsForTokenPolicy')
    const replaceBatchSpy = jest.spyOn(searchTokensModule, 'replaceSearchTokensForBatch')

    const result = await upsertIndexBatch(
      db,
      'customers:customer_entity',
      [{ id: recordId, display_name: 'Alice', tenant_id: tenantId, organization_id: organizationId }],
      { tenantId, orgId: organizationId },
      {
        decryptDoc,
        encryptionService: { isEnabled: () => true, getEncryptedFieldNames } as any,
      },
    )

    expect(result.written).toBe(1)
    expect(result.failedRecordIds).toEqual([])
    expect(insertTables).toEqual(['entity_indexes'])
    expect(selectTables).not.toContain('custom_field_defs')
    expect(decryptDoc).not.toHaveBeenCalled()
    expect(getEncryptedFieldNames).not.toHaveBeenCalled()
    expect(resolvePolicySpy).not.toHaveBeenCalled()
    expect(replaceBatchSpy).not.toHaveBeenCalled()
  })

  it.each(['false', '0', 'no', 'off'])(
    'backfillSearchTokens and rekeySearchTokens return early without key checks or DB queries when OM_SEARCH_ENABLED=%s',
    async (rawValue) => {
      process.env.OM_SEARCH_ENABLED = rawValue
      delete process.env.OM_SEARCH_TOKEN_INSTANCE_KEY
      delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
      delete process.env.TENANT_DATA_ENCRYPTION_KEY
      const getKysely = jest.fn(() => {
        throw new Error('DB must not be touched when search tokens are disabled')
      })
      const fakeEm = { getKysely } as unknown as EntityManager

      const backfillResult = await backfillSearchTokens(fakeEm, {
        entityType: 'customers:customer_entity',
      })
      expect(backfillResult).toMatchObject({
        entitiesProcessed: 0,
        rowsScanned: 0,
        rowsWritten: 0,
        rowsCleared: 0,
        skippedReason: 'search-disabled',
      })

      const rekeyResult = await rekeySearchTokens(fakeEm, {
        tenantId: '22222222-2222-4222-8222-222222222222',
        entityType: 'customers:customer_entity',
      })
      expect(rekeyResult).toMatchObject({
        tenantId: '22222222-2222-4222-8222-222222222222',
        entitiesScanned: 0,
        recordsScanned: 0,
        recordsRekeyed: 0,
        remainingStaleRows: 0,
        skippedReason: 'search-disabled',
      })
      expect(getKysely).not.toHaveBeenCalled()
    },
  )

  it('CLI search-tokens:backfill and search-tokens:rekey exit cleanly with clear message when OM_SEARCH_ENABLED=false', async () => {
    process.env.OM_SEARCH_ENABLED = 'false'
    delete process.env.OM_SEARCH_TOKEN_INSTANCE_KEY
    delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    delete process.env.TENANT_DATA_ENCRYPTION_KEY

    const fakeEm = {
      getKysely: () => {
        throw new Error('DB must not be touched')
      },
    } as unknown as EntityManager
    jest.spyOn(containerModule, 'createRequestContainer').mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'em') return fakeEm
        throw new Error(`unexpected ${name}`)
      },
      dispose: jest.fn(async () => undefined),
    } as any)

    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined)
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined)

    const backfillCmd = cliCommands.find((cmd) => cmd.command === 'search-tokens:backfill')!
    await backfillCmd.run(['--entity', 'customers:customer_entity'])
    expect(process.exitCode).toBeUndefined()
    expect(errorSpy).not.toHaveBeenCalled()
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('OM_SEARCH_ENABLED=false'))

    logSpy.mockClear()
    const rekeyCmd = cliCommands.find((cmd) => cmd.command === 'search-tokens:rekey')!
    await rekeyCmd.run(['--global', '--entity', 'customers:customer_entity'])
    expect(process.exitCode).toBeUndefined()
    expect(errorSpy).not.toHaveBeenCalled()
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('OM_SEARCH_ENABLED=false'))
  })
})
