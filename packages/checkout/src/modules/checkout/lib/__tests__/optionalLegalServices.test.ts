import { resolveTenantLegalEntityName } from '../optionalLegalServices'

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
})
