import { asValue, createContainer, InjectionMode } from 'awilix'
import { flushPendingCrudAccessLogs, logCrudAccess } from '@open-mercato/shared/lib/crud/factory'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { registerLoggerExtension } from '@open-mercato/shared/lib/logger'

const TENANT = '22222222-2222-4222-8222-222222222222'
const KEY = Buffer.alloc(32, 9).toString('base64')
const originalEnv = { ...process.env }

const auth = {
  sub: '11111111-1111-4111-8111-111111111111',
  tenantId: TENANT,
  orgId: '33333333-3333-4333-8333-333333333333',
} as AuthContext

function setup(keyAvailable: boolean) {
  const state = { available: keyAvailable }
  const kms: KmsService = {
    isHealthy: () => state.available,
    getTenantDek: async (keyId: string) => (state.available ? { tenantId: keyId, key: KEY, fetchedAt: Date.now() } : null),
    createTenantDek: async (keyId: string) => (state.available ? { tenantId: keyId, key: KEY, fetchedAt: Date.now() } : null),
    getCachedTenantDek: () => null,
  }
  const encryption = new TenantDataEncryptionService({ execute: async () => [] } as never, { kms, isolatedKeyCache: true })
  const stored: unknown[] = []
  const accessLogService = {
    log: jest.fn(async () => {}),
    logMany: jest.fn(async (payloads: unknown[]) => {
      await encryption.requireWriteDek(TENANT)
      stored.push(...payloads)
    }),
  }
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({
    accessLogService: asValue(accessLogService),
    tenantEncryptionService: asValue(encryption),
  })
  const loseKey = () => {
    state.available = false
    encryption.invalidateDek(TENANT)
  }
  const run = () => logCrudAccess({
    container,
    auth,
    items: [{ id: '00000000-0000-4000-8000-000000000001', title: 'Row' }],
    resourceKind: 'example.todo',
  })
  return { accessLogService, run, loseKey, stored }
}

beforeEach(() => {
  process.env = { ...originalEnv, TENANT_DATA_ENCRYPTION: 'yes', OM_CRUD_ACCESS_LOG_BLOCKING: '1' }
  delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
  delete process.env.OM_KMS_DRIVER
})

afterEach(async () => {
  await flushPendingCrudAccessLogs()
})

afterAll(() => {
  process.env = { ...originalEnv }
})

describe('logCrudAccess write-key pre-check (D2)', () => {
  it('refuses the read with 503 before any access-log write when the tenant has no key', async () => {
    const { accessLogService, run } = setup(false)

    await expect(run()).rejects.toMatchObject({ status: 503, body: { code: 'ENCRYPTION_UNAVAILABLE' } })
    expect(accessLogService.logMany).not.toHaveBeenCalled()
    expect(accessLogService.log).not.toHaveBeenCalled()
  })

  it('records the access log when the key is available', async () => {
    const { accessLogService, run } = setup(true)

    await expect(run()).resolves.toMatchObject({ count: 1 })
    expect(accessLogService.logMany).toHaveBeenCalledTimes(1)
  })

  it('records the access log as is under the plaintext policy', async () => {
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    const { accessLogService, run } = setup(false)

    await expect(run()).resolves.toMatchObject({ count: 1 })
    expect(accessLogService.logMany).toHaveBeenCalledTimes(1)
  })

  it('does not consult the key with encryption off', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    const { accessLogService, run } = setup(false)

    await expect(run()).resolves.toMatchObject({ count: 1 })
    expect(accessLogService.logMany).toHaveBeenCalledTimes(1)
  })

  it('serves a read admitted with a key when the key is lost before the background log write, storing nothing and reporting the failure', async () => {
    delete process.env.OM_CRUD_ACCESS_LOG_BLOCKING
    const emit = jest.fn()
    const dispose = registerLoggerExtension({ emit })
    try {
      const { accessLogService, run, loseKey, stored } = setup(true)
      const write = accessLogService.logMany.getMockImplementation()!
      accessLogService.logMany.mockImplementationOnce(async (payloads: unknown[]) => {
        loseKey()
        return write(payloads)
      })

      await expect(run()).resolves.toMatchObject({ count: 1 })
      await flushPendingCrudAccessLogs()

      expect(accessLogService.logMany).toHaveBeenCalledTimes(1)
      expect(stored).toEqual([])
      expect(emit).toHaveBeenCalledWith(expect.objectContaining({
        level: 'error',
        message: 'Failed to record access logs (batch)',
      }))
    } finally {
      dispose()
    }
  })
})

describe('logCrudAccess with a replacement service that implements only getDek (D42)', () => {
  function setupReplacement(keyAvailable: boolean) {
    const replacement = {
      isEnabled: () => true,
      getDek: jest.fn(async (keyId: string) => (keyAvailable ? { tenantId: keyId, key: KEY, fetchedAt: Date.now() } : null)),
      createDek: jest.fn(async () => null),
    }
    const accessLogService = { log: jest.fn(async () => {}), logMany: jest.fn(async () => {}) }
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      accessLogService: asValue(accessLogService),
      tenantEncryptionService: asValue(replacement),
    })
    const run = () => logCrudAccess({
      container,
      auth,
      items: [{ id: '00000000-0000-4000-8000-000000000001', title: 'Row' }],
      resourceKind: 'example.todo',
    })
    return { accessLogService, run }
  }

  it('serves the read and records the access log with a key', async () => {
    const { accessLogService, run } = setupReplacement(true)
    await expect(run()).resolves.toMatchObject({ count: 1 })
    expect(accessLogService.logMany).toHaveBeenCalledTimes(1)
  })

  it('refuses the read with 503 without a key under reject', async () => {
    const { accessLogService, run } = setupReplacement(false)
    await expect(run()).rejects.toMatchObject({ status: 503, body: { code: 'ENCRYPTION_UNAVAILABLE' } })
    expect(accessLogService.logMany).not.toHaveBeenCalled()
  })

  it('serves the read without a key under plaintext', async () => {
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    const { accessLogService, run } = setupReplacement(false)
    await expect(run()).resolves.toMatchObject({ count: 1 })
    expect(accessLogService.logMany).toHaveBeenCalledTimes(1)
  })
})
