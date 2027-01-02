import { decryptWithAesGcm, encryptWithAesGcm } from '../aes'
import type { KmsService, TenantDek } from '../kms'
import { TenantDataEncryptionService } from '../tenantDataEncryptionService'
import { TenantEncryptionSubscriber } from '../subscriber'
import { registerEntityIds } from '../entityIds'
import { createEncryptionMapsExecutor } from './fixtures/encryptionMapsTable'

jest.mock('../../logger', () => {
  const logger: Record<string, unknown> = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  logger.child = () => logger
  return { createLogger: () => logger }
})

const ENTITY_ID = 'test:thing'
const PLAIN_ENTITY_ID = 'test:plain'
const SYSTEM_ENTITY_ID = 'test:system_thing'
const tenantId = 'tenant-a'
const systemKeyId = `system:${SYSTEM_ENTITY_ID}`
const writeKey = Buffer.alloc(32, 31).toString('base64')
const otherReadKey = Buffer.alloc(32, 32).toString('base64')
const systemKey = Buffer.alloc(32, 33).toString('base64')
const originalEnv = { ...process.env }

const META = {
  className: 'Thing',
  tableName: 'things',
  properties: {
    id: { name: 'id', fieldName: 'id' },
    secretNote: { name: 'secretNote', fieldName: 'secret_note' },
    label: { name: 'label', fieldName: 'label' },
    tenantId: { name: 'tenantId', fieldName: 'tenant_id' },
  },
} as never

const PLAIN_META = {
  className: 'Plain',
  tableName: 'plains',
  properties: { id: { name: 'id', fieldName: 'id' }, name: { name: 'name', fieldName: 'name' } },
} as never

const SYSTEM_META = {
  className: 'SystemThing',
  tableName: 'system_things',
  properties: {
    id: { name: 'id', fieldName: 'id' },
    secretNote: { name: 'secretNote', fieldName: 'secret_note' },
    tenantId: { name: 'tenantId', fieldName: 'tenant_id' },
  },
} as never

function kmsWith(keys: Record<string, string>): KmsService {
  return {
    isHealthy: () => false,
    async getTenantDek(): Promise<TenantDek | null> {
      return null
    },
    async createTenantDek(): Promise<TenantDek | null> {
      return null
    },
    getCachedTenantDek(keyId: string): TenantDek | null {
      const key = keys[keyId]
      return key ? { tenantId: keyId, key, fetchedAt: Date.now() } : null
    },
  }
}

function em() {
  return {
    execute: createEncryptionMapsExecutor(() => [{
      entity_id: ENTITY_ID, tenant_id: null, organization_id: null, fields_json: [{ field: 'secretNote' }],
    }]),
    getComparator: () => undefined,
    getMetadata: () => undefined,
  }
}

function setup(keys: Record<string, string>) {
  const manager = em()
  const service = new TenantDataEncryptionService(manager as never, {
    kms: kmsWith(keys),
    isolatedKeyCache: true,
    defaultEncryptionMaps: [{ entityId: SYSTEM_ENTITY_ID, keyScope: 'system', fields: [{ field: 'secretNote' }] }],
  })
  return { manager, service, subscriber: new TenantEncryptionSubscriber(service) }
}

beforeEach(() => {
  process.env = { ...originalEnv }
  process.env.TENANT_DATA_ENCRYPTION = 'yes'
  delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
  delete process.env.OM_KMS_DRIVER
  registerEntityIds({ test: { thing: ENTITY_ID, plain: PLAIN_ENTITY_ID, system_thing: SYSTEM_ENTITY_ID } })
})

afterAll(() => {
  process.env = { ...originalEnv }
})

describe('TenantDataEncryptionService.resolveWriteDecision', () => {
  it('never blocks an entity with no encrypted fields (tenant or organization creation)', async () => {
    const { service } = setup({})
    await expect(service.resolveWriteDecision(PLAIN_ENTITY_ID, { name: 'Acme' }, { tenantId })).resolves.toEqual({
      fields: [],
      keyId: null,
      writeDek: null,
    })
  })

  it('returns the cached write key without demanding one for an unrelated change', async () => {
    const { service } = setup({ [tenantId]: writeKey })
    const decision = await service.resolveWriteDecision(ENTITY_ID, { label: 'x' }, { tenantId }, { changeSet: { payload: { label: 'x' } } })
    expect(decision.keyId).toBe(tenantId)
    expect(decision.writeDek?.key).toBe(writeKey)
  })

  it('returns no key and does not throw for an unrelated change without a write key', async () => {
    const { service } = setup({})
    const decision = await service.resolveWriteDecision(ENTITY_ID, { secretNote: 'stored', label: 'x' }, { tenantId }, { changeSet: { payload: { label: 'x' } } })
    expect(decision).toEqual({ fields: ['secretNote'], keyId: tenantId, writeDek: null })
  })

  it('allows setting an encrypted field to null without a write key', async () => {
    const { service } = setup({})
    const decision = await service.resolveWriteDecision(ENTITY_ID, {}, { tenantId }, { changeSet: { payload: { secretNote: null } } })
    expect(decision.writeDek).toBeNull()
  })

  it.each([['an empty object', {}], ['an empty array', []], ['an empty string', ''], ['a serialized empty JSON object', '{}'], ['a serialized empty JSON array', '[]']])(
    'allows erasing an encrypted field to %s without a write key',
    async (_label, value) => {
      const { service } = setup({})
      const decision = await service.resolveWriteDecision(ENTITY_ID, {}, { tenantId }, { changeSet: { payload: { secretNote: value } } })
      expect(decision.writeDek).toBeNull()
    },
  )

  it('still seals an erased field with the write key when one is in hand', async () => {
    const { service } = setup({ [tenantId]: writeKey })
    const decision = await service.resolveWriteDecision(ENTITY_ID, {}, { tenantId }, { changeSet: { payload: { secretNote: {} } } })
    expect(decision.writeDek?.key).toBe(writeKey)
  })

  it('demands a write key for a non-empty object or a falsy scalar', async () => {
    const { service } = setup({})
    await expect(service.resolveWriteDecision(ENTITY_ID, {}, { tenantId }, { changeSet: { payload: { secretNote: { token: 'x' } } } }))
      .rejects.toMatchObject({ status: 503 })
    await expect(service.resolveWriteDecision(ENTITY_ID, {}, { tenantId }, { changeSet: { payload: { secretNote: 0 } } }))
      .rejects.toMatchObject({ status: 503 })
  })
})

describe('TenantEncryptionSubscriber write rule without a write key', () => {
  async function update(subscriber: TenantEncryptionSubscriber, entity: Record<string, unknown>, payload: Record<string, unknown>, manager = em()) {
    const changeSet = { payload: { ...payload } }
    await subscriber.beforeUpdate({ entity, meta: META, em: manager, changeSet } as never)
    return changeSet
  }

  const sealedWithWrite = () => encryptWithAesGcm('original', writeKey).value
  const sealedWithOther = () => encryptWithAesGcm('original', otherReadKey).value
  const loadStates: Array<[string, () => string]> = [
    ['loaded with no key (ciphertext in memory)', sealedWithWrite],
    ['loaded with the write key (decrypted in memory)', () => 'original'],
    ['loaded with another read key only (decrypted in memory)', () => 'original'],
    ['loaded with another read key only (ciphertext under that key)', sealedWithOther],
  ]
  const flushStates: Array<[string, Record<string, string>]> = [
    ['flushed with no key', {}],
    ['flushed with another read key only', { 'other-tenant': otherReadKey }],
  ]

  for (const [loadLabel, loaded] of loadStates) {
    for (const [flushLabel, keys] of flushStates) {
      it(`leaves the encrypted field out of an unrelated UPDATE: ${loadLabel}, ${flushLabel}`, async () => {
        const { subscriber } = setup(keys)
        const value = loaded()
        const entity: Record<string, unknown> = { id: 'r1', tenantId, secretNote: value, label: 'edited' }
        const changeSet = await update(subscriber, entity, { label: 'edited' })
        expect(entity.secretNote).toBe(value)
        expect(changeSet.payload).toEqual({ label: 'edited' })
      })
    }
  }

  it('control: with a write key at the flush the encrypted field is re-sealed', async () => {
    const { subscriber } = setup({ [tenantId]: writeKey })
    const entity: Record<string, unknown> = { id: 'r1', tenantId, secretNote: 'original', label: 'edited' }
    const changeSet = await update(subscriber, entity, { label: 'edited' })
    const aad = { tenantId, entityId: ENTITY_ID, field: 'secretNote', recordId: 'r1' }
    expect(decryptWithAesGcm(String(entity.secretNote), writeKey, { aad })).toBe('original')
    expect(decryptWithAesGcm(String(changeSet.payload.secret_note), writeKey, { aad })).toBe('original')
  })

  it('rejects new plaintext in the change set', async () => {
    const { subscriber } = setup({})
    const entity: Record<string, unknown> = { id: 'r1', tenantId, secretNote: 'new value' }
    await expect(update(subscriber, entity, { secretNote: 'new value' })).rejects.toMatchObject({ status: 503 })
  })

  it('rejects a forged envelope in the change set', async () => {
    const { subscriber } = setup({})
    const forged = encryptWithAesGcm('forged', Buffer.alloc(32, 99).toString('base64')).value
    const entity: Record<string, unknown> = { id: 'r1', tenantId, secretNote: forged }
    await expect(update(subscriber, entity, { secretNote: forged })).rejects.toMatchObject({ status: 503 })
  })

  it('detects an encrypted field set under its column name (snake case)', async () => {
    const { subscriber } = setup({})
    const entity: Record<string, unknown> = { id: 'r1', tenantId, secretNote: 'new' }
    await expect(update(subscriber, entity, { secret_note: 'new' })).rejects.toMatchObject({ status: 503 })
  })

  it('rejects a create with a non-null encrypted field, and passes a create without one', async () => {
    const { subscriber, manager } = setup({})
    const withSecret: Record<string, unknown> = { id: 'r1', tenantId, secretNote: 'v' }
    await expect(subscriber.beforeCreate({ entity: withSecret, meta: META, em: manager, changeSet: { payload: { ...withSecret } } } as never))
      .rejects.toMatchObject({ status: 503 })
    const withoutSecret: Record<string, unknown> = { id: 'r2', tenantId, secretNote: null, label: 'x' }
    await subscriber.beforeCreate({ entity: withoutSecret, meta: META, em: manager, changeSet: { payload: { ...withoutSecret } } } as never)
    expect(withoutSecret.secretNote).toBeNull()
  })

  it('stores the changed field as is under plaintext and leaves other encrypted fields sealed', async () => {
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    const { subscriber } = setup({})
    const entity: Record<string, unknown> = { id: 'r1', tenantId, secretNote: 'new value' }
    const changeSet = await update(subscriber, entity, { secretNote: 'new value' })
    expect(entity.secretNote).toBe('new value')
    expect(changeSet.payload).toEqual({ secretNote: 'new value' })
  })

  describe('a row of a system-scoped map', () => {
    async function createSystemRow(subscriber: TenantEncryptionSubscriber) {
      const entity: Record<string, unknown> = { id: 's1', tenantId, secretNote: 'v' }
      await subscriber.beforeCreate({ entity, meta: SYSTEM_META, em: em(), changeSet: { payload: { ...entity } } } as never)
      return entity
    }

    it('is decided on its system key: tenant key available, system key not → rejected', async () => {
      const { subscriber } = setup({ [tenantId]: writeKey })
      await expect(createSystemRow(subscriber)).rejects.toMatchObject({ status: 503 })
    })

    it('is decided on its system key: system key available, tenant key not → sealed with the system key', async () => {
      const { subscriber } = setup({ [systemKeyId]: systemKey })
      const entity = await createSystemRow(subscriber)
      expect(decryptWithAesGcm(String(entity.secretNote), systemKey, {
        aad: { tenantId: systemKeyId, entityId: SYSTEM_ENTITY_ID, field: 'secretNote', recordId: 's1' },
      })).toBe('v')
    })
  })
})
