import { decryptWithAesGcm, encryptWithAesGcm } from '../aes'
import type { TenantDek } from '../kms'
import type { TenantDataEncryptionService } from '../tenantDataEncryptionService'
import { resetPlaintextWriteWarningsForTests } from '../tenantDataEncryptionService'
import { TenantEncryptionSubscriber } from '../subscriber'
import { registerEntityIds } from '../entityIds'
import { registerModules } from '../../modules/registry'
import type { Module } from '../../../modules/registry'

jest.mock('../../logger', () => {
  const logger: Record<string, unknown> = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  logger.child = () => logger
  return { createLogger: () => logger }
})

const ENTITY_ID = 'test:thing'
const PLAIN_ENTITY_ID = 'test:plain'
const SYSTEM_ENTITY_ID = 'test:system_thing'
const tenantId = 'tenant-a'
const key = Buffer.alloc(32, 51).toString('base64')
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

const manager = { getComparator: () => undefined, getMetadata: () => undefined }

function replacement(keys: Record<string, string>, options: { withFieldNames?: boolean } = {}) {
  const lookup = (keyId: string | null | undefined): TenantDek | null => {
    const value = keyId ? keys[keyId] : undefined
    return value && keyId ? { tenantId: keyId, key: value, fetchedAt: Date.now() } : null
  }
  const double = {
    isEnabled: () => true,
    getDek: jest.fn(async (keyId: string | null | undefined) => lookup(keyId)),
    createDek: jest.fn(async (): Promise<TenantDek | null> => null),
    encryptEntityPayload: jest.fn(async (entityId: string, payload: Record<string, unknown>, scopeTenantId: string | null | undefined) => {
      if (entityId === PLAIN_ENTITY_ID) return payload
      const keyId = entityId === SYSTEM_ENTITY_ID ? `system:${SYSTEM_ENTITY_ID}` : scopeTenantId
      const dek = lookup(keyId)
      if (!dek || typeof payload.secretNote !== 'string') return payload
      return { ...payload, secretNote: encryptWithAesGcm(payload.secretNote, dek.key).value }
    }),
    decryptEntityPayload: jest.fn(async (_entityId: string, payload: Record<string, unknown>) => payload),
    getEncryptedFieldNames: jest.fn(async (entityId: string) => (entityId === PLAIN_ENTITY_ID ? [] : ['secretNote'])),
  }
  if (options.withFieldNames === false) {
    const { getEncryptedFieldNames: _omitted, ...rest } = double
    return rest
  }
  return double
}

function subscriberFor(double: object) {
  return new TenantEncryptionSubscriber(double as unknown as TenantDataEncryptionService)
}

async function create(subscriber: TenantEncryptionSubscriber, entity: Record<string, unknown>, meta = META) {
  const changeSet = { payload: { ...entity } }
  await subscriber.beforeCreate({ entity, meta, em: manager, changeSet } as never)
  return changeSet
}

async function update(subscriber: TenantEncryptionSubscriber, entity: Record<string, unknown>, payload: Record<string, unknown>) {
  const changeSet = { payload: { ...payload } }
  await subscriber.beforeUpdate({ entity, meta: META, em: manager, changeSet } as never)
  return changeSet
}

beforeEach(() => {
  process.env = { ...originalEnv }
  process.env.TENANT_DATA_ENCRYPTION = 'yes'
  delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
  delete process.env.OM_KMS_DRIVER
  resetPlaintextWriteWarningsForTests()
  registerEntityIds({ test: { thing: ENTITY_ID, plain: PLAIN_ENTITY_ID, system_thing: SYSTEM_ENTITY_ID } })
  registerModules([
    { id: 'test', defaultEncryptionMaps: [{ entityId: SYSTEM_ENTITY_ID, keyScope: 'system', fields: [{ field: 'secretNote' }] }] } as Module,
  ])
})

afterEach(() => {
  registerModules([])
})

afterAll(() => {
  process.env = { ...originalEnv }
})

describe('TenantEncryptionSubscriber with a replacement service without resolveWriteDecision/sealWithWriteDecision (D42)', () => {
  it('checks the key, then seals through the replacement encryptEntityPayload', async () => {
    const double = replacement({ [tenantId]: key })
    const entity: Record<string, unknown> = { id: 'row-1', tenantId, secretNote: 'hello', label: 'x' }

    await create(subscriberFor(double), entity)

    expect(double.getEncryptedFieldNames).toHaveBeenCalledWith(ENTITY_ID, tenantId, null, expect.objectContaining({ ignoreRuntimeHealth: true }))
    expect(double.getDek).toHaveBeenCalledWith(tenantId)
    expect(double.encryptEntityPayload).toHaveBeenCalledTimes(1)
    expect(decryptWithAesGcm(String(entity.secretNote), key)).toBe('hello')
  })

  it('refuses a write to a row with encrypted fields without a key under reject, before the replacement runs', async () => {
    const double = replacement({})
    const subscriber = subscriberFor(double)

    await expect(create(subscriber, { id: 'row-1', tenantId, secretNote: 'hello' })).rejects.toMatchObject({ status: 503 })
    await expect(update(subscriber, { id: 'row-1', tenantId, secretNote: 'sealed', label: 'y' }, { label: 'y' }))
      .rejects.toMatchObject({ status: 503 })
    expect(double.encryptEntityPayload).not.toHaveBeenCalled()
    expect(double.decryptEntityPayload).not.toHaveBeenCalled()
  })

  it('leaves the row as is without a key under plaintext', async () => {
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    const double = replacement({})
    const entity: Record<string, unknown> = { id: 'row-1', tenantId, secretNote: 'hello' }

    await create(subscriberFor(double), entity)

    expect(entity.secretNote).toBe('hello')
    expect(double.encryptEntityPayload).not.toHaveBeenCalled()
  })

  it('never refuses an entity with no encrypted fields', async () => {
    const double = replacement({})
    const entity: Record<string, unknown> = { id: 'plain-1', tenantId, name: 'Acme' }

    await expect(create(subscriberFor(double), entity, PLAIN_META)).resolves.toBeDefined()

    expect(double.getDek).not.toHaveBeenCalled()
    expect(entity.name).toBe('Acme')
  })

  it('checks a system-scoped row on its system key', async () => {
    const double = replacement({ [`system:${SYSTEM_ENTITY_ID}`]: key })
    const entity: Record<string, unknown> = { id: 'sys-1', tenantId, secretNote: 'hello' }

    await create(subscriberFor(double), entity, SYSTEM_META)

    expect(double.getDek).toHaveBeenCalledWith(`system:${SYSTEM_ENTITY_ID}`)
    expect(decryptWithAesGcm(String(entity.secretNote), key)).toBe('hello')
  })

  it('calls a replacement without getEncryptedFieldNames as today, with no pre-check', async () => {
    const double = replacement({}, { withFieldNames: false })
    const entity: Record<string, unknown> = { id: 'row-1', tenantId, secretNote: 'hello' }

    await expect(create(subscriberFor(double), entity)).resolves.toBeDefined()

    expect(double.getDek).not.toHaveBeenCalled()
    expect(double.encryptEntityPayload).toHaveBeenCalledTimes(1)
  })
})
