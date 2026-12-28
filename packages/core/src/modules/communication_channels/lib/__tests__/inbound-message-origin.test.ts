import {
  buildInboundIdempotencyKey,
  EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
  isIngestedInboundMessage,
} from '../inbound-message-origin'
import { COMMUNICATION_CHANNELS_SYSTEM_USER_ID } from '../system-user'

describe('isIngestedInboundMessage (#13873)', () => {
  function makeEm(row: { id: string; kind: string } | null) {
    const execute = jest.fn(async () => (row ? [row] : []))
    return { getConnection: jest.fn(() => ({ execute })), execute }
  }

  it('recognizes historical sentinel-UUID inbound messages even after a per-tenant service user exists', async () => {
    const em = makeEm({ id: 'service-user-1', kind: 'service' })
    const result = await isIngestedInboundMessage(em as never, {
      message: {
        senderUserId: COMMUNICATION_CHANNELS_SYSTEM_USER_ID,
        sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
        idempotencyKey: null,
      },
      existingLink: null,
      tenantId: 'tenant-1',
    })
    expect(result).toBe(true)
    expect(em.execute).not.toHaveBeenCalled()
  })

  it('recognizes messages attributed to the non-human service user', async () => {
    const em = makeEm({ id: 'service-user-1', kind: 'service' })
    const result = await isIngestedInboundMessage(em as never, {
      message: {
        senderUserId: 'service-user-1',
        sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
        idempotencyKey: null,
      },
      existingLink: null,
      tenantId: 'tenant-1',
    })
    expect(result).toBe(true)
  })

  it('does not treat a human operator reply as ingested even when a human row occupies the system address', async () => {
    const em = makeEm({ id: 'human-hijacker', kind: 'human' })
    const result = await isIngestedInboundMessage(em as never, {
      message: {
        senderUserId: 'human-hijacker',
        sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
        idempotencyKey: null,
      },
      existingLink: null,
      tenantId: 'tenant-1',
    })
    expect(result).toBe(false)
  })

  it('recognizes cc:-keyed messages and inbound links without hitting the DB', async () => {
    const em = makeEm(null)
    expect(await isIngestedInboundMessage(em as never, {
      message: {
        senderUserId: 'any-user',
        sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
        idempotencyKey: buildInboundIdempotencyKey('ch-1', 'ext-1'),
      },
      existingLink: null,
      tenantId: 'tenant-1',
    })).toBe(true)
    expect(await isIngestedInboundMessage(em as never, {
      message: {
        senderUserId: 'any-user',
        sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
        idempotencyKey: null,
      },
      existingLink: { direction: 'inbound' },
      tenantId: 'tenant-1',
    })).toBe(true)
    expect(em.execute).not.toHaveBeenCalled()
  })
})
