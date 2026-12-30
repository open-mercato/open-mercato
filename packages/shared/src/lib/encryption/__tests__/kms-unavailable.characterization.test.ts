import { decryptWithAesGcm, encryptWithAesGcm } from '../aes'
import type { KmsService, TenantDek } from '../kms'
import { TenantDataEncryptionService } from '../tenantDataEncryptionService'
import { TenantEncryptionSubscriber, resetEncryptionPausedWarnThrottle } from '../subscriber'
import { registerEntityIds } from '../entityIds'

jest.mock('../../logger', () => {
  const logger: Record<string, unknown> = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  logger.child = () => logger
  return { createLogger: () => logger }
})

const ENTITY_ID = 'test:thing'
const tenantA = 'tenant-a'
const tenantB = 'tenant-b'
const keyA = Buffer.alloc(32, 11).toString('base64')

const META = {
  className: 'Thing',
  tableName: 'things',
  properties: {
    id: { name: 'id', fieldName: 'id' },
    secret: { name: 'secret', fieldName: 'secret' },
    label: { name: 'label', fieldName: 'label' },
    tenantId: { name: 'tenantId', fieldName: 'tenant_id' },
  },
} as never

const originalEnv = { ...process.env }

type VaultLikeKms = KmsService & { healthy: boolean; keys: Map<string, string> }

function vaultOnlyKms(keys: Record<string, string>): VaultLikeKms {
  const kms: VaultLikeKms = {
    healthy: true,
    keys: new Map(Object.entries(keys)),
    isHealthy: () => kms.healthy,
    async getTenantDek(tenantId: string): Promise<TenantDek | null> {
      const key = kms.keys.get(tenantId)
      if (!key) {
        kms.healthy = false
        return null
      }
      return { tenantId, key, fetchedAt: Date.now() }
    },
    async createTenantDek(): Promise<TenantDek | null> {
      return null
    },
  }
  return kms
}

function mapEm() {
  return {
    execute: async () => [
      { entity_id: ENTITY_ID, tenant_id: null, organization_id: null, fields_json: [{ field: 'secret' }] },
    ],
    getComparator: () => undefined,
    getMetadata: () => undefined,
  }
}

function buildService(kms: KmsService) {
  const em = mapEm()
  return { em, service: new TenantDataEncryptionService(em as never, { kms, isolatedKeyCache: true }) }
}

beforeEach(() => {
  process.env = { ...originalEnv }
  process.env.TENANT_DATA_ENCRYPTION = 'yes'
  delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
  registerEntityIds({ test: { thing: ENTITY_ID } })
  resetEncryptionPausedWarnThrottle()
})

afterAll(() => {
  process.env = { ...originalEnv }
})

describe('characterization: writes with no usable key', () => {
  it('encryptEntityPayload rejects under reject and stores plaintext only under plaintext while the KMS is unhealthy', async () => {
    const kms = vaultOnlyKms({})
    kms.healthy = false
    const { service } = buildService(kms)
    await expect(service.encryptEntityPayload(ENTITY_ID, { secret: 'plain' }, tenantA))
      .rejects.toMatchObject({ status: 503, body: { code: 'ENCRYPTION_UNAVAILABLE' } })
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    const result = await service.encryptEntityPayload(ENTITY_ID, { secret: 'plain' }, tenantA)
    expect(result.secret).toBe('plain')
  })

  it('the subscriber refuses a new row under reject and stores it as plaintext only under plaintext', async () => {
    const kms = vaultOnlyKms({})
    kms.healthy = false
    const { em, service } = buildService(kms)
    const subscriber = new TenantEncryptionSubscriber(service)
    const entity: Record<string, unknown> = { id: 'row-1', tenantId: tenantA, secret: 'plain' }
    await expect(subscriber.beforeCreate({ entity, meta: META, em, changeSet: { payload: { ...entity } } } as never))
      .rejects.toMatchObject({ status: 503 })
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    await subscriber.beforeCreate({ entity, meta: META, em, changeSet: { payload: { ...entity } } } as never)
    expect(entity.secret).toBe('plain')
  })

  it('two tenants on one instance: tenant A (DEK cached) keeps encrypting after a cold miss for tenant B', async () => {
    const kms = vaultOnlyKms({ [tenantA]: keyA })
    const { service } = buildService(kms)
    const sealed = await service.encryptEntityPayload(ENTITY_ID, { secret: 'first' }, tenantA)
    const aadA = { tenantId: tenantA, entityId: ENTITY_ID, field: 'secret' }
    expect(decryptWithAesGcm(String(sealed.secret), keyA, { aad: aadA })).toBe('first')

    await expect(service.encryptEntityPayload(ENTITY_ID, { secret: 'b-value' }, tenantB))
      .rejects.toMatchObject({ status: 503 })
    expect(kms.isHealthy()).toBe(false)

    const afterMiss = await service.encryptEntityPayload(ENTITY_ID, { secret: 'second' }, tenantA)
    expect(decryptWithAesGcm(String(afterMiss.secret), keyA, { aad: aadA })).toBe('second')
  })

  it('update: loaded with no key, flushed with a read key and no write key, an unrelated edit leaves the encrypted field sealed', async () => {
    const stored = encryptWithAesGcm('original', keyA).value
    const decryptEntityPayload = jest.fn(async (_entityId: string, payload: Record<string, unknown>) => {
      const opened = typeof payload.secret === 'string' ? decryptWithAesGcm(payload.secret, keyA) : null
      return opened === null ? payload : { ...payload, secret: opened }
    })
    const service = {
      isEnabled: () => true,
      decryptEntityPayload,
      async resolveWriteDecision() {
        return { fields: ['secret'], keyId: tenantA, writeDek: null }
      },
      async sealWithWriteDecision(_entityId: string, payload: Record<string, unknown>) {
        return payload
      },
    } as unknown as TenantDataEncryptionService
    const subscriber = new TenantEncryptionSubscriber(service)
    const entity: Record<string, unknown> = { id: 'row-1', tenantId: tenantA, secret: stored, label: 'old' }
    entity.label = 'edited'
    const changeSet = { payload: { label: 'edited' } }
    await subscriber.beforeUpdate({ entity, meta: META, em: mapEm(), changeSet } as never)
    expect(entity.secret).toBe(stored)
    expect(decryptEntityPayload).not.toHaveBeenCalled()
    expect(changeSet.payload).toEqual({ label: 'edited' })
  })
})
