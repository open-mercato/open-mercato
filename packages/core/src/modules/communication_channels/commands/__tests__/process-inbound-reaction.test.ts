jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('../../events', () => ({
  emitCommunicationChannelsEvent: jest.fn(async () => undefined),
}))

import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { emitCommunicationChannelsEvent } from '../../events'
import { CommunicationChannel, ExternalMessage, MessageChannelLink } from '../../data/entities'
import processInboundReactionCommand, {
  COMMUNICATION_CHANNELS_PROCESS_INBOUND_REACTION_COMMAND_ID,
} from '../process-inbound-reaction'

describe('processInboundReactionCommand metadata', () => {
  it('exports the canonical command id', () => {
    expect(COMMUNICATION_CHANNELS_PROCESS_INBOUND_REACTION_COMMAND_ID).toBe(
      'communication_channels.reaction.process_inbound',
    )
    expect(processInboundReactionCommand.id).toBe(
      COMMUNICATION_CHANNELS_PROCESS_INBOUND_REACTION_COMMAND_ID,
    )
  })

  it('exports an execute function', () => {
    expect(typeof processInboundReactionCommand.execute).toBe('function')
  })
})

describe('processInboundReactionCommand schema', () => {
  function emptyCtx() {
    return {
      container: { resolve: () => null } as any,
      auth: null,
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }
  }

  it('rejects missing channelId', async () => {
    await expect(
      processInboundReactionCommand.execute(
        {
          providerKey: 'slack',
          channelType: 'chat',
          scope: { tenantId: '11111111-1111-1111-1111-111111111111', organizationId: null },
          event: {
            externalMessageId: 'ext-1',
            emoji: '👍',
            userIdentifier: 'U1',
            action: 'added',
          },
        } as never,
        emptyCtx(),
      ),
    ).rejects.toThrow()
  })

  it('rejects missing emoji', async () => {
    await expect(
      processInboundReactionCommand.execute(
        {
          channelId: '11111111-1111-1111-1111-111111111111',
          providerKey: 'slack',
          channelType: 'chat',
          scope: { tenantId: '22222222-2222-2222-2222-222222222222', organizationId: null },
          event: {
            externalMessageId: 'ext-1',
            userIdentifier: 'U1',
            action: 'added',
          },
        } as never,
        emptyCtx(),
      ),
    ).rejects.toThrow()
  })

  it('rejects invalid action', async () => {
    await expect(
      processInboundReactionCommand.execute(
        {
          channelId: '11111111-1111-1111-1111-111111111111',
          providerKey: 'slack',
          channelType: 'chat',
          scope: { tenantId: '22222222-2222-2222-2222-222222222222', organizationId: null },
          event: {
            externalMessageId: 'ext-1',
            emoji: '👍',
            userIdentifier: 'U1',
            action: 'toggled',
          },
        } as never,
        emptyCtx(),
      ),
    ).rejects.toThrow()
  })
})

describe('processInboundReactionCommand on a provider copy shared with an outbound delivery', () => {
  const TENANT = '11111111-1111-4111-8111-111111111111'
  const ORG = '22222222-2222-4222-8222-222222222222'
  const CHANNEL = '33333333-3333-4333-8333-333333333333'
  const mockFindOne = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
  const mockEmit = emitCommunicationChannelsEvent as jest.MockedFunction<typeof emitCommunicationChannelsEvent>

  type LinkRow = { id: string; messageId: string; direction: string; createdAt: Date }
  type OrderBy = Partial<Record<keyof LinkRow, 'asc' | 'desc'>>

  function firstByOrder(rows: LinkRow[], orderBy: OrderBy | undefined): LinkRow | null {
    const sorted = [...rows]
    if (orderBy) {
      const keys = Object.keys(orderBy) as Array<keyof LinkRow>
      sorted.sort((left, right) => {
        for (const key of keys) {
          const leftValue = left[key]
          const rightValue = right[key]
          if (leftValue === rightValue) continue
          const ascending = leftValue < rightValue ? -1 : 1
          return orderBy[key] === 'desc' ? -ascending : ascending
        }
        return 0
      })
    }
    return sorted[0] ?? null
  }

  beforeEach(() => {
    mockFindOne.mockReset()
    mockEmit.mockClear()
  })

  it('attributes the reaction to the sent message, not to the provider copy stored first', async () => {
    const sharedRowLinks: LinkRow[] = [
      { id: 'link-inbound-copy', messageId: 'msg-inbound-copy', direction: 'inbound', createdAt: new Date('2026-12-01T10:00:00Z') },
      { id: 'link-outbound', messageId: 'msg-sent', direction: 'outbound', createdAt: new Date('2026-12-01T10:00:01Z') },
    ]
    mockFindOne.mockImplementation((async (_em: unknown, entity: unknown, _where: unknown, options?: { orderBy?: OrderBy }) => {
      if (entity === ExternalMessage) return { id: 'shared-ext' }
      if (entity === MessageChannelLink) return firstByOrder(sharedRowLinks, options?.orderBy)
      if (entity === CommunicationChannel) return { id: CHANNEL, capabilities: { multiReactionPerUser: true } }
      return null
    }) as never)
    const em = {
      fork: () => em,
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: 'reaction-1', ...data })),
      persist: jest.fn(),
      flush: jest.fn(async () => undefined),
      remove: jest.fn(),
    }

    const result = await processInboundReactionCommand.execute(
      {
        channelId: CHANNEL,
        providerKey: 'microsoft365',
        channelType: 'email',
        scope: { tenantId: TENANT, organizationId: ORG },
        event: { externalMessageId: 'ext-1', emoji: '👍', userIdentifier: 'U1', action: 'added' },
      },
      {
        container: { resolve: () => em } as never,
        auth: null,
        organizationScope: null,
        selectedOrganizationId: null,
        organizationIds: null,
      },
    )

    expect(result).toEqual(expect.objectContaining({ status: 'added', messageId: 'msg-sent' }))
    expect(mockEmit).toHaveBeenCalledWith(
      'communication_channels.reaction.added',
      expect.objectContaining({ messageId: 'msg-sent', channelLinkId: 'link-outbound' }),
      { persistent: true, tenantId: TENANT, organizationId: ORG },
    )
  })
})
