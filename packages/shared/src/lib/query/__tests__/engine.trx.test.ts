/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import { BasicQueryEngine, clearEncryptedLikeFieldsCache } from '../engine'

function makeFakeKyselyDb(opts: { isTransaction: boolean; rows: Record<string, unknown>[] }) {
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
  const db: any = {
    isTransaction: opts.isTransaction,
    selectFrom: (table: any) => makeSelectChain(table),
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
  })

  afterEach(() => {
    if (originalEncryptionToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalEncryptionToggle
    if (originalSearchToggle === undefined) delete process.env.OM_SEARCH_ENABLED
    else process.env.OM_SEARCH_ENABLED = originalSearchToggle
    clearEncryptedLikeFieldsCache()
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
})
