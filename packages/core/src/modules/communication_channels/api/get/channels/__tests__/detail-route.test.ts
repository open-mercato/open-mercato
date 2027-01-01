/** @jest-environment node */

// The channel detail response carries `status` (the page only offers Test send
// for a connected channel) and `recipientFormat` (whether a test message may
// omit the recipient). The format comes from the registered adapter and falls
// back to the stored capabilities snapshot, then to 'email'.

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '44444444-4444-4444-8444-444444444444'
const channelId = '55555555-5555-4555-8555-555555555555'

const findOneWithDecryptionMock = jest.fn()
const getChannelAdapterMock = jest.fn()

const em = { fork: () => em }
const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'rbacService') {
      return { loadAcl: async () => ({ isSuperAdmin: false, features: ['communication_channels.view'], organizations: null }) }
    }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: userId, tenantId, orgId: null })),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({})),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScopeFilter', () => ({
  resolveOrganizationScopeFilter: jest.fn(() => ({ rbacOrganizationId: null, organizationIds: undefined })),
}))
jest.mock('../../../../lib/adapter-registry-singleton', () => ({
  getChannelAdapter: (...args: unknown[]) => getChannelAdapterMock(...args),
}))

import { GET } from '../[id]/route'

function channel(overrides: Record<string, unknown> = {}) {
  return {
    id: channelId,
    providerKey: 'discord',
    channelType: 'chat',
    displayName: 'Discord QA',
    externalIdentifier: null,
    credentialsRef: null,
    capabilities: null,
    isActive: true,
    status: 'connected',
    organizationId: null,
    userId: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-02T00:00:00Z'),
    ...overrides,
  }
}

async function detail() {
  const res = await GET(new Request(`http://localhost/api/communication_channels/channels/${channelId}`), {
    params: { id: channelId },
  })
  return { status: res.status, body: await res.json() }
}

describe('GET /api/communication_channels/channels/[id]', () => {
  beforeEach(() => {
    findOneWithDecryptionMock.mockReset()
    getChannelAdapterMock.mockReset()
  })

  it('returns the status and the adapter-declared recipient format', async () => {
    findOneWithDecryptionMock.mockResolvedValue(channel({ status: 'connected' }))
    getChannelAdapterMock.mockReturnValue({ capabilities: { recipientFormat: 'provider-native' } })
    const { status, body } = await detail()
    expect(status).toBe(200)
    expect(body.status).toBe('connected')
    expect(body.recipientFormat).toBe('provider-native')
  })

  it('falls back to the capabilities snapshot when no adapter is registered', async () => {
    findOneWithDecryptionMock.mockResolvedValue(channel({ capabilities: { recipientFormat: 'provider-native' } }))
    getChannelAdapterMock.mockReturnValue(undefined)
    expect((await detail()).body.recipientFormat).toBe('provider-native')
  })

  it('defaults to email when neither the adapter nor the snapshot declares a format', async () => {
    findOneWithDecryptionMock.mockResolvedValue(channel({ providerKey: 'gmail', status: 'error' }))
    getChannelAdapterMock.mockReturnValue({ capabilities: {} })
    const { body } = await detail()
    expect(body.recipientFormat).toBe('email')
    expect(body.status).toBe('error')
  })

  it.each([
    ['a shared channel', null, false],
    ['the caller\'s own channel', userId, true],
  ])('reports isPersonal for %s', async (_label, owner, expected) => {
    findOneWithDecryptionMock.mockResolvedValue(channel({ userId: owner }))
    getChannelAdapterMock.mockReturnValue(undefined)
    const { status, body } = await detail()
    expect(status).toBe(200)
    expect(body.isPersonal).toBe(expected)
    expect(body).not.toHaveProperty('userId')
  })
})
