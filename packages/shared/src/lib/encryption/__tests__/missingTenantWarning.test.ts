/** @jest-environment node */
import type { KmsService, TenantDek } from '../kms'
import { TenantDataEncryptionService } from '../tenantDataEncryptionService'
import { TenantEncryptionSubscriber } from '../subscriber'
import { registerEntityIds } from '../entityIds'
import { resetMissingTenantContextWarningsForTests } from '../missingTenantWarning'
import { createEncryptionMapsExecutor } from './fixtures/encryptionMapsTable'

const warn = jest.fn()

jest.mock('../../logger', () => {
  const logger: Record<string, unknown> = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: (...args: unknown[]) => warn(...args),
    error: jest.fn(),
  }
  logger.child = () => logger
  return { createLogger: () => logger }
})

const ENTITY_ID = 'test:tenantless_record'
const SYSTEM_ENTITY_ID = 'test:system_record'
const writeKey = Buffer.alloc(32, 41).toString('base64')
const systemKey = Buffer.alloc(32, 42).toString('base64')
const originalEnv = { ...process.env }

const META = {
  className: 'TenantlessRecord',
  tableName: 'tenantless_records',
  properties: {
    id: { name: 'id', fieldName: 'id' },
    ipAddress: { name: 'ipAddress', fieldName: 'ip_address' },
    userAgent: { name: 'userAgent', fieldName: 'user_agent' },
    tenantId: { name: 'tenantId', fieldName: 'tenant_id' },
  },
} as never

const SYSTEM_META = {
  className: 'SystemRecord',
  tableName: 'system_records',
  properties: {
    id: { name: 'id', fieldName: 'id' },
    secretNote: { name: 'secretNote', fieldName: 'secret_note' },
  },
} as never

function kmsWith(keys: Record<string, string>): KmsService {
  return {
    isHealthy: () => true,
    async getTenantDek(keyId: string): Promise<TenantDek | null> {
      const key = keys[keyId]
      return key ? { tenantId: keyId, key, fetchedAt: Date.now() } : null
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

function createEm() {
  return {
    execute: createEncryptionMapsExecutor(() => [{
      entity_id: ENTITY_ID,
      tenant_id: null,
      organization_id: null,
      fields_json: [{ field: 'ip_address' }, { field: 'user_agent' }],
    }]),
    getComparator: () => undefined,
    getMetadata: () => undefined,
  }
}

function buildContext(keys: Record<string, string> = {}) {
  const em = createEm()
  const service = new TenantDataEncryptionService(em as never, {
    kms: kmsWith(keys),
    isolatedKeyCache: true,
    defaultEncryptionMaps: [
      { entityId: SYSTEM_ENTITY_ID, keyScope: 'system', fields: [{ field: 'secret_note' }] },
    ],
  })
  return { em, service, subscriber: new TenantEncryptionSubscriber(service) }
}

const missingTenantWarnings = () =>
  warn.mock.calls.filter(([message]) =>
    message === 'Declared encrypted fields were stored without encryption because tenant context is missing',
  )

beforeEach(() => {
  process.env = { ...originalEnv }
  process.env.TENANT_DATA_ENCRYPTION = 'yes'
  delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
  delete process.env.OM_KMS_DRIVER
  warn.mockClear()
  resetMissingTenantContextWarningsForTests()
  registerEntityIds({
    test: {
      tenantless_record: ENTITY_ID,
      system_record: SYSTEM_ENTITY_ID,
    },
  })
})

afterAll(() => {
  process.env = { ...originalEnv }
})

describe('missing tenant context encryption warning', () => {
  it('logs one structured warning without field values when beforeCreate cannot encrypt due to missing tenant context', async () => {
    const { subscriber, em } = buildContext({ 'tenant-1': writeKey })
    const secretUa = 'SecretBrowser/99.0 (UniqueToken-14972)'
    const secretIp = '198.51.100.77'
    const entity: Record<string, unknown> = {
      id: 'row-1',
      ipAddress: secretIp,
      userAgent: secretUa,
    }

    await subscriber.beforeCreate({
      entity,
      meta: META,
      em,
      changeSet: { payload: { ip_address: secretIp, user_agent: secretUa } },
    } as never)

    // Repeat write for the same entity is throttled to one warning per entityId.
    await subscriber.beforeCreate({
      entity: { id: 'row-2', userAgent: secretUa },
      meta: META,
      em,
      changeSet: { payload: { user_agent: secretUa } },
    } as never)

    const warnings = missingTenantWarnings()
    expect(warnings).toHaveLength(1)
    expect(warnings[0][1]).toEqual(expect.objectContaining({
      entityId: ENTITY_ID,
      fields: ['ip_address', 'user_agent'],
      reason: 'missing_tenant_context',
    }))
    const serialized = JSON.stringify(warnings)
    expect(serialized).not.toContain(secretUa)
    expect(serialized).not.toContain(secretIp)
  })

  it('logs a structured warning on beforeUpdate when an encrypted field changes without tenant context', async () => {
    const { subscriber, em } = buildContext({ 'tenant-1': writeKey })
    const entity: Record<string, unknown> = { id: 'row-1', userAgent: 'UpdatedAgent/1.0' }

    await subscriber.beforeUpdate({
      entity,
      meta: META,
      em,
      changeSet: { payload: { userAgent: 'UpdatedAgent/1.0' } },
    } as never)

    const warnings = missingTenantWarnings()
    expect(warnings).toHaveLength(1)
    expect(warnings[0][1]).toEqual(expect.objectContaining({
      entityId: ENTITY_ID,
      fields: ['user_agent'],
      reason: 'missing_tenant_context',
    }))
    expect(JSON.stringify(warnings)).not.toContain('UpdatedAgent/1.0')
  })

  it('logs a structured warning via subscriber even with a custom/mocked service that returns a null keyId decision', async () => {
    const customService = {
      isEnabled: () => true,
      resolveWriteDecision: jest.fn(async () => ({
        fields: ['ip_address', 'user_agent'],
        keyId: null,
        writeDek: null,
      })),
      sealWithWriteDecision: jest.fn(),
    } as unknown as TenantDataEncryptionService
    const subscriber = new TenantEncryptionSubscriber(customService)

    await subscriber.beforeCreate({
      entity: { id: 'row-1', userAgent: 'CustomServiceAgent/2.0' },
      meta: META,
      em: {},
      changeSet: { payload: { user_agent: 'CustomServiceAgent/2.0' } },
    } as never)

    const warnings = missingTenantWarnings()
    expect(warnings).toHaveLength(1)
    expect(warnings[0][1]).toEqual(expect.objectContaining({
      entityId: ENTITY_ID,
      fields: ['user_agent'],
      reason: 'missing_tenant_context',
    }))
  })

  it('logs a structured warning from direct encryptEntityPayload writes without tenantId, but not for dry-run previews', async () => {
    const { service } = buildContext({ 'tenant-1': writeKey })

    await service.encryptEntityPayload(
      ENTITY_ID,
      { ip_address: '198.51.100.1' },
      null,
      null,
      { createMissingDek: false },
    )
    expect(missingTenantWarnings()).toHaveLength(0)

    await service.encryptEntityPayload(
      ENTITY_ID,
      { ip_address: '198.51.100.1' },
      null,
      null,
    )
    expect(missingTenantWarnings()).toHaveLength(1)
    expect(missingTenantWarnings()[0][1]).toEqual(expect.objectContaining({
      entityId: ENTITY_ID,
      fields: ['ip_address'],
      reason: 'missing_tenant_context',
    }))
  })

  it('does not warn when encrypted fields are null/empty, when tenantId is provided, or for system-scoped maps', async () => {
    const { subscriber, em } = buildContext({
      'tenant-1': writeKey,
      [`system:${SYSTEM_ENTITY_ID}`]: systemKey,
    })

    // Null/empty encrypted fields without tenant context -> nothing sensitive stored.
    await subscriber.beforeCreate({
      entity: { id: 'row-empty', ipAddress: null, userAgent: '' },
      meta: META,
      em,
      changeSet: { payload: { ip_address: null, user_agent: '' } },
    } as never)

    // Tenant context present -> encrypted normally.
    await subscriber.beforeCreate({
      entity: { id: 'row-scoped', tenantId: 'tenant-1', userAgent: 'Mozilla/5.0' },
      meta: META,
      em,
      changeSet: { payload: { tenant_id: 'tenant-1', user_agent: 'Mozilla/5.0' } },
    } as never)

    // System-scoped entity without tenant context -> uses system key.
    await subscriber.beforeCreate({
      entity: { id: 'row-system', secretNote: 'onboarding-secret' },
      meta: SYSTEM_META,
      em,
      changeSet: { payload: { secret_note: 'onboarding-secret' } },
    } as never)

    expect(missingTenantWarnings()).toHaveLength(0)
  })
})
