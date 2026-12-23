/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import { PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { BasicQueryEngine, clearEncryptedLikeFieldsCache } from '../engine'
import { SortDir } from '../types'
import { resetCiphertextLikeWarnCache } from '../ciphertext-search-warning'
import { TenantDataEncryptionService } from '../../encryption/tenantDataEncryptionService'
import { invalidateEncryptionPolicyMemos } from '../../encryption/policyMemo'

jest.mock('../../logger', () => {
  const warn = jest.fn()
  const debug = jest.fn()
  const error = jest.fn()
  const child = jest.fn(() => ({ warn, debug, error }))
  return { createLogger: jest.fn(() => ({ child })), __warn: warn, __debug: debug, __error: error }
})

const loggerModule = jest.requireMock('../../logger') as { __warn: jest.Mock; __debug: jest.Mock; __error: jest.Mock }

function makeFakeKyselyDb(opts: {
  isTransaction: boolean
  rows: Record<string, unknown>[]
  onExecuteQuery?: (compiled: CompiledQuery) => { rows: unknown[] }
}) {
  const makeSelectChain = (table: string): any => {
    const chain: any = {
      select: () => chain,
      selectAll: () => chain,
      leftJoin: () => chain,
      innerJoin: () => chain,
      where: () => chain,
      orderBy: () => chain,
      groupBy: () => chain,
      limit: () => chain,
      offset: () => chain,
      distinct: () => chain,
      as: () => chain,
      execute: async () => (table === 'information_schema.columns' ? [] : opts.rows),
      executeTakeFirst: async () => {
        if (table === 'information_schema.columns') return { one: 1, data_type: 'uuid' }
        if (typeof table === 'object') return { count: String(opts.rows.length) }
        return { count: String(opts.rows.length) }
      },
    }
    return chain
  }
  const compiler = new PostgresQueryCompiler()
  const queryExecutor = {
    transformQuery: (node: unknown) => node,
    compileQuery: (node: any) => compiler.compileQuery(node),
    executeQuery: async (compiled: CompiledQuery) => (opts.onExecuteQuery ? opts.onExecuteQuery(compiled) : { rows: [] }),
    withPlugins: function () { return this },
    withoutPlugins: function () { return this },
    withPlugin: function () { return this },
    withConnectionProvider: function () { return this },
  }
  const db: any = {
    isTransaction: opts.isTransaction,
    selectFrom: (table: any) => makeSelectChain(table),
    getExecutor: () => queryExecutor,
  }
  return db
}

describe('BasicQueryEngine transactional executor forwarding & cache isolation (#11996)', () => {
  const originalEncryptionToggle = process.env.TENANT_DATA_ENCRYPTION
  const originalSearchToggle = process.env.OM_SEARCH_ENABLED

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.OM_SEARCH_ENABLED = 'false'
    clearEncryptedLikeFieldsCache()
    resetCiphertextLikeWarnCache()
    invalidateEncryptionPolicyMemos()
    loggerModule.__warn.mockClear()
    loggerModule.__debug.mockClear()
    loggerModule.__error.mockClear()
  })

  afterEach(() => {
    if (originalEncryptionToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalEncryptionToggle
    if (originalSearchToggle === undefined) delete process.env.OM_SEARCH_ENABLED
    else process.env.OM_SEARCH_ENABLED = originalSearchToggle
    clearEncryptedLikeFieldsCache()
    resetCiphertextLikeWarnCache()
    invalidateEncryptionPolicyMemos()
  })

  it('forwards { em, trx } to EncryptionResolver calls and never calls em.getKysely when trx is bound', async () => {
    const tenantId = '11111111-1111-4111-8111-111111111111'
    const organizationId = '22222222-2222-4222-8222-222222222222'
    const row = { id: '33333333-3333-4333-8333-333333333333', tenant_id: tenantId, organization_id: organizationId, title: 'sealed' }
    const trx = makeFakeKyselyDb({ isTransaction: true, rows: [row] })
    const getKysely = jest.fn(() => {
      throw new Error('em.getKysely must not be called when getDbFn returns trx')
    })
    const em = {
      getKysely,
      getMetadata: () => ({ getAll: () => ({}) }),
    } as unknown as EntityManager

    const getEncryptedFieldNames = jest.fn(async () => ['title'])
    const getEncryptedFieldNamesBatch = jest.fn(async () => new Map<string, readonly string[]>())
    const decryptEntityPayload = jest.fn(async (_entityId: string, payload: Record<string, unknown>) => ({
      ...payload,
      title: 'decrypted',
    }))

    const engine = new BasicQueryEngine(
      em,
      () => trx,
      () => ({
        isEnabled: () => true,
        getEncryptedFieldNames,
        getEncryptedFieldNamesBatch,
        decryptEntityPayload,
      }),
    )

    const result = await engine.query('example:todo', {
      tenantId,
      organizationId,
      filters: { id: { $eq: row.id } },
      fields: ['id', 'tenant_id', 'organization_id', 'title'],
      page: { page: 1, pageSize: 10 },
    })

    expect(result.items).toEqual([expect.objectContaining({ title: 'decrypted' })])
    expect(getKysely).not.toHaveBeenCalled()
    expect(getEncryptedFieldNames).toHaveBeenCalledWith(
      'example:todo',
      tenantId,
      organizationId,
      expect.objectContaining({ ignoreRuntimeHealth: true, em, trx }),
    )
    expect(decryptEntityPayload).toHaveBeenCalledWith(
      'example:todo',
      expect.objectContaining({ id: row.id }),
      tenantId,
      organizationId,
      expect.objectContaining({ em, trx }),
    )
    if (getEncryptedFieldNamesBatch.mock.calls.length > 0) {
      expect(getEncryptedFieldNamesBatch).toHaveBeenCalledWith(
        ['example:todo'],
        tenantId,
        null,
        expect.objectContaining({ ignoreRuntimeHealth: true, em, trx }),
      )
    }
  })

  it('forwards { em, trx } to the sort-candidate decryptor (#11486)', async () => {
    const tenantId = '11111111-1111-4111-8111-111111111111'
    const organizationId = '22222222-2222-4222-8222-222222222222'
    const row = { id: '33333333-3333-4333-8333-333333333333', tenant_id: tenantId, organization_id: organizationId, title: 'sealed' }
    const trx = makeFakeKyselyDb({ isTransaction: true, rows: [row] })
    const em = { getMetadata: () => ({ getAll: () => ({}) }) } as unknown as EntityManager
    const createFieldDecryptor = jest.fn(async () => ({
      decrypt: () => ({ payload: { title: 'decrypted' }, needsSlowPath: false as const }),
    }))
    const engine = new BasicQueryEngine(em, () => trx, () => ({
      isEnabled: () => true,
      getEncryptedFieldNames: async () => ['title'],
      decryptEntityPayload: async () => ({ title: 'decrypted' }),
      createFieldDecryptor,
    }))

    await engine.query('example:todo', {
      tenantId,
      organizationId,
      fields: ['id', 'tenant_id', 'organization_id', 'title'],
      sort: [{ field: 'title', dir: SortDir.Asc }],
      page: { page: 1, pageSize: 10 },
    })

    expect(createFieldDecryptor).toHaveBeenCalledTimes(1)
    expect(createFieldDecryptor).toHaveBeenCalledWith('example:todo', tenantId, organizationId, expect.objectContaining({ em, trx }))
  })

  it('bypasses encryptedLikeFieldsCache inside a transaction without polluting the shared cache', async () => {
    const tenantId = '44444444-4444-4444-8444-444444444444'
    const entity = 'example:todo'
    const em = {
      getMetadata: () => ({ getAll: () => ({}) }),
    } as unknown as EntityManager

    const nonTrxDb = makeFakeKyselyDb({ isTransaction: false, rows: [] })
    const nonTrxRead = jest.fn(async () => ['committed_field'])
    const nonTrxEngine = new BasicQueryEngine(
      em,
      () => nonTrxDb,
      () => ({
        isEnabled: () => true,
        getEncryptedFieldNames: nonTrxRead,
      }),
    )

    // 1. Populate the module-global encryptedLikeFieldsCache outside a transaction.
    const cachedSet = await (nonTrxEngine as any).resolveKnownEncryptedLikeFields(entity, tenantId)
    expect(cachedSet?.has('committed_field')).toBe(true)
    expect(nonTrxRead).toHaveBeenCalledTimes(1)
    expect(nonTrxRead).toHaveBeenCalledWith(entity, tenantId, null, { ignoreRuntimeHealth: true })

    // 2. Inside a transaction, resolveKnownEncryptedLikeFields must bypass the cache and pass { em, trx }.
    const trxDb = makeFakeKyselyDb({ isTransaction: true, rows: [] })
    const trxRead = jest.fn(async () => ['trx_only_field'])
    const trxEngine = new BasicQueryEngine(
      em,
      () => trxDb,
      () => ({
        isEnabled: () => true,
        getEncryptedFieldNames: trxRead,
      }),
    )

    const trxSet1 = await (trxEngine as any).resolveKnownEncryptedLikeFields(entity, tenantId)
    const trxSet2 = await (trxEngine as any).resolveKnownEncryptedLikeFields(entity, tenantId)
    expect(trxSet1?.has('trx_only_field')).toBe(true)
    expect(trxSet1?.has('committed_field')).toBe(false)
    expect(trxSet2?.has('trx_only_field')).toBe(true)
    expect(trxRead).toHaveBeenCalledTimes(2)
    expect(trxRead).toHaveBeenCalledWith(
      entity,
      tenantId,
      null,
      { ignoreRuntimeHealth: true, em, trx: trxDb },
    )

    // 3. Subsequent non-transactional call still hits the original unpoisoned cache without re-reading.
    const afterSet = await (nonTrxEngine as any).resolveKnownEncryptedLikeFields(entity, tenantId)
    expect(afterSet?.has('committed_field')).toBe(true)
    expect(afterSet?.has('trx_only_field')).toBe(false)
    expect(nonTrxRead).toHaveBeenCalledTimes(1)
  })

  it('preserves equality ciphertext diagnostics with a real TenantDataEncryptionService inside a Kysely transaction', async () => {
    const tenantId = '55555555-5555-4555-8555-555555555555'
    const organizationId = '66666666-6666-4666-8666-666666666666'
    const executedSql: string[] = []
    const trx = makeFakeKyselyDb({
      isTransaction: true,
      rows: [],
      onExecuteQuery: (compiled) => {
        executedSql.push(compiled.sql)
        return {
          rows: [
            {
              entity_id: 'example:todo',
              tenant_id: tenantId,
              organization_id: null,
              fields_json: [{ field: 'secret_code' }],
            },
          ],
        }
      },
    })
    const emExecute = jest.fn(async () => {
      throw new Error('em.execute must not be called when BasicQueryEngine runs on trx')
    })
    const getKysely = jest.fn(() => {
      throw new Error('em.getKysely must not be called when getDbFn returns trx')
    })
    const em = {
      execute: emExecute,
      getKysely,
      getMetadata: () => ({ getAll: () => ({}) }),
    } as unknown as EntityManager

    const realService = new TenantDataEncryptionService(em, {
      kms: { isHealthy: () => false, getTenantDek: jest.fn(), createTenantDek: jest.fn() },
    })
    const batchSpy = jest.spyOn(realService, 'getEncryptedFieldNamesBatch')

    const engine = new BasicQueryEngine(em, () => trx, () => realService)
    await engine.query('example:todo', {
      tenantId,
      organizationId,
      filters: { secret_code: { $eq: 'plain-secret' } },
      fields: ['id', 'secret_code'],
      page: { page: 1, pageSize: 10 },
    })

    expect(batchSpy).toHaveBeenCalledWith(
      ['example:todo'],
      tenantId,
      null,
      expect.objectContaining({ ignoreRuntimeHealth: true, em, trx }),
    )
    expect(executedSql.some((sqlText) => sqlText.includes('encryption_maps'))).toBe(true)
    expect(emExecute).not.toHaveBeenCalled()
    expect(getKysely).not.toHaveBeenCalled()
    expect(loggerModule.__warn).toHaveBeenCalledWith(
      'Equality filter compares against an encrypted column',
      expect.objectContaining({
        entity: 'example:todo',
        field: 'secret_code',
        reason: 'equality-on-ciphertext',
      }),
    )
  })

  it('handles no-executor EntityManager cleanly while surfacing errors from a failing configured executor resolver', () => {
    const stubService = { isEnabled: () => true }

    // Supported no-executor case: neither getDbFn nor em.getKysely is present.
    const noExecutorEm = { getMetadata: () => ({ getAll: () => ({}) }) } as unknown as EntityManager
    const noExecutorEngine = new BasicQueryEngine(noExecutorEm, undefined, () => stubService)
    expect((noExecutorEngine as any).getEncryptionService()).toBe(stubService)

    // Failing configured getDbFn must surface its error rather than silently returning non-transactional.
    const failingGetDbFn = new BasicQueryEngine(
      noExecutorEm,
      () => {
        throw new Error('configured getDbFn exploded')
      },
      () => stubService,
    )
    expect(() => (failingGetDbFn as any).getEncryptionService()).toThrow('configured getDbFn exploded')

    // Failing em.getKysely must also surface its error.
    const failingEm = {
      getKysely: () => {
        throw new Error('em.getKysely exploded')
      },
      getMetadata: () => ({ getAll: () => ({}) }),
    } as unknown as EntityManager
    const failingEmEngine = new BasicQueryEngine(failingEm, undefined, () => stubService)
    expect(() => (failingEmEngine as any).getEncryptionService()).toThrow('em.getKysely exploded')
  })
})
