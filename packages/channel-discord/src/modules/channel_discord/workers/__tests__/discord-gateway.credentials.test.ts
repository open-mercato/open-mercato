import { startChannelConnection } from '../discord-gateway'

const connect = jest.fn(() => ({ close: jest.fn(), isActive: () => true }))

jest.mock('../../lib/discord-gateway-client', () => ({
  ...jest.requireActual('../../lib/discord-gateway-client'),
  getDiscordGatewayClient: () => ({ connect }),
}))
jest.mock('@open-mercato/core/modules/communication_channels/lib/queue', () => ({
  ...jest.requireActual('@open-mercato/core/modules/communication_channels/lib/queue'),
  getCommunicationChannelsQueue: () => ({ enqueue: jest.fn() }),
}))

describe('discord gateway — channels of one user', () => {
  it('connects each channel with the bot token of its own credentials row', async () => {
    const resolve = jest.fn(async () => null)
    const resolveById = jest.fn(async (rowId: string) => ({
      botToken: `token-${rowId}`,
      applicationId: 'app-1',
      publicKey: 'ab'.repeat(32),
    }))

    for (const rowId of ['row-a', 'row-b']) {
      await startChannelConnection(
        {
          id: `channel-${rowId}`,
          providerKey: 'discord',
          channelType: 'discord',
          tenantId: 't-1',
          organizationId: 'o-1',
          userId: 'u-1',
          credentialsRef: rowId,
          channelState: {},
        } as never,
        { resolve, resolveById },
        {} as never,
      )
    }

    expect(connect.mock.calls.map((call) => (call as unknown as [{ botToken: string }])[0].botToken)).toEqual([
      'token-row-a',
      'token-row-b',
    ])
    expect(resolve).not.toHaveBeenCalled()
  })
})
