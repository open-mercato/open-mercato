/** @jest-environment node */
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import defaultEncryptionMaps from '../modules/onboarding/encryption'
import { GET as legacyVerifyGet } from '../modules/onboarding/api/get/onboarding/verify'
import { GET as inspectVerifyGet, POST as completeVerifyPost } from '../modules/onboarding/api/verify/route'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { validateDeclaredDatabaseBinding } from '@open-mercato/shared/lib/db/declarations'
import { getModules } from '@open-mercato/shared/lib/modules/registry'
import { setupInitialTenant } from '@open-mercato/core/modules/auth/lib/setup-app'
import { OnboardingService } from '@open-mercato/onboarding/modules/onboarding/lib/service'
import { ONBOARDING_STATUS_COOKIE } from '../modules/onboarding/lib/status-authorization'

const mockHash = jest.fn(async (password: string) => `hashed:${password}`)
const mockAfter = jest.fn()

jest.mock('next/server', () => ({
  ...jest.requireActual<typeof import('next/server')>('next/server'),
  after: (...args: unknown[]) => mockAfter(...args),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/db/declarations', () => ({ validateDeclaredDatabaseBinding: jest.fn() }))
jest.mock('@open-mercato/shared/lib/modules/registry', () => ({ getModules: jest.fn() }))
jest.mock('@open-mercato/shared/lib/auth/passwordHasher', () => ({
  getPasswordHasher: () => ({ hash: (password: string) => mockHash(password) }),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  loadDictionary: jest.fn(async () => ({})),
}))
jest.mock('@open-mercato/core/modules/auth/lib/setup-app', () => ({ setupInitialTenant: jest.fn() }))
jest.mock('@open-mercato/onboarding/modules/onboarding/lib/service')
jest.mock('@open-mercato/onboarding/modules/onboarding/lib/consentClientIp', () => ({ resolveConsentClientIp: jest.fn() }))
jest.mock('@open-mercato/onboarding/modules/onboarding/lib/ready-email')
jest.mock('@open-mercato/onboarding/modules/onboarding/lib/deferred-provisioning')

const TOKEN = 'a'.repeat(64)
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const REQUEST_ID = '44444444-4444-4444-8444-444444444444'

describe('onboarding verification password ownership (#13918)', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    process.env = {
      ...originalEnv,
      APP_URL: 'https://app.example.com',
      SELF_SERVICE_ONBOARDING_ENABLED: 'true',
      JWT_SECRET: 'onboarding-unit-test-signing-secret',
    }
    delete process.env.TENANT_DATA_ENCRYPTION
    delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
  })

  afterAll(() => {
    process.env = originalEnv
  })

  it('redirects pending GET /api/onboarding/onboarding/verify to /onboarding/verify without provisioning or using legacy passwordHash', async () => {
    const startProcessing = jest.fn()
    const manager = { getUnitOfWork: () => ({ unsetIdentity: jest.fn() }), fork: () => manager }
    jest.mocked(createRequestContainer).mockResolvedValue({
      resolve: () => manager,
      dispose: jest.fn(),
    } as never)
    jest.mocked(OnboardingService).mockImplementation(() => ({
      findByToken: jest.fn().mockResolvedValue({
        id: REQUEST_ID,
        tokenHash: 'token-hash',
        email: 'victim@example.com',
        firstName: 'Stranger',
        lastName: 'First',
        organizationName: 'Stranger Org',
        status: 'pending',
        passwordHash: 'stranger-preupgrade-password-hash',
        expiresAt: new Date(Date.now() + 60_000),
      }),
      startProcessing,
    } as never))

    const response = await legacyVerifyGet(
      new Request(`https://app.example.com/api/onboarding/onboarding/verify?token=${TOKEN}`),
    )

    expect(response.status).toBe(307)
    expect(response.headers.get('location')).toBe(`https://app.example.com/onboarding/verify?token=${TOKEN}`)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    expect(startProcessing).not.toHaveBeenCalled()
    expect(setupInitialTenant).not.toHaveBeenCalled()
  })

  it('exposes pending profile fields via GET /api/onboarding/verify without leaking passwordHash', async () => {
    const manager = { getUnitOfWork: () => ({ unsetIdentity: jest.fn() }), fork: () => manager }
    jest.mocked(createRequestContainer).mockResolvedValue({
      resolve: () => manager,
      dispose: jest.fn(),
    } as never)
    jest.mocked(OnboardingService).mockImplementation(() => ({
      findByToken: jest.fn().mockResolvedValue({
        id: REQUEST_ID,
        tokenHash: 'token-hash',
        email: 'victim@example.com',
        firstName: 'Stranger',
        lastName: 'First',
        organizationName: 'Stranger Org',
        status: 'pending',
        passwordHash: 'stranger-preupgrade-password-hash',
        expiresAt: new Date(Date.now() + 60_000),
      }),
    } as never))

    const response = await inspectVerifyGet(
      new Request(`https://app.example.com/api/onboarding/verify?token=${TOKEN}`),
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = await response.json()
    expect(body).toEqual({
      ok: true,
      status: 'pending',
      email: 'victim@example.com',
      firstName: 'Stranger',
      lastName: 'First',
      organizationName: 'Stranger Org',
    })
    expect('passwordHash' in body).toBe(false)
  })

  it('provisions with the verified owner password and confirmed details, encrypting them at rest and setting status cookies', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const keyBytes = Buffer.alloc(32, 9).toString('base64')
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: async (keyId: string) => ({ tenantId: keyId, key: keyBytes, fetchedAt: Date.now() }),
      createTenantDek: async (keyId: string) => ({ tenantId: keyId, key: keyBytes, fetchedAt: Date.now() }),
      getCachedTenantDek: () => null,
    }
    const encryptionService = new TenantDataEncryptionService({ execute: async () => [] } as never, {
      kms,
      isolatedKeyCache: true,
      defaultEncryptionMaps,
    })

    const manager = { getUnitOfWork: () => ({ unsetIdentity: jest.fn() }), fork: () => manager }
    const container = {
      hasRegistration: (name: string) => name === 'em' || name === 'tenantEncryptionService' || name === 'consentLogService',
      resolve: (name: string) => {
        if (name === 'em') return manager
        if (name === 'tenantEncryptionService') return encryptionService
        if (name === 'consentLogService') return { record: jest.fn().mockResolvedValue({ eventId: 'e1' }) }
        throw new Error(`unexpected resolve(${name})`)
      },
      dispose: jest.fn(),
    }

    const pending = {
      id: REQUEST_ID,
      tokenHash: 'token-hash',
      email: 'victim@example.com',
      firstName: 'Stranger',
      lastName: 'First',
      organizationName: 'Stranger Org',
      status: 'pending',
      passwordHash: 'stranger-legacy-password-hash',
      expiresAt: new Date(Date.now() + 60_000),
      termsAccepted: true,
      marketingConsent: false,
    }
    const heldSince = new Date()
    const startProcessing = jest.fn(async () => {
      pending.status = 'processing'
      return true
    })
    const markCompleted = jest.fn().mockResolvedValue(true)

    jest.mocked(createRequestContainer).mockResolvedValue(container as never)
    jest.mocked(validateDeclaredDatabaseBinding).mockResolvedValue(true)
    jest.mocked(getModules).mockReturnValue([] as never)
    jest.mocked(setupInitialTenant).mockResolvedValue({
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      users: [{ user: { id: USER_ID, email: pending.email }, roles: ['admin'], created: true }],
      reusedExistingUser: false,
    } as never)
    jest.mocked(OnboardingService).mockImplementation(() => ({
      findByToken: jest.fn().mockResolvedValue(pending),
      findById: jest.fn().mockResolvedValue({
        ...pending,
        tenantId: TENANT_ID,
        organizationId: ORGANIZATION_ID,
        userId: USER_ID,
        status: 'processing',
      }),
      startProcessing,
      renewProcessing: jest.fn().mockResolvedValue(true),
      updateProvisioningIds: jest.fn(async () => {
        Object.assign(pending, {
          tenantId: TENANT_ID,
          organizationId: ORGANIZATION_ID,
          userId: USER_ID,
          processingStartedAt: heldSince,
        })
        return heldSince
      }),
      markCompleted,
    } as never))

    const response = await completeVerifyPost(new Request('https://app.example.com/api/onboarding/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: TOKEN,
        firstName: 'Owner',
        lastName: 'Real',
        organizationName: 'Owner Workspace',
        password: 'OwnerChosenPassword1!',
        confirmPassword: 'OwnerChosenPassword1!',
      }),
    }))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      ok: true,
      tenantId: TENANT_ID,
      redirectUrl: `/onboarding/preparing?tenant=${TENANT_ID}`,
    })
    expect(response.cookies.get('om_login_tenant')?.value).toBe(TENANT_ID)
    expect(response.cookies.get(ONBOARDING_STATUS_COOKIE)?.httpOnly).toBe(true)
    expect(mockHash).toHaveBeenCalledWith('OwnerChosenPassword1!')

    const [, , confirmedDetails, persistedDetails] = startProcessing.mock.calls[0] as unknown[]
    expect(confirmedDetails).toEqual({
      firstName: 'Owner',
      lastName: 'Real',
      organizationName: 'Owner Workspace',
    })
    expect((persistedDetails as Record<string, string>).firstName).toMatch(/^[^:]+:[^:]+:[^:]+:[^:]+:v2$/)
    expect((persistedDetails as Record<string, string>).lastName).toMatch(/^[^:]+:[^:]+:[^:]+:[^:]+:v2$/)
    expect((persistedDetails as Record<string, string>).organizationName).toMatch(/^[^:]+:[^:]+:[^:]+:[^:]+:v2$/)

    expect(setupInitialTenant).toHaveBeenCalledWith(manager, expect.objectContaining({
      orgName: 'Owner Workspace',
      primaryUser: expect.objectContaining({
        email: 'victim@example.com',
        firstName: 'Owner',
        lastName: 'Real',
        displayName: 'Owner Real',
        hashedPassword: 'hashed:OwnerChosenPassword1!',
      }),
    }))
  })

  it('rejects mismatched or weak passwords on POST /api/onboarding/verify with 400 and fieldErrors', async () => {
    const response = await completeVerifyPost(new Request('https://app.example.com/api/onboarding/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: TOKEN,
        firstName: '',
        lastName: 'Owner',
        organizationName: 'Owner Workspace',
        password: 'short',
        confirmPassword: 'different',
      }),
    }))

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      ok: false,
      fieldErrors: {
        firstName: expect.any(String),
        password: expect.any(String),
        confirmPassword: expect.any(String),
      },
    })
    expect(createRequestContainer).not.toHaveBeenCalled()
  })

  it('returns 409 already_exists and resets processing when setupInitialTenant reports USER_EXISTS', async () => {
    const manager = { getUnitOfWork: () => ({ unsetIdentity: jest.fn() }), fork: () => manager }
    const resetProcessing = jest.fn().mockResolvedValue(true)
    const pending = {
      id: REQUEST_ID,
      tokenHash: 'token-hash',
      email: 'existing@example.com',
      firstName: 'Owner',
      lastName: 'Real',
      organizationName: 'Owner Workspace',
      status: 'pending',
      passwordHash: null,
      expiresAt: new Date(Date.now() + 60_000),
      processingStartedAt: null as Date | null,
    }
    jest.mocked(createRequestContainer).mockResolvedValue({
      resolve: () => manager,
      dispose: jest.fn(),
    } as never)
    jest.mocked(getModules).mockReturnValue([] as never)
    jest.mocked(setupInitialTenant).mockRejectedValue(new Error('USER_EXISTS'))
    jest.mocked(OnboardingService).mockImplementation(() => ({
      findByToken: jest.fn().mockResolvedValue(pending),
      startProcessing: jest.fn(async (_req: unknown, startedAt: Date) => {
        pending.status = 'processing'
        pending.processingStartedAt = startedAt
        return true
      }),
      resetProcessing,
    } as never))

    const response = await completeVerifyPost(new Request('https://app.example.com/api/onboarding/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: TOKEN,
        firstName: 'Owner',
        lastName: 'Real',
        organizationName: 'Owner Workspace',
        password: 'OwnerChosenPassword1!',
        confirmPassword: 'OwnerChosenPassword1!',
      }),
    }))

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ ok: false, code: 'already_exists' })
    expect(resetProcessing).toHaveBeenCalledTimes(1)
  })

  it('fails closed without claiming or provisioning when system encryption key is unavailable', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const kms: KmsService = {
      isHealthy: () => false,
      getTenantDek: async () => null,
      createTenantDek: async () => null,
      getCachedTenantDek: () => null,
    }
    const encryptionService = new TenantDataEncryptionService({ execute: async () => [] } as never, {
      kms,
      isolatedKeyCache: true,
      defaultEncryptionMaps,
    })
    const manager = { getUnitOfWork: () => ({ unsetIdentity: jest.fn() }), fork: () => manager }
    const startProcessing = jest.fn()

    jest.mocked(createRequestContainer).mockResolvedValue({
      hasRegistration: () => true,
      resolve: (name: string) => (name === 'tenantEncryptionService' ? encryptionService : manager),
      dispose: jest.fn(),
    } as never)
    jest.mocked(OnboardingService).mockImplementation(() => ({
      findByToken: jest.fn().mockResolvedValue({
        id: REQUEST_ID,
        tokenHash: 'token-hash',
        email: 'victim@example.com',
        firstName: 'Stranger',
        lastName: 'First',
        organizationName: 'Stranger Org',
        status: 'pending',
        passwordHash: null,
        expiresAt: new Date(Date.now() + 60_000),
      }),
      startProcessing,
    } as never))

    const response = await completeVerifyPost(new Request('https://app.example.com/api/onboarding/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: TOKEN,
        firstName: 'Owner',
        lastName: 'Real',
        organizationName: 'Owner Workspace',
        password: 'OwnerChosenPassword1!',
        confirmPassword: 'OwnerChosenPassword1!',
      }),
    }))

    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({ ok: false, code: 'error' })
    expect(startProcessing).not.toHaveBeenCalled()
    expect(setupInitialTenant).not.toHaveBeenCalled()
  })
})
