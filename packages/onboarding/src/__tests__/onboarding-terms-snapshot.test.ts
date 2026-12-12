import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  resolveOnboardingLegalEntity,
  resolveOnboardingTermsSnapshot,
  type ResolvableContainer,
} from '../modules/onboarding/lib/optionalLegalServices'

const instanceDocumentId = '33333333-3333-4333-8333-333333333333'
const envTenantId = '11111111-1111-4111-8111-111111111111'
const configTenantId = '22222222-2222-4222-8222-222222222222'
const boundTenantId = '44444444-4444-4444-8444-444444444444'

const emptySnapshot = {
  termsDocumentId: null,
  termsDocumentVersion: null,
  termsDocumentContentHash: null,
}

function containerWith(registrations: Record<string, unknown>): ResolvableContainer {
  return {
    hasRegistration: (key) => Object.hasOwn(registrations, key),
    resolve: <Service>(key: string) => registrations[key] as Service,
  }
}

describe('onboarding public legal scope', () => {
  it.each([
    { scenario: 'environment default', host: 'localhost:3000', hostClass: 'platform', tenantId: envTenantId },
    { scenario: 'configured default', host: 'openmercato.com', hostClass: 'platform', tenantId: configTenantId },
    { scenario: 'bound tenant', host: 'tenant.example.test', hostClass: 'tenant', tenantId: boundTenantId },
    { scenario: 'instance fallback', host: 'localhost:3000', hostClass: 'platform', tenantId: null },
  ])('uses the public resolver scope for evidence and identity with $scenario', async ({ host, hostClass, tenantId }) => {
    const headers = new Headers({ host })
    const resolveHost = jest.fn(async () => ({ class: hostClass, tenantId }))
    const resolveCurrent = jest.fn(async (_kind, scope: { tenantId: string | null }) => ({
      id: scope.tenantId ?? instanceDocumentId,
      version: 4,
      contentHash: 'sha256:123456',
    }))
    const resolveLegalEntity = jest.fn(async ({ scope }: { scope: { tenantId: string | null } }) => ({
      identity: { name: scope.tenantId ?? 'Instance operator' },
      source: scope.tenantId ? 'tenant' : 'instance',
    }))
    const container = containerWith({
      publicLegalHostResolver: resolveHost,
      legalDocumentService: { resolveCurrent },
      legalEntityService: { resolve: resolveLegalEntity },
    })

    await expect(resolveOnboardingTermsSnapshot(container, { headers, locale: 'pl' })).resolves.toEqual({
      termsDocumentId: tenantId ?? instanceDocumentId,
      termsDocumentVersion: 4,
      termsDocumentContentHash: 'sha256:123456',
    })
    await expect(resolveOnboardingLegalEntity(container, headers)).resolves.toEqual({
      name: tenantId ?? 'Instance operator',
    })
    expect(resolveHost.mock.calls).toEqual([[headers], [headers]])
    expect(resolveCurrent).toHaveBeenCalledWith('terms', { tenantId }, 'pl')
    expect(resolveLegalEntity).toHaveBeenCalledWith({ scope: { tenantId } })
  })

  it('uses neutral fallbacks for unknown and missing hosts, or when content is disabled', async () => {
    const resolveCurrent = jest.fn()
    const resolveLegalEntity = jest.fn()
    const services = {
      legalDocumentService: { resolveCurrent },
      legalEntityService: { resolve: resolveLegalEntity },
    }
    const unknownHost = containerWith({
      ...services,
      publicLegalHostResolver: jest.fn(async () => ({ class: 'unknown' })),
    })
    const headers = new Headers({ host: 'stranger.example.org' })
    const noContent = containerWith({ legalEntityService: services.legalEntityService })

    for (const [container, requestHeaders] of [[unknownHost, headers], [unknownHost, null], [noContent, headers]] as const) {
      await expect(resolveOnboardingTermsSnapshot(container, { headers: requestHeaders })).resolves.toEqual(emptySnapshot)
      await expect(resolveOnboardingLegalEntity(container, requestHeaders)).resolves.toBeNull()
    }
    expect(resolveCurrent).not.toHaveBeenCalled()
    expect(resolveLegalEntity).not.toHaveBeenCalled()
  })

  it('reports a registered dependency failure and preserves neutral fallbacks', async () => {
    const error = new Error('test outage')
    const reportError = jest.fn()
    const unregister = registerTelemetryErrorReporter(reportError)
    const container: ResolvableContainer = {
      hasRegistration: () => true,
      resolve: () => { throw error },
    }
    const headers = new Headers({ host: 'tenant.example.test' })
    try {
      await expect(resolveOnboardingTermsSnapshot(container, { headers })).resolves.toEqual(emptySnapshot)
      await expect(resolveOnboardingLegalEntity(container, headers)).resolves.toBeNull()
      expect(reportError).toHaveBeenCalledTimes(2)
      expect(reportError).toHaveBeenCalledWith(error, { code: 'onboarding.legal_services.resolve_failed' })
    } finally {
      unregister()
    }
  })
})
