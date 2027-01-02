/** @jest-environment node */
import { asValue, createContainer, InjectionMode } from 'awilix'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { GET } from '../route'

jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  isSelectionRejectedByFeatureScope: jest.fn(() => false),
  resolveAuthorizedOrganizationIdForRequest: jest.fn(async () => null),
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    tenantId: '11111111-1111-4111-8111-111111111111',
    selectedId: null,
    filterIds: null,
    allowedIds: null,
  })),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const DELIVERY_ID = '22222222-2222-4222-8222-222222222222'
const KEY = Buffer.alloc(32, 8).toString('base64')
const originalEnv = { ...process.env }

function setup(keyAvailable: boolean) {
  const kms: KmsService = {
    isHealthy: () => keyAvailable,
    getTenantDek: async (keyId: string) => (keyAvailable ? { tenantId: keyId, key: KEY, fetchedAt: Date.now() } : null),
    createTenantDek: async (keyId: string) => (keyAvailable ? { tenantId: keyId, key: KEY, fetchedAt: Date.now() } : null),
    getCachedTenantDek: () => null,
  }
  const accessLogService = { log: jest.fn(async () => {}), logMany: jest.fn(async () => {}) }
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({
    em: asValue({
      findOne: jest.fn(async () => ({ id: DELIVERY_ID, tenantId: TENANT, organizationId: null, status: 'sent', attempts: 1 })),
    }),
    accessLogService: asValue(accessLogService),
    tenantEncryptionService: asValue(
      new TenantDataEncryptionService({ execute: async () => [] } as never, { kms, isolatedKeyCache: true }),
    ),
  })
  jest.mocked(createRequestContainer).mockResolvedValue(container as never)
  jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'admin', tenantId: TENANT, orgId: null } as never)
  return { accessLogService }
}

function read() {
  return GET(new Request(`http://localhost/api/push_notifications/deliveries/${DELIVERY_ID}`), { params: { id: DELIVERY_ID } })
}

describe('push delivery detail read with no tenant key (D2)', () => {
  beforeEach(() => {
    process.env = {
      ...originalEnv,
      TENANT_DATA_ENCRYPTION: 'yes',
      OM_CRUD_ACCESS_LOG_BLOCKING: '1',
      VAULT_ADDR: 'http://127.0.0.1:8200',
      VAULT_TOKEN: 'test-token',
    }
    delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
    delete process.env.OM_KMS_DRIVER
  })

  afterAll(() => {
    process.env = { ...originalEnv }
  })

  it('answers 503 with the code and Retry-After, not 500, and writes no access log', async () => {
    const { accessLogService } = setup(false)

    const response = await read()

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toMatch(/^\d+$/)
    await expect(response.json()).resolves.toEqual({ error: 'api.errors.serviceUnavailable', code: 'ENCRYPTION_UNAVAILABLE' })
    expect(accessLogService.logMany).not.toHaveBeenCalled()
  })

  it('serves the read and records the access with a key', async () => {
    const { accessLogService } = setup(true)

    const response = await read()

    expect(response.status).toBe(200)
    expect(accessLogService.logMany).toHaveBeenCalledTimes(1)
  })

  it('serves the read under the plaintext policy', async () => {
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    setup(false)

    expect((await read()).status).toBe(200)
  })
})
