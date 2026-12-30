/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { generateDek, decryptWithAesGcm } from '../aes'
import { TenantDataEncryptionService } from '../tenantDataEncryptionService'
import { getEncryptionPolicyMemo, invalidateEncryptionPolicyMemos } from '../policyMemo'
import { decryptIndexDocForSearch, encryptIndexDocForStorage } from '../indexDoc'
import { runInOwnedRequestScope } from '../../di/request-scope'

type PolicyRow = {
  entity_id: string
  tenant_id: string | null
  organization_id: string | null
  fields_json: Array<{ field: string; hashField?: string | null }>
}

function makeMockKyselyExecutor(opts: {
  isTransaction: boolean
  getRows: (compiled: CompiledQuery) => PolicyRow[]
}) {
  const executed: CompiledQuery[] = []
  const executor = {
    executeQuery: async (compiled: CompiledQuery) => {
      executed.push(compiled)
      return { rows: opts.getRows(compiled) }
    },
    transformQuery: (node: unknown) => node,
    compileQuery: (node: any) => new PostgresQueryCompiler().compileQuery(node),
    withPlugins: function () { return this },
    withoutPlugins: function () { return this },
    withPlugin: function () { return this },
    withConnectionProvider: function () { return this },
  }
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => ({
        init: async () => {},
        acquireConnection: async () => ({
          executeQuery: executor.executeQuery,
          streamQuery: async function* () {},
        }),
        beginTransaction: async () => {},
        commitTransaction: async () => {},
        rollbackTransaction: async () => {},
        releaseConnection: async () => {},
        destroy: async () => {},
      }),
      createIntrospector: (kysely) => new PostgresIntrospector(kysely),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  Object.defineProperty(db, 'isTransaction', { value: opts.isTransaction, configurable: true })
  return { db, executed }
}

describe('TenantDataEncryptionService Kysely trx routing & memo isolation (#11996)', () => {
  const originalToggle = process.env.TENANT_DATA_ENCRYPTION
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const organizationId = '22222222-2222-4222-8222-222222222222'
  const fixedKey = generateDek()

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    invalidateEncryptionPolicyMemos()
  })

  afterEach(() => {
    if (originalToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalToggle
    invalidateEncryptionPolicyMemos()
  })

  function createService(emExecute: jest.Mock) {
    const em = { execute: emExecute } as unknown as EntityManager
    const service = new TenantDataEncryptionService(em, {
      kms: {
        isHealthy: () => true,
        getTenantDek: async () => ({ tenantId, key: fixedKey, fetchedAt: Date.now() }),
        createTenantDek: async () => ({ tenantId, key: fixedKey, fetchedAt: Date.now() }),
      },
    })
    return { service, em }
  }

  it('routes policy, encrypt, decrypt, and write-decision reads onto trx without calling em.execute', async () => {
    const entityId = 'test:trx_routing'
    const emExecute = jest.fn(async () => {
      throw new Error('nested pool checkout via em.execute must not happen when trx is supplied')
    })
    const { service } = createService(emExecute)
    const { db: trx, executed } = makeMockKyselyExecutor({
      isTransaction: true,
      getRows: () => [
        { entity_id: entityId, tenant_id: tenantId, organization_id: organizationId, fields_json: [{ field: 'secret' }] },
      ],
    })

    const fields = await service.getEncryptedFieldNames(entityId, tenantId, organizationId, { trx })
    expect(fields).toEqual(['secret'])
    expect(emExecute).not.toHaveBeenCalled()
    expect(executed).toHaveLength(1)
    expect(executed[0].sql).toContain('from encryption_maps')
    expect(executed[0].sql.toLowerCase()).not.toContain('is not distinct from')
    expect(executed[0].sql).toContain('tenant_id = $2')
    expect(executed[0].sql).toContain('organization_id = $3')

    const encrypted = await service.encryptEntityPayload(
      entityId,
      { id: '1', secret: 'classified' },
      tenantId,
      organizationId,
      { trx },
    )
    expect(encrypted.secret).not.toBe('classified')
    expect(decryptWithAesGcm(String(encrypted.secret), fixedKey, {
      aad: { tenantId, entityId, field: 'secret', recordId: '1' },
    })).toBe('classified')

    const decrypted = await service.decryptEntityPayload(
      entityId,
      encrypted,
      tenantId,
      organizationId,
      { trx },
    )
    expect(decrypted.secret).toBe('classified')

    const decision = await service.resolveWriteDecision(
      entityId,
      { secret: 'next-value' },
      { tenantId, organizationId },
      { trx },
    )
    expect(decision.fields).toEqual(['secret'])
    expect(decision.writeDek?.key).toBe(fixedKey)

    const sealed = await service.sealWithWriteDecision(
      entityId,
      { secret: 'next-value' },
      { tenantId, organizationId },
      decision,
      { trx },
    )
    expect(decryptWithAesGcm(String(sealed.secret), fixedKey, {
      aad: { tenantId, entityId, field: 'secret' },
    })).toBe('next-value')

    // All five calls reused the single transaction-keyed memo entry on trx; em.execute was never called.
    expect(executed).toHaveLength(1)
    expect(emExecute).not.toHaveBeenCalled()
  })

  it('resolves getEncryptedFieldNamesBatch through trx inside a Kysely transaction (and non-transactional Kysely) without em.execute, while preserving ORM-trx skip when trx is omitted', async () => {
    const entityA = 'test:trx_batch_a'
    const entityB = 'test:trx_batch_b'
    const emExecute = jest.fn(async () => {
      throw new Error('em.execute must not be called when trx is supplied')
    })
    const { service } = createService(emExecute)

    const { db: trx, executed: trxExecuted } = makeMockKyselyExecutor({
      isTransaction: true,
      getRows: () => [
        { entity_id: entityA, tenant_id: tenantId, organization_id: null, fields_json: [{ field: 'secret_a' }] },
        { entity_id: entityB, tenant_id: tenantId, organization_id: organizationId, fields_json: [{ field: 'secret_b' }] },
      ],
    })
    const inTrxResult = await service.getEncryptedFieldNamesBatch([entityA, entityB], tenantId, null, { trx })
    expect(inTrxResult.get(entityA)).toEqual(['secret_a'])
    expect(inTrxResult.get(entityB)).toEqual(['secret_b'])
    expect(trxExecuted).toHaveLength(1)
    expect(emExecute).not.toHaveBeenCalled()

    // Reusing the same trx hits its transaction-keyed WeakMap memo with no extra query.
    const repeatResult = await service.getEncryptedFieldNamesBatch([entityA, entityB], tenantId, null, { trx })
    expect(repeatResult.get(entityA)).toEqual(['secret_a'])
    expect(repeatResult.get(entityB)).toEqual(['secret_b'])
    expect(trxExecuted).toHaveLength(1)

    // Without trx, an active ORM EntityManager transaction still skips diagnostic batch reads.
    const ormTrxEm = {
      execute: emExecute,
      isInTransaction: () => true,
    } as unknown as EntityManager
    const ormTrxResult = await service.getEncryptedFieldNamesBatch([entityA], tenantId, null, { em: ormTrxEm })
    expect(ormTrxResult.size).toBe(0)
    expect(emExecute).not.toHaveBeenCalled()

    // Non-transactional Kysely executor also routes through Kysely without calling em.execute.
    const { db: plainDb, executed: plainExecuted } = makeMockKyselyExecutor({
      isTransaction: false,
      getRows: () => [
        { entity_id: entityA, tenant_id: tenantId, organization_id: null, fields_json: [{ field: 'secret_a' }] },
      ],
    })
    const plainResult = await service.getEncryptedFieldNamesBatch([entityA], tenantId, null, { trx: plainDb })
    expect(plainResult.get(entityA)).toEqual(['secret_a'])
    expect(plainExecuted).toHaveLength(1)
    expect(emExecute).not.toHaveBeenCalled()
  })

  it('isolates Kysely transaction memos from request scope, non-transactional em, and sibling transactions', async () => {
    const entityId = 'test:trx_memo_isolation'
    let committedField = 'committed_field'
    const emExecute = jest.fn(async () => [
      { entity_id: entityId, tenant_id: tenantId, organization_id: organizationId, fields_json: [{ field: committedField }] },
    ])
    const { service, em } = createService(emExecute)

    const trx1 = makeMockKyselyExecutor({
      isTransaction: true,
      getRows: () => [
        { entity_id: entityId, tenant_id: tenantId, organization_id: organizationId, fields_json: [{ field: 'trx1_uncommitted' }] },
      ],
    })
    const trx2 = makeMockKyselyExecutor({
      isTransaction: true,
      getRows: () => [
        { entity_id: entityId, tenant_id: tenantId, organization_id: organizationId, fields_json: [{ field: 'trx2_uncommitted' }] },
      ],
    })

    await runInOwnedRequestScope(async () => {
      // 1. Warm the request memo outside any transaction.
      await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em }))
        .resolves.toEqual(['committed_field'])
      expect(emExecute).toHaveBeenCalledTimes(1)

      // 2. Read inside trx1: must bypass request memo and see trx1's snapshot.
      await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em, trx: trx1.db }))
        .resolves.toEqual(['trx1_uncommitted'])
      // Second read on the same trx1 hits trx1's own WeakMap memo (no second query).
      await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId, { trx: trx1.db }))
        .resolves.toEqual(['trx1_uncommitted'])
      expect(trx1.executed).toHaveLength(1)
      expect(getEncryptionPolicyMemo(undefined, trx1.db).size).toBe(1)

      // 3. Sibling trx2 gets its own isolated memo.
      await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em, trx: trx2.db }))
        .resolves.toEqual(['trx2_uncommitted'])
      expect(trx2.executed).toHaveLength(1)

      // 4. Request memo was never poisoned by trx1 or trx2 and still serves the committed policy.
      committedField = 'changed_outside_memo'
      await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em }))
        .resolves.toEqual(['committed_field'])
      expect(emExecute).toHaveBeenCalledTimes(1)

      // 5. Global invalidation retires trx1's memo as well.
      invalidateEncryptionPolicyMemos()
      await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId, { trx: trx1.db }))
        .resolves.toEqual(['trx1_uncommitted'])
      expect(trx1.executed).toHaveLength(2)
    })
  })

  it('threads em and trx through decryptIndexDocForSearch and encryptIndexDocForStorage including customer parent entity', async () => {
    const em = { id: 'em-1' } as unknown as EntityManager
    const { db: trx } = makeMockKyselyExecutor({ isTransaction: true, getRows: () => [] })
    const decryptEntityPayload = jest.fn(async (_entityId: string, payload: Record<string, unknown>) => payload)
    const encryptEntityPayload = jest.fn(async (_entityId: string, payload: Record<string, unknown>) => payload)
    const mockService = {
      isEnabled: () => true,
      decryptEntityPayload,
      encryptEntityPayload,
    } as unknown as TenantDataEncryptionService

    await decryptIndexDocForSearch(
      'customers:customer_person_profile',
      { id: '1', display_name: 'enc' },
      { tenantId, organizationId, em, trx },
      mockService,
    )
    expect(decryptEntityPayload).toHaveBeenNthCalledWith(
      1,
      'customers:customer_person_profile',
      expect.any(Object),
      tenantId,
      organizationId,
      { em, trx },
    )
    expect(decryptEntityPayload).toHaveBeenNthCalledWith(
      2,
      'customers:customer_entity',
      expect.any(Object),
      tenantId,
      organizationId,
      { em, trx },
    )

    await encryptIndexDocForStorage(
      'customers:customer_company_profile',
      { id: '2', display_name: 'plain' },
      { tenantId, organizationId, em, trx },
      mockService,
    )
    expect(encryptEntityPayload).toHaveBeenNthCalledWith(
      1,
      'customers:customer_company_profile',
      expect.any(Object),
      tenantId,
      organizationId,
      { em, trx },
    )
    expect(encryptEntityPayload).toHaveBeenNthCalledWith(
      2,
      'customers:customer_entity',
      expect.any(Object),
      tenantId,
      organizationId,
      { em, trx },
    )
  })
})
