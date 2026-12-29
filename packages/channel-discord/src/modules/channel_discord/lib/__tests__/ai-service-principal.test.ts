import { COMMUNICATION_CHANNELS_SYSTEM_USER_ID } from '@open-mercato/core/modules/communication_channels/lib/system-user'
import {
  PROVIDER_SERVICE_PRINCIPAL_FEATURES,
  resolveDiscordAiPrincipal,
} from '../ai-service-principal'

describe('resolveDiscordAiPrincipal (#13873)', () => {
  const scope = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }

  function makeEm(row: { id: string; kind: string } | null) {
    const execute = jest.fn(async () => (row ? [row] : []))
    return { getConnection: jest.fn(() => ({ execute })), execute }
  }

  it('ignores a human user occupying the channel system email and never borrows its ACL', async () => {
    const em = makeEm({ id: 'human-hijacker', kind: 'human' })
    const loadAcl = jest.fn(async () => ({
      features: ['customers.*', 'messages.*'],
      isSuperAdmin: true,
      organizations: null,
    }))

    const principal = await resolveDiscordAiPrincipal({
      em: em as never,
      resolver: { resolve: (name: string) => (name === 'rbacService' ? { loadAcl } : null) as never },
      scope,
    })

    expect(principal.source).toBe('provider_service_principal')
    expect(principal.userId).toBe(COMMUNICATION_CHANNELS_SYSTEM_USER_ID)
    expect(principal.features).toEqual([...PROVIDER_SERVICE_PRINCIPAL_FEATURES])
    expect(principal.isSuperAdmin).toBe(false)
    expect(loadAcl).not.toHaveBeenCalled()
  })

  it('loads explicit ACL for a non-human service bot user and clamps isSuperAdmin to false', async () => {
    const em = makeEm({ id: 'service-bot-1', kind: 'service' })
    const loadAcl = jest.fn(async () => ({
      features: ['customers.people.view'],
      isSuperAdmin: true,
      organizations: [scope.organizationId],
    }))

    const principal = await resolveDiscordAiPrincipal({
      em: em as never,
      resolver: { resolve: (name: string) => (name === 'rbacService' ? { loadAcl } : null) as never },
      scope,
    })

    expect(principal.source).toBe('channel_bot_user')
    expect(principal.userId).toBe('service-bot-1')
    expect(principal.isSuperAdmin).toBe(false)
    expect(principal.features).toEqual(
      expect.arrayContaining([...PROVIDER_SERVICE_PRINCIPAL_FEATURES, 'customers.people.view']),
    )
    expect(loadAcl).toHaveBeenCalledWith('service-bot-1', {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
  })
})
