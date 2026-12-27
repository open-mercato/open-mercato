import { POST } from '../modules/onboarding/api/verify/route'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { validateDeclaredDatabaseBinding } from '@open-mercato/shared/lib/db/declarations'
import { getModules } from '@open-mercato/shared/lib/modules/registry'
import { setupInitialTenant } from '@open-mercato/core/modules/auth/lib/setup-app'
import type { ConsentLogService } from '@open-mercato/core/modules/auth/lib/consentLogService'
import { OnboardingService } from '@open-mercato/onboarding/modules/onboarding/lib/service'

jest.mock('next/server', () => ({ ...jest.requireActual<typeof import('next/server')>('next/server'), after: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/db/declarations', () => ({ validateDeclaredDatabaseBinding: jest.fn() }))
jest.mock('@open-mercato/shared/lib/modules/registry', () => ({ getModules: jest.fn() }))
jest.mock('@open-mercato/shared/lib/auth/passwordHasher', () => ({
  getPasswordHasher: () => ({ hash: jest.fn(async (password: string) => `hashed:${password}`) }),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  loadDictionary: jest.fn(async () => ({})),
}))
jest.mock('@open-mercato/core/modules/auth/lib/setup-app', () => ({ setupInitialTenant: jest.fn() }))
jest.mock('@open-mercato/onboarding/modules/onboarding/lib/service')
jest.mock('@open-mercato/onboarding/modules/onboarding/lib/consentClientIp', () => ({ resolveConsentClientIp: jest.fn() }))
jest.mock('@open-mercato/onboarding/modules/onboarding/lib/ready-email')
jest.mock('@open-mercato/onboarding/modules/onboarding/lib/deferred-provisioning')

test.each([false, true])('verification completes with the live setup container (ledger failure: %s)', async (ledgerFails) => {
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    APP_URL: 'https://example.com',
    SELF_SERVICE_ONBOARDING_ENABLED: 'true',
    JWT_SECRET: 'onboarding-unit-test-signing-secret',
  })

  const logError = jest.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const manager: { getUnitOfWork: () => { unsetIdentity: jest.Mock }; fork: () => unknown } = {
      getUnitOfWork: () => ({ unsetIdentity: jest.fn() }),
      fork: () => manager,
    }
    const ledgerError = new Error('Ledger temporarily unavailable')
    const record = jest.fn<ReturnType<ConsentLogService['record']>, Parameters<ConsentLogService['record']>>()
      .mockResolvedValue({ eventId: 'event-id', subjectRef: 'subject-ref', deduplicated: false })
    if (ledgerFails) record.mockRejectedValueOnce(ledgerError).mockRejectedValueOnce(ledgerError)
    const container = {
      resolve: (name: string) => name === 'consentLogService' ? { record } : manager,
      dispose: jest.fn(),
    }
    const modules = [{ id: 'configs' }, { id: 'record_locks' }]
    const email = 'owner@example.com'
    const workspace = { tenantId: 'tenant-id', organizationId: 'organization-id', userId: 'user-id' }
    const pending = {
      id: 'request-id',
      tokenHash: 'fixture-token-hash',
      email,
      firstName: 'Stranger',
      lastName: 'Preempt',
      organizationName: 'Stranger Workspace',
      status: 'pending',
      passwordHash: 'stranger-legacy-password-hash',
      expiresAt: new Date(Date.now() + 60_000),
      termsAccepted: true,
      termsDocumentId: 'terms-id',
      termsDocumentVersion: 2,
      termsDocumentContentHash: 'terms-content-hash',
      marketingConsent: true,
      marketingLabelHash: 'rendered-marketing-label-hash',
    }
    const claimed = { ...pending, ...workspace, status: 'processing' }
    const heldSince = new Date()
    const updateProvisioningIds = jest.fn(async () => {
      Object.assign(pending, workspace, { processingStartedAt: heldSince })
      return heldSince
    })
    const markCompleted = jest.fn().mockResolvedValue(true)

    jest.mocked(createRequestContainer).mockResolvedValue(container as never)
    jest.mocked(validateDeclaredDatabaseBinding).mockResolvedValue(true)
    jest.mocked(getModules).mockReturnValue(modules)
    jest.mocked(setupInitialTenant).mockResolvedValue({
      tenantId: 'tenant-id',
      organizationId: 'organization-id',
      users: [{ user: { id: 'user-id', email }, roles: ['admin'], created: true }],
      reusedExistingUser: false,
    } as never)
    jest.mocked(OnboardingService).mockImplementation(() => ({
      findByToken: jest.fn().mockResolvedValue(pending),
      findById: jest.fn().mockResolvedValue(claimed),
      startProcessing: jest.fn().mockResolvedValue(true),
      renewProcessing: jest.fn().mockResolvedValue(true),
      updateProvisioningIds,
      markCompleted,
    } as never))

    const request = new Request('https://example.com/api/onboarding/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: 'a'.repeat(64),
        firstName: 'Tenant',
        lastName: 'Owner',
        organizationName: 'Test Workspace',
        password: 'OwnerStrongPassword1!',
        confirmPassword: 'OwnerStrongPassword1!',
      }),
    })
    const response = await POST(request)

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      ok: true,
      tenantId: 'tenant-id',
      redirectUrl: '/onboarding/preparing?tenant=tenant-id',
    })
    expect(setupInitialTenant).toHaveBeenCalledWith(manager, expect.objectContaining({
      container,
      modules,
      orgName: 'Test Workspace',
      primaryUserRoles: ['admin'],
      includeSuperadminRole: false,
      primaryUser: expect.objectContaining({
        email,
        firstName: 'Tenant',
        lastName: 'Owner',
        displayName: 'Tenant Owner',
        hashedPassword: 'hashed:OwnerStrongPassword1!',
      }),
    }))
    expect(record).toHaveBeenCalledTimes(2)
    expect(record).toHaveBeenNthCalledWith(1, expect.objectContaining({
      ...workspace,
      action: 'granted',
      consentType: 'terms',
      idempotencyKey: 'onboarding:request-id:terms:granted',
      document: { id: 'terms-id', kind: 'terms', version: 2, contentHash: 'terms-content-hash' },
    }))
    expect(record).toHaveBeenNthCalledWith(2, expect.objectContaining({
      ...workspace,
      action: 'granted',
      consentType: 'marketing_email',
      idempotencyKey: 'onboarding:request-id:marketing_email:granted',
      label: { key: 'onboarding.form.marketingLabel', hash: 'rendered-marketing-label-hash' },
    }))
    if (ledgerFails) {
      expect(logError).toHaveBeenCalledWith(
        '[onboarding.verify] non-fatal provisioning step failed',
        { step: 'terms-consent', error: ledgerError },
      )
      expect(logError).toHaveBeenCalledWith(
        '[onboarding.verify] non-fatal provisioning step failed',
        { step: 'marketing-consent', error: ledgerError },
      )
    }
    expect(markCompleted).toHaveBeenCalledTimes(1)
    expect(markCompleted).toHaveBeenCalledWith(claimed, workspace, heldSince)
  } finally {
    logError.mockRestore()
    env.restore()
  }
})
