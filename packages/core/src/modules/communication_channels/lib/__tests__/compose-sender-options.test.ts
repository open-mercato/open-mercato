/** @jest-environment node */

const findWithDecryptionMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

import { createComposeSenderOptionsProvider } from '../compose-sender-options'

const scope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
  featureOrganizationId: '22222222-2222-4222-8222-222222222222',
  userId: '33333333-3333-4333-8333-333333333333',
}

describe('createComposeSenderOptionsProvider', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('returns an empty array without querying channels when the user lacks connect_user_channel', async () => {
    const userHasAllFeatures = jest.fn(async () => false)
    const em = { fork: jest.fn(() => em) }
    const container = {
      resolve: (name: string) => {
        if (name === 'rbacService') return { userHasAllFeatures }
        if (name === 'em') return em
        return undefined
      },
    }

    const provider = createComposeSenderOptionsProvider(container)
    await expect(provider(scope)).resolves.toEqual([])

    expect(userHasAllFeatures).toHaveBeenCalledWith(
      scope.userId,
      ['communication_channels.connect_user_channel'],
      { tenantId: scope.tenantId, organizationId: scope.featureOrganizationId },
    )
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('returns connected email channels sorted with primary first and attachment capability', async () => {
    const userHasAllFeatures = jest.fn(async () => true)
    const em = { fork: jest.fn(() => em) }
    const adapterRegistry = {
      get: jest.fn((providerKey: string) => ({
        capabilities: { fileSharing: providerKey === 'gmail' },
      })),
    }
    const container = {
      resolve: (name: string) => {
        if (name === 'rbacService') return { userHasAllFeatures }
        if (name === 'em') return em
        if (name === 'channelAdapterRegistry') return adapterRegistry
        return undefined
      },
    }
    findWithDecryptionMock.mockResolvedValue([
      {
        id: 'chan-imap',
        providerKey: 'imap',
        channelType: 'email',
        status: 'connected',
        displayName: 'IMAP secondary',
        externalIdentifier: 'secondary@example.com',
        isPrimary: false,
      },
      {
        id: 'chan-gmail',
        providerKey: 'gmail',
        channelType: 'email',
        status: 'connected',
        displayName: 'Gmail primary',
        externalIdentifier: 'primary@example.com',
        isPrimary: true,
      },
      {
        id: 'chan-slack',
        providerKey: 'slack',
        channelType: 'chat',
        status: 'connected',
        displayName: 'Slack',
        externalIdentifier: null,
        isPrimary: false,
      },
      {
        id: 'chan-offline',
        providerKey: 'gmail',
        channelType: 'email',
        status: 'disconnected',
        displayName: 'Offline',
        externalIdentifier: 'offline@example.com',
        isPrimary: false,
      },
    ])

    const provider = createComposeSenderOptionsProvider(container)
    const result = await provider(scope)

    expect(result).toEqual([
      {
        id: 'chan-gmail',
        label: 'Gmail primary',
        description: 'primary@example.com',
        isDefault: true,
        supportsAttachments: true,
      },
      {
        id: 'chan-imap',
        label: 'IMAP secondary',
        description: 'secondary@example.com',
        isDefault: false,
        supportsAttachments: false,
      },
    ])
  })

  it('fails closed when rbacService or em is unavailable', async () => {
    const provider = createComposeSenderOptionsProvider({
      resolve: () => undefined,
    })

    await expect(provider(scope)).resolves.toEqual([])
  })
})
