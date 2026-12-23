import { recordIndexerError } from '@open-mercato/shared/lib/indexers/error-log'
import {
  replaceSearchTokensForBatch,
  deleteSearchTokensForRecord,
  resolveEncryptedFieldsForTokenPolicy,
} from '../lib/search-tokens'
import { registerSearchModuleConfigs } from '@open-mercato/shared/modules/search'
import {
  upsertIndexBatch,
  assertIndexBatchWritesLanded,
  QueryIndexBatchWriteError,
  type AnyRow,
} from '../lib/batch'
import { createTokenDocDecryptor } from '../lib/decrypt-for-tokens'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'

jest.mock('@open-mercato/shared/lib/indexers/error-log', () => ({
  recordIndexerError: jest.fn(async () => undefined),
}))

jest.mock('../lib/search-tokens', () => ({
  replaceSearchTokensForBatch: jest.fn(async () => undefined),
  deleteSearchTokensForRecord: jest.fn(async () => undefined),
  isSearchDebugEnabled: () => false,
  resolveCiphertextGuard: jest.requireActual('../lib/search-tokens').resolveCiphertextGuard,
  resolveEncryptedFieldsForTokenPolicy: jest.fn(async () => new Set()),
}))

const mockRecordIndexerError = recordIndexerError as jest.MockedFunction<typeof recordIndexerError>
const mockReplaceSearchTokens = replaceSearchTokensForBatch as jest.MockedFunction<typeof replaceSearchTokensForBatch>
const mockDeleteSearchTokens = deleteSearchTokensForRecord as jest.MockedFunction<typeof deleteSearchTokensForRecord>
const mockResolveEncryptedFields = resolveEncryptedFieldsForTokenPolicy as jest.MockedFunction<typeof resolveEncryptedFieldsForTokenPolicy>

type InsertCall = { table: string; onConflict: boolean; values: any }

type FakeDbConfig = {
  /** Error thrown by the bulk `INSERT ... ON CONFLICT` statement. */
  bulkError?: unknown
  /** Error thrown by the per-row fallback insert for a given record id. */
  rowInsertError?: (entityId: string) => unknown | undefined
  /** Whether the per-row UPDATE matches an existing row, per record id and attempt number. */
  updateMatches?: (entityId: string, attempt: number) => boolean
}

/**
 * Minimal Kysely test double. Distinguishes the bulk upsert (which calls `onConflict`)
 * from the per-row fallback inserts, records which record ids actually reached the
 * database, and blows up if anything opens a transaction.
 */
function createFakeDb(config: FakeDbConfig = {}) {
  const inserts: InsertCall[] = []
  const writtenIds: string[] = []
  const updateAttempts = new Map<string, number>()
  let transactionCalls = 0

  const makeOcStub = (): any => {
    const oc: any = {
      columns: () => oc,
      doUpdateSet: () => oc,
      doNothing: () => oc,
    }
    return oc
  }

  const selectChain = (): any => {
    const chain: any = {
      select: () => chain,
      selectAll: () => chain,
      where: () => chain,
      execute: async () => [],
      executeTakeFirst: async () => undefined,
    }
    return chain
  }

  const insertChain = (table: string): any => {
    const call: InsertCall = { table, onConflict: false, values: undefined }
    const chain: any = {
      values: (values: any) => {
        call.values = values
        return chain
      },
      onConflict: (cb: unknown) => {
        call.onConflict = true
        if (typeof cb === 'function') {
          try { (cb as (oc: any) => unknown)(makeOcStub()) } catch { /* builder shape only */ }
        }
        return chain
      },
      execute: async () => {
        inserts.push(call)
        if (call.onConflict) {
          if (config.bulkError) throw config.bulkError
          for (const row of call.values as any[]) writtenIds.push(String(row.entity_id))
          return []
        }
        const entityId = String(call.values.entity_id)
        const error = config.rowInsertError?.(entityId)
        if (error) throw error
        writtenIds.push(entityId)
        return []
      },
    }
    return chain
  }

  const updateChain = (): any => {
    const wheres: any[][] = []
    const chain: any = {
      set: () => chain,
      where: (...args: any[]) => {
        wheres.push(args)
        return chain
      },
      executeTakeFirst: async () => {
        const idWhere = wheres.find((where) => where[0] === 'entity_id')
        const entityId = idWhere ? String(idWhere[2]) : ''
        const attempt = (updateAttempts.get(entityId) ?? 0) + 1
        updateAttempts.set(entityId, attempt)
        const matched = config.updateMatches?.(entityId, attempt) ?? false
        if (matched) writtenIds.push(entityId)
        return { numUpdatedRows: matched ? BigInt(1) : BigInt(0) }
      },
    }
    return chain
  }

  const db: any = {
    selectFrom: () => selectChain(),
    insertInto: (table: unknown) => insertChain(String(table)),
    updateTable: () => updateChain(),
    deleteFrom: () => updateChain(),
    transaction: () => {
      transactionCalls += 1
      throw new Error('the per-row fallback must not run inside a transaction')
    },
  }

  return {
    db,
    inserts,
    writtenIds,
    get transactionCalls() { return transactionCalls },
  }
}

function makeRows(ids: string[]): AnyRow[] {
  return ids.map((id) => ({ id, title: `record ${id}`, organization_id: 'org-1', tenant_id: 'tenant-1' }))
}

const SCOPE = { orgId: 'org-1', tenantId: 'tenant-1' }

describe('upsertIndexBatch write accounting (GSM-266)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockReplaceSearchTokens.mockResolvedValue(undefined as never)
  })

  it('reports every row written on the happy bulk path', async () => {
    const fake = createFakeDb()

    const result = await upsertIndexBatch(fake.db, 'example:todo', makeRows(['1', '2', '3']), SCOPE)

    expect(result).toEqual({ attempted: 3, written: 3, failedRecordIds: [], searchTokenFailures: 0 })
    expect(fake.writtenIds).toEqual(['1', '2', '3'])
    expect(mockRecordIndexerError).not.toHaveBeenCalled()
  })

  it('writes tokens only for records the shouldIndex gate accepts and deletes the rest', async () => {
    const fake = createFakeDb()
    const queryEngine = { query: jest.fn() }
    const gate = jest.fn((ctx: any) => {
      if (ctx.record.id === '3') throw new Error('lookup failed')
      return ctx.record.id === '1'
    })
    registerSearchModuleConfigs([{ entities: [{ entityId: 'example:todo', shouldIndex: gate }] }])
    try {
      const result = await upsertIndexBatch(fake.db, 'example:todo', makeRows(['1', '2', '3']), SCOPE, {
        searchTokenGateQueryEngine: queryEngine as any,
      })
      expect(result.written).toBe(3)
    } finally {
      registerSearchModuleConfigs([])
    }

    expect(gate).toHaveBeenCalledTimes(3)
    expect(gate.mock.calls[0][0]).toEqual(expect.objectContaining({
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      queryEngine,
    }))
    expect(mockReplaceSearchTokens).toHaveBeenCalledTimes(1)
    expect(mockReplaceSearchTokens.mock.calls[0][1].map((payload) => payload.recordId)).toEqual(['1'])
    expect(mockDeleteSearchTokens.mock.calls.map((call) => call[1].recordId)).toEqual(['2', '3'])
  })

  it('leaves token writes untouched for entities without a shouldIndex gate', async () => {
    const fake = createFakeDb()

    await upsertIndexBatch(fake.db, 'example:todo', makeRows(['1', '2']), SCOPE)

    expect(mockReplaceSearchTokens.mock.calls[0][1].map((payload) => payload.recordId)).toEqual(['1', '2'])
    expect(mockDeleteSearchTokens).not.toHaveBeenCalled()
  })

  it('records the bulk failure and still writes every row through the fallback', async () => {
    const fake = createFakeDb({ bulkError: new Error('bulk upsert exploded') })

    const result = await upsertIndexBatch(fake.db, 'example:todo', makeRows(['1', '2', '3']), SCOPE)

    expect(result.written).toBe(3)
    expect(result.attempted).toBe(3)
    expect(result.failedRecordIds).toEqual([])
    expect(fake.writtenIds).toEqual(['1', '2', '3'])
    expect(mockRecordIndexerError).toHaveBeenCalledTimes(1)
    expect(mockRecordIndexerError).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ handler: 'query_index:reindex-batch:bulk', source: 'query_index' }),
    )
  })

  // The regression that let a record vanish in production: the fallback used to run
  // inside a transaction, so one failing row aborted it and every sibling row was
  // silently rolled back at COMMIT while this function reported success.
  it('keeps writing the remaining rows after one row fails', async () => {
    const fake = createFakeDb({
      bulkError: new Error('bulk upsert exploded'),
      rowInsertError: (entityId) => (entityId === '2' ? new Error('invalid input syntax for type uuid: ""') : undefined),
    })

    const result = await upsertIndexBatch(fake.db, 'example:todo', makeRows(['1', '2', '3']), SCOPE)

    expect(result.written).toBe(2)
    expect(result.attempted).toBe(3)
    expect(result.failedRecordIds).toEqual(['2'])
    expect(fake.writtenIds).toEqual(['1', '3'])
    expect(fake.transactionCalls).toBe(0)
    expect(mockRecordIndexerError).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ handler: 'query_index:reindex-batch:row', recordId: '2' }),
    )
    expect(mockReplaceSearchTokens).toHaveBeenCalledWith(
      expect.anything(),
      [expect.objectContaining({ recordId: '1' }), expect.objectContaining({ recordId: '3' })],
    )
  })

  it('counts a row as written when a concurrent insert race resolves via the update retry', async () => {
    const duplicateKeyError = Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' })
    const fake = createFakeDb({
      bulkError: new Error('bulk upsert exploded'),
      rowInsertError: (entityId) => (entityId === '2' ? duplicateKeyError : undefined),
      // The concurrent writer's row only exists on the retry.
      updateMatches: (entityId, attempt) => entityId === '2' && attempt === 2,
    })

    const result = await upsertIndexBatch(fake.db, 'example:todo', makeRows(['1', '2', '3']), SCOPE)

    expect(result.written).toBe(3)
    expect(result.failedRecordIds).toEqual([])
    expect(mockRecordIndexerError).toHaveBeenCalledTimes(1) // the bulk failure only
  })

  it('fails a row whose unique violation cannot be resolved by the update retry', async () => {
    const duplicateKeyError = Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' })
    const fake = createFakeDb({
      bulkError: new Error('bulk upsert exploded'),
      rowInsertError: (entityId) => (entityId === '2' ? duplicateKeyError : undefined),
    })

    const result = await upsertIndexBatch(fake.db, 'example:todo', makeRows(['1', '2', '3']), SCOPE)

    expect(result.written).toBe(2)
    expect(result.failedRecordIds).toEqual(['2'])
  })

  it('skips a row whose document cannot be encrypted instead of indexing it in plaintext', async () => {
    const fake = createFakeDb()
    const encryptDoc = jest.fn(async (_entityType: string, doc: Record<string, unknown>) => {
      if (doc.id === '2') throw new Error('DEK unavailable')
      return doc
    })

    const result = await upsertIndexBatch(fake.db, 'example:todo', makeRows(['1', '2', '3']), SCOPE, { encryptDoc })

    expect(result.attempted).toBe(3)
    expect(result.written).toBe(2)
    expect(result.failedRecordIds).toEqual(['2'])

    const bulkInsert = fake.inserts.find((call) => call.onConflict)
    expect(bulkInsert?.values.map((row: any) => row.entity_id)).toEqual(['1', '3'])
    expect(mockReplaceSearchTokens).toHaveBeenCalledWith(
      expect.anything(),
      [expect.objectContaining({ recordId: '1' }), expect.objectContaining({ recordId: '3' })],
    )
  })

  it('reports a search token failure without failing the indexed rows', async () => {
    const fake = createFakeDb()
    mockReplaceSearchTokens.mockRejectedValueOnce(new Error('token write failed'))

    const result = await upsertIndexBatch(fake.db, 'example:todo', makeRows(['1', '2']), SCOPE)

    expect(result.written).toBe(2)
    expect(result.failedRecordIds).toEqual([])
    expect(result.searchTokenFailures).toBe(1)
    expect(mockRecordIndexerError).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ source: 'fulltext' }),
    )
  })

  it('reads the ciphertext guard per row, straight after that row is decrypted', async () => {
    const fake = createFakeDb()
    const events: string[] = []
    const decryptDoc = jest.fn(async (_entityType: string, doc: Record<string, unknown>) => {
      events.push(`decrypt:${String(doc.id)}`)
      return doc
    })
    const ciphertextGuard = jest.fn(() => {
      events.push('guard')
      return true
    })

    await upsertIndexBatch(fake.db, 'example:todo', makeRows(['1', '2']), SCOPE, { decryptDoc, ciphertextGuard })

    expect(events).toEqual(['decrypt:1', 'guard', 'decrypt:2', 'guard'])
    const payloads = mockReplaceSearchTokens.mock.calls[0][1]
    expect(payloads.map((payload) => [payload.recordId, payload.guardCiphertext])).toEqual([['1', true], ['2', true]])
  })

  it('keeps the guard on for rows decrypted before Vault recovered mid-batch', async () => {
    const fake = createFakeDb()
    let vaultReachable = false
    const decryptDoc = jest.fn(async (_entityType: string, doc: Record<string, unknown>) => {
      if (doc.id === '2') vaultReachable = true
      return doc
    })

    await upsertIndexBatch(fake.db, 'example:todo', makeRows(['1', '2']), SCOPE, {
      decryptDoc,
      ciphertextGuard: () => !vaultReachable,
    })

    const payloads = mockReplaceSearchTokens.mock.calls[0][1]
    expect(payloads.map((payload) => [payload.recordId, payload.guardCiphertext])).toEqual([['1', true], ['2', false]])
  })

  it('guards a row whose decrypt failed even while the KMS reports healthy', async () => {
    const fake = createFakeDb()
    const decryptDoc = jest.fn(async (_entityType: string, doc: Record<string, unknown>) => {
      if (doc.id === '1') throw new Error('decrypt failed')
      return doc
    })

    await upsertIndexBatch(fake.db, 'example:todo', makeRows(['1', '2']), SCOPE, {
      decryptDoc,
      ciphertextGuard: () => false,
    })

    const payloads = mockReplaceSearchTokens.mock.calls[0][1]
    expect(payloads.map((payload) => [payload.recordId, payload.guardCiphertext])).toEqual([['1', true], ['2', false]])
  })

  it('reports a failed decrypt through reportError as well as the indexer error log', async () => {
    const fake = createFakeDb()
    const failure = new Error('decrypt failed')
    const reported: unknown[] = []
    const dispose = registerTelemetryErrorReporter((error) => {
      reported.push(error)
    })
    try {
      await upsertIndexBatch(fake.db, 'example:todo', makeRows(['1']), SCOPE, {
        decryptDoc: jest.fn(async () => {
          throw failure
        }),
      })
    } finally {
      dispose()
    }

    expect(reported).toEqual([failure])
  })

  it('a rebuild with no read key for one record keeps it without tokens, reports it, counts it and finishes the others (D37)', async () => {
    const previousToggle = process.env.TENANT_DATA_ENCRYPTION
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const fake = createFakeDb()
    const unavailable = new EncryptionUnavailableError()
    const encryption = {
      isEnabled: () => true,
      getReadDeks: async () => [],
      decryptEntityPayload: async (_entityId: string, payload: Record<string, unknown>) => {
        if (payload.id === '1') throw unavailable
        return payload
      },
    } as unknown as TenantDataEncryptionService
    const decryptor = createTokenDocDecryptor(encryption)
    const reported: unknown[] = []
    const dispose = registerTelemetryErrorReporter((error) => {
      reported.push(error)
    })
    try {
      const result = await upsertIndexBatch(fake.db, 'example:todo', makeRows(['1', '2']), SCOPE, {
        decryptDoc: decryptor.decryptDoc,
        ciphertextGuard: decryptor.ciphertextGuard,
      })

      expect(result).toMatchObject({ attempted: 2, written: 2, failedRecordIds: [] })
      const payloads = mockReplaceSearchTokens.mock.calls[0][1]
      expect(payloads.map((payload) => [payload.recordId, payload.guardCiphertext])).toEqual([['1', true], ['2', false]])
      expect(decryptor.keyUnavailableCount()).toBe(1)
      expect(reported).toEqual([unavailable])
    } finally {
      dispose()
      if (previousToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = previousToggle
    }
  })

  it('leaves the guard to the token writer when no ciphertextGuard is given', async () => {
    const fake = createFakeDb()

    await upsertIndexBatch(fake.db, 'example:todo', makeRows(['1']), SCOPE)

    const payloads = mockReplaceSearchTokens.mock.calls[0][1]
    expect(payloads.every((payload) => !('guardCiphertext' in payload))).toBe(true)
  })

  it('returns an empty result for an empty batch', async () => {
    const fake = createFakeDb()

    const result = await upsertIndexBatch(fake.db, 'example:todo', [], SCOPE)

    expect(result).toEqual({ attempted: 0, written: 0, failedRecordIds: [], searchTokenFailures: 0 })
  })

  it('deduplicates concurrent resolveEncryptedFieldsForTokenPolicy calls per tenant within a batch', async () => {
    const fake = createFakeDb()
    mockResolveEncryptedFields.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      return new Set(['status'])
    })

    const rows: AnyRow[] = [
      { id: '1', title: 'one', organization_id: 'org-1', tenant_id: 'tenant-1' },
      { id: '2', title: 'two', organization_id: 'org-1', tenant_id: 'tenant-1' },
      { id: '3', title: 'three', organization_id: 'org-1', tenant_id: 'tenant-1' },
      { id: '4', title: 'four', organization_id: 'org-2', tenant_id: 'tenant-2' },
    ]

    await upsertIndexBatch(fake.db, 'example:todo', rows, {})

    expect(mockResolveEncryptedFields).toHaveBeenCalledTimes(2)
    expect(mockResolveEncryptedFields.mock.calls.map((call) => call[0].tenantId).sort()).toEqual(['tenant-1', 'tenant-2'])
  })

  it('caches and forwards distinct organizationId scopes to resolveEncryptedFieldsForTokenPolicy within a tenant (#11995)', async () => {
    const fake = createFakeDb()
    mockResolveEncryptedFields.mockImplementation(async (params) => (
      params.organizationId === 'org-a' ? new Set(['org_secret']) : new Set()
    ))

    const rows: AnyRow[] = [
      { id: '1', title: 'one', organization_id: 'org-a', tenant_id: 'tenant-1' },
      { id: '2', title: 'two', organization_id: 'org-a', tenant_id: 'tenant-1' },
      { id: '3', title: 'three', organization_id: 'org-b', tenant_id: 'tenant-1' },
    ]

    await upsertIndexBatch(fake.db, 'example:todo', rows, {})

    expect(mockResolveEncryptedFields).toHaveBeenCalledTimes(2)
    expect(mockResolveEncryptedFields.mock.calls.map((call) => call[0].organizationId).sort()).toEqual(['org-a', 'org-b'])
    const payloads = mockReplaceSearchTokens.mock.calls.at(-1)?.[1] ?? []
    expect(payloads.find((p) => p.recordId === '1')?.encryptedFields?.has('org_secret')).toBe(true)
    expect(payloads.find((p) => p.recordId === '3')?.encryptedFields?.has('org_secret')).toBe(false)
  })

  it('propagates null encryptedFields and records token failure when replaceSearchTokensForBatch fails closed (#11995)', async () => {
    const fake = createFakeDb()
    mockResolveEncryptedFields.mockResolvedValueOnce(null)
    mockReplaceSearchTokens.mockRejectedValueOnce(new EncryptionUnavailableError())

    const result = await upsertIndexBatch(fake.db, 'example:todo', makeRows(['1', '2']), SCOPE)

    expect(result.written).toBe(2)
    expect(result.failedRecordIds).toEqual([])
    expect(result.searchTokenFailures).toBe(1)
    expect(mockReplaceSearchTokens).toHaveBeenCalledWith(
      expect.anything(),
      [
        expect.objectContaining({ recordId: '1', encryptedFields: null }),
        expect.objectContaining({ recordId: '2', encryptedFields: null }),
      ],
    )
    expect(mockRecordIndexerError).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        source: 'fulltext',
        handler: 'query_index:reindex-batch',
        error: expect.any(EncryptionUnavailableError),
      }),
    )
  })

  it('gates custom_field_defs encrypted=true on isTenantDataEncryptionEnabled() (#11995)', async () => {
    const previousToggle = process.env.TENANT_DATA_ENCRYPTION
    const makeCfDb = () => {
      const fake = createFakeDb()
      fake.db.selectFrom = (table: unknown) => {
        const tableName = String(table)
        const chain: any = {
          select: () => chain,
          selectAll: () => chain,
          where: () => chain,
          execute: async () => {
            if (tableName === 'custom_field_values') {
              return [{
                record_id: '1',
                field_key: 'secret_note',
                value_text: 'classified',
                value_multiline: null,
                value_int: null,
                value_float: null,
                value_bool: null,
                organization_id: 'org-1',
                tenant_id: 'tenant-1',
              }]
            }
            if (tableName === 'custom_field_defs') {
              return [{
                key: 'secret_note',
                kind: 'text',
                config_json: { encrypted: true },
                organization_id: 'org-1',
                tenant_id: 'tenant-1',
                deleted_at: null,
                updated_at: new Date(),
              }]
            }
            return []
          },
          executeTakeFirst: async () => undefined,
        }
        return chain
      }
      return fake
    }

    try {
      process.env.TENANT_DATA_ENCRYPTION = 'yes'
      mockResolveEncryptedFields.mockResolvedValueOnce(new Set())
      await upsertIndexBatch(makeCfDb().db, 'example:todo', makeRows(['1']), SCOPE)
      const enabledPayloads = mockReplaceSearchTokens.mock.calls.at(-1)?.[1] ?? []
      expect(enabledPayloads[0]?.encryptedFields?.has('cf:secret_note')).toBe(true)

      process.env.TENANT_DATA_ENCRYPTION = 'false'
      mockResolveEncryptedFields.mockResolvedValueOnce(new Set())
      await upsertIndexBatch(makeCfDb().db, 'example:todo', makeRows(['1']), SCOPE)
      const disabledPayloads = mockReplaceSearchTokens.mock.calls.at(-1)?.[1] ?? []
      expect(disabledPayloads[0]?.encryptedFields?.has('cf:secret_note')).toBe(false)
    } finally {
      if (previousToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = previousToggle
    }
  })
})

describe('assertIndexBatchWritesLanded', () => {
  it('passes when every attempted row landed', () => {
    expect(() => assertIndexBatchWritesLanded('example:todo', {
      attempted: 3, written: 3, failedRecordIds: [], searchTokenFailures: 0,
    })).not.toThrow()
  })

  it('throws a typed error naming the lost records', () => {
    expect(() => assertIndexBatchWritesLanded('example:todo', {
      attempted: 3, written: 2, failedRecordIds: ['2'], searchTokenFailures: 0,
    })).toThrow(QueryIndexBatchWriteError)

    try {
      assertIndexBatchWritesLanded('example:todo', {
        attempted: 3, written: 2, failedRecordIds: ['2'], searchTokenFailures: 0,
      })
    } catch (error) {
      const typed = error as QueryIndexBatchWriteError
      expect(typed.message).toContain('example:todo')
      expect(typed.message).toContain('wrote 2 of 3 records')
      expect(typed.failedRecordIds).toEqual(['2'])
    }
  })
})
