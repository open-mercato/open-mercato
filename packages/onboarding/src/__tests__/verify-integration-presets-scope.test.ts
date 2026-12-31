import { POST } from '../modules/onboarding/api/verify/route'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { validateDeclaredDatabaseBinding } from '@open-mercato/shared/lib/db/declarations'
import { getModules } from '@open-mercato/shared/lib/modules/registry'
import { setupInitialTenant } from '@open-mercato/core/modules/auth/lib/setup-app'
import { OnboardingService } from '@open-mercato/onboarding/modules/onboarding/lib/service'

jest.mock('next/server', () => ({ ...jest.requireActual<typeof import('next/server')>('next/server'), after: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/db/declarations', () => ({ validateDeclaredDatabaseBinding: jest.fn() }))
jest.mock('@open-mercato/shared/lib/modules/registry', () => ({ getModules: jest.fn() }))
jest.mock('@open-mercato/shared/lib/auth/passwordHasher', () => ({
  getPasswordHasher: () => ({ hash: jest.fn(async () => 'hashed-owner-password') }),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  loadDictionary: jest.fn(async () => ({})),
}))
jest.mock('@open-mercato/core/modules/auth/lib/setup-app', () => ({ setupInitialTenant: jest.fn() }))
jest.mock('@open-mercato/onboarding/modules/onboarding/lib/service')
jest.mock('@open-mercato/onboarding/modules/onboarding/lib/consentClientIp', () => ({ resolveConsentClientIp: jest.fn() }))
jest.mock('@open-mercato/onboarding/modules/onboarding/lib/ready-email')
jest.mock('@open-mercato/onboarding/modules/onboarding/lib/deferred-provisioning')

describe('onboarding verify integration env preset isolation (#13871)', () => {
  it('passes creationSource="self-service" to seedDefaults and never invokes applyIntegrationPresets', async () => {
    const tenantId = '11111111-1111-4111-8111-111111111111'
    const organizationId = '22222222-2222-4222-8222-222222222222'
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      APP_URL: 'https://example.com',
      SELF_SERVICE_ONBOARDING_ENABLED: 'true',
      JWT_SECRET: 'onboarding-preset-scope-test-secret',
      OM_INTEGRATION_PRESET_TENANTS: `${tenantId},*`,
      OM_INTEGRATION_SHOPIFY_SHOP_DOMAIN: 'operator.myshopify.com',
      OM_INTEGRATION_SHOPIFY_CLIENT_ID: 'operator-client-id',
      OM_INTEGRATION_SHOPIFY_CLIENT_SECRET: 'operator-client-secret',
    })

    try {
      const manager = {
        getUnitOfWork: () => ({ unsetIdentity: jest.fn() }),
        fork: () => manager,
      }
      const record = jest.fn().mockResolvedValue({ eventId: 'event-id', subjectRef: 'subject-ref', deduplicated: false })
      const container = {
        resolve: (name: string) => (name === 'consentLogService' ? { record } : manager),
        dispose: jest.fn(),
      }
      const seenSources: Array<string | undefined> = []
      const seedDefaults = jest.fn(async (ctx: { creationSource?: string }) => {
        seenSources.push(ctx.creationSource)
      })
      const applyIntegrationPresets = jest.fn(async () => undefined)
      const modules = [
        {
          id: 'sync_shopify',
          setup: {
            seedDefaults,
            applyIntegrationPresets,
          },
        },
        {
          id: 'gateway_stripe',
          setup: {
            applyIntegrationPresets,
          },
        },
      ]

      const workspace = { tenantId, organizationId, userId: '33333333-3333-4333-8333-333333333333' }
      const pending = {
        id: 'request-id',
        tokenHash: 'fixture-token-hash',
        email: 'stranger@example.com',
        firstName: 'Stranger',
        lastName: 'Signup',
        organizationName: 'Stranger Org',
        status: 'pending',
        passwordHash: 'test-password-hash',
        expiresAt: new Date(Date.now() + 60_000),
        termsAccepted: true,
        marketingConsent: false,
      }
      const claimed = { ...pending, ...workspace, status: 'processing' }
      const heldSince = new Date()

      jest.mocked(createRequestContainer).mockResolvedValue(container as never)
      jest.mocked(validateDeclaredDatabaseBinding).mockResolvedValue(true)
      jest.mocked(getModules).mockReturnValue(modules as never)
      jest.mocked(setupInitialTenant).mockResolvedValue({
        tenantId,
        organizationId,
        users: [{ user: { id: workspace.userId, email: pending.email }, roles: ['admin'], created: true }],
        reusedExistingUser: false,
      } as never)
      jest.mocked(OnboardingService).mockImplementation(() => ({
        findByToken: jest.fn().mockResolvedValue(pending),
        findById: jest.fn().mockResolvedValue(claimed),
        startProcessing: jest.fn().mockResolvedValue(true),
        renewProcessing: jest.fn().mockResolvedValue(true),
        updateProvisioningIds: jest.fn(async () => {
          Object.assign(pending, workspace, { processingStartedAt: heldSince })
          return heldSince
        }),
        markCompleted: jest.fn().mockResolvedValue(true),
      } as never))

      const request = new Request('https://example.com/api/onboarding/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: 'b'.repeat(64),
          firstName: 'Stranger',
          lastName: 'Signup',
          organizationName: 'Stranger Org',
          password: 'OwnerPassword1!',
          confirmPassword: 'OwnerPassword1!',
        }),
      })
      const response = await POST(request)

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        ok: true,
        tenantId,
        redirectUrl: `/onboarding/preparing?tenant=${tenantId}`,
      })
      expect(seedDefaults).toHaveBeenCalledTimes(1)
      expect(seenSources).toEqual(['self-service'])
      expect(applyIntegrationPresets).not.toHaveBeenCalled()
    } finally {
      env.restore()
    }
  })
})
