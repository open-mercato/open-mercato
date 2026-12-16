import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  mergeCheckoutLegalDocumentDefaults,
  resolveTenantLegalEntityName,
} from '../optionalLegalServices'

describe('resolveTenantLegalEntityName', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'

  it('returns { name } for configured tenant without reading instance scope', async () => {
    const resolve = jest.fn(async () => ({
      identity: { name: 'Merchant GmbH' },
      source: 'tenant' as const,
    }))
    const container = {
      hasRegistration: (key: string) => key === 'legalEntityService',
      resolve: () => ({ resolve }),
    }

    const result = await resolveTenantLegalEntityName(container, tenantId)
    expect(result).toEqual({ name: 'Merchant GmbH' })
    expect(resolve).toHaveBeenCalledWith({ scope: { tenantId } })
  })

  it('returns null when peer service is absent, throws, or tenant is unconfigured', async () => {
    const missing = await resolveTenantLegalEntityName(
      { hasRegistration: () => false, resolve: () => { throw new Error('missing') } },
      tenantId,
    )
    expect(missing).toBeNull()

    const unconfigured = await resolveTenantLegalEntityName(
      {
        hasRegistration: () => true,
        resolve: () => ({ resolve: async () => ({ identity: null, source: 'none' as const }) }),
      },
      tenantId,
    )
    expect(unconfigured).toBeNull()

    const throwing = await resolveTenantLegalEntityName(
      {
        hasRegistration: () => true,
        resolve: () => ({ resolve: async () => { throw new Error('boom') } }),
      },
      tenantId,
    )
    expect(throwing).toBeNull()

    const nullTenant = await resolveTenantLegalEntityName(
      {
        hasRegistration: () => true,
        resolve: () => ({ resolve: async () => ({ identity: { name: 'Instance' }, source: 'instance' as const }) }),
      },
      null,
    )
    expect(nullTenant).toBeNull()
  })

  it.each([
    ['checkout.legal_services.resolve_failed', (error: Error) => () => { throw error }],
    ['checkout.legal_services.entity_read_failed', (error: Error) => () => ({
      resolve: async () => { throw error },
    })],
  ])('reports %s and preserves the empty identity fallback', async (code, createResolver) => {
    const error = new Error('test outage')
    const reportError = jest.fn(() => { throw new Error('telemetry unavailable') })
    const unregister = registerTelemetryErrorReporter(reportError)
    try {
      const container = { resolve: createResolver(error) }
      await expect(resolveTenantLegalEntityName(container, tenantId)).resolves.toBeNull()
      expect(reportError).toHaveBeenCalledWith(error, { code })
    } finally {
      unregister()
    }
  })
})

describe('mergeCheckoutLegalDocumentDefaults', () => {
  it('prefills empty terms and privacyPolicy slots without overwriting populated values', () => {
    const empty = {
      terms: { title: '', markdown: '', required: false },
      privacyPolicy: { title: '', markdown: '', required: false },
    }
    const merged = mergeCheckoutLegalDocumentDefaults(empty, [
      { kind: 'terms', title: 'Published Terms', markdown: '# Terms' },
      { kind: 'privacy', title: 'Published Privacy', markdown: '# Privacy' },
    ])
    expect(merged.changed).toBe(true)
    expect(merged.next).toEqual({
      terms: { title: 'Published Terms', markdown: '# Terms', required: false },
      privacyPolicy: { title: 'Published Privacy', markdown: '# Privacy', required: false },
    })

    // Existing custom/template values must never be overwritten
    const preserved = mergeCheckoutLegalDocumentDefaults(
      {
        terms: { title: 'Custom Terms', markdown: 'Custom body', required: true },
        privacyPolicy: { title: '', markdown: '', required: false },
      },
      [
        { kind: 'terms', title: 'Published Terms', markdown: '# Terms' },
        { kind: 'privacy', title: 'Published Privacy', markdown: '# Privacy' },
      ],
    )
    expect(preserved.changed).toBe(true)
    expect(preserved.next.terms).toEqual({ title: 'Custom Terms', markdown: 'Custom body', required: true })
    expect(preserved.next.privacyPolicy).toEqual({
      title: 'Published Privacy',
      markdown: '# Privacy',
      required: false,
    })
  })
})
