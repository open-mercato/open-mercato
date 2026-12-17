import {
  LEGAL_ENTITY_UNCONFIGURED_PLACEHOLDER,
  bakeIdentityTokens,
  bakeLocalesIdentityTokens,
  resolveLegalEntityForScope,
} from '../tokens'

describe('legal document identity tokens', () => {
  it('bakes all four controller tokens from a configured identity', () => {
    const text =
      'Operated by {{controllerName}} ({{controllerAddress}}). Contact {{controllerEmail}}. Reg: {{controllerRegistration}}.'
    const baked = bakeIdentityTokens(text, {
      name: 'Acme Corp',
      email: 'privacy@acme.example',
      address: '1 Main St, Metropolis',
      registration: 'Reg #12345',
    })
    expect(baked).toBe(
      'Operated by Acme Corp (1 Main St, Metropolis). Contact privacy@acme.example. Reg: Reg #12345.',
    )
  })

  it('replaces missing or unconfigured fields with the bracketed placeholder', () => {
    const baked = bakeLocalesIdentityTokens(
      {
        en: {
          title: 'Privacy — {{controllerName}}',
          markdown: 'Email: {{controllerEmail}} | Address: {{controllerAddress}} | Reg: {{controllerRegistration}}',
        },
      },
      null,
    )
    expect(baked.en.title).toBe(`Privacy — ${LEGAL_ENTITY_UNCONFIGURED_PLACEHOLDER}`)
    expect(baked.en.markdown).toBe(
      `Email: ${LEGAL_ENTITY_UNCONFIGURED_PLACEHOLDER} | Address: ${LEGAL_ENTITY_UNCONFIGURED_PLACEHOLDER} | Reg: ${LEGAL_ENTITY_UNCONFIGURED_PLACEHOLDER}`,
    )
  })

  it('soft-resolves legalEntityService and degrades to none when absent or throwing', async () => {
    await expect(resolveLegalEntityForScope(null, { tenantId: 't-1' })).resolves.toEqual({
      identity: null,
      source: 'none',
      updatedAt: null,
    })

    const throwingContainer = {
      resolve: () => {
        throw new Error('not registered')
      },
    }
    await expect(resolveLegalEntityForScope(throwingContainer, { tenantId: 't-1' })).resolves.toEqual({
      identity: null,
      source: 'none',
      updatedAt: null,
    })

    const workingContainer = {
      resolve: () => ({
        resolve: jest.fn(async () => ({
          identity: { name: 'Acme Ltd', email: 'legal@acme.test' },
          source: 'tenant',
          updatedAt: '2026-12-12T00:00:00.000Z',
        })),
      }),
    }
    await expect(resolveLegalEntityForScope(workingContainer, { tenantId: 't-1' })).resolves.toMatchObject({
      identity: { name: 'Acme Ltd', email: 'legal@acme.test' },
      source: 'tenant',
    })
  })
})
