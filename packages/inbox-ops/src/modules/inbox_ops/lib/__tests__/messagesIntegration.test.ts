/** @jest-environment node */

const SYSTEM_SENDER_USER_ID = '00000000-0000-0000-0000-000000000000'

const mockGetRecipientUserIdsForFeature = jest.fn()

jest.mock('@open-mercato/core/modules/notifications/lib/notificationRecipients', () => ({
  getRecipientUserIdsForFeature: (...args: unknown[]) => mockGetRecipientUserIdsForFeature(...args),
}))

import {
  createMessageRecordForEmail,
  resolveMessageSenderUserId,
} from '../messagesIntegration'

function createMockKysely(result: { id: string } | null) {
  const chain: Record<string, jest.Mock> = {}
  chain.select = jest.fn().mockReturnValue(chain)
  chain.where = jest.fn().mockReturnValue(chain)
  chain.executeTakeFirst = jest.fn().mockResolvedValue(result)
  return {
    selectFrom: jest.fn().mockReturnValue(chain),
    _chain: chain,
  }
}

function createMockEm(result: { id: string } | null = null) {
  const db = createMockKysely(result)
  return { getKysely: jest.fn().mockReturnValue(db), _db: db } as any
}

const scope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
  userId: SYSTEM_SENDER_USER_ID,
}

beforeEach(() => {
  mockGetRecipientUserIdsForFeature.mockReset()
})

describe('resolveMessageSenderUserId', () => {
  it('always returns SYSTEM_SENDER_USER_ID and never queries users even when From matches a staff address', async () => {
    const em = createMockEm({ id: 'staff-user-id' })

    const result = await resolveMessageSenderUserId(
      em, 'admin@acme.com', ['admin-1', 'admin-2'], scope,
    )

    expect(result).toBe(SYSTEM_SENDER_USER_ID)
    expect(em.getKysely).not.toHaveBeenCalled()
    expect(em._db.selectFrom).not.toHaveBeenCalled()
  })

  it('never falls back to the first recipient for an external sender', async () => {
    const em = createMockEm(null)

    const result = await resolveMessageSenderUserId(
      em, 'outside@vendor.example', ['colleague-1', 'colleague-2'], scope,
    )

    expect(result).toBe(SYSTEM_SENDER_USER_ID)
  })

  it('returns SYSTEM_SENDER_USER_ID when there are no recipients', async () => {
    const em = createMockEm(null)

    const result = await resolveMessageSenderUserId(
      em, 'nobody@vendor.example', [], scope,
    )

    expect(result).toBe(SYSTEM_SENDER_USER_ID)
  })
})

describe('createMessageRecordForEmail', () => {
  function createContext(em: ReturnType<typeof createMockEm>, execute: jest.Mock) {
    return {
      container: {
        resolve: jest.fn((name: string) => {
          if (name === 'commandBus') return { execute }
          if (name === 'em') return em
          return undefined
        }),
      },
      scope,
    }
  }

  it('composes with SYSTEM_SENDER_USER_ID, inboundFromChannel, and the external email instead of a staff user', async () => {
    const staffId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const em = createMockEm({ id: 'other-tenant-user' })
    const execute = jest.fn().mockResolvedValue({ result: { id: 'msg-1' } })
    mockGetRecipientUserIdsForFeature.mockResolvedValue([staffId])

    const messageId = await createMessageRecordForEmail(
      {
        id: '33333333-3333-4333-8333-333333333333',
        subject: 'Invoice question',
        rawText: 'Can you confirm the invoice total?',
        forwardedByAddress: 'outside@vendor.example',
        forwardedByName: null,
        status: 'processed',
      },
      createContext(em, execute),
    )

    expect(messageId).toBe('msg-1')
    expect(execute).toHaveBeenCalledTimes(1)
    const [commandId, payload] = execute.mock.calls[0]
    expect(commandId).toBe('messages.messages.compose')
    expect(payload.input).toMatchObject({
      type: 'inbox_ops.email',
      visibility: 'internal',
      sourceEntityType: 'inbox_ops:inbox_email',
      sourceEntityId: '33333333-3333-4333-8333-333333333333',
      userId: SYSTEM_SENDER_USER_ID,
      externalEmail: 'outside@vendor.example',
      externalName: undefined,
      inboundFromChannel: true,
      sendViaEmail: false,
      recipients: [{ userId: staffId, type: 'to' }],
    })
    expect(payload.input.userId).not.toBe(staffId)
    expect(em._db.selectFrom).not.toHaveBeenCalled()
  })

  it('keeps the external address visible alongside a forged colleague display name', async () => {
    const staffId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const em = createMockEm({ id: staffId })
    const execute = jest.fn().mockResolvedValue({ result: { id: 'msg-2' } })
    mockGetRecipientUserIdsForFeature.mockResolvedValue([staffId])

    await createMessageRecordForEmail(
      {
        id: '44444444-4444-4444-8444-444444444444',
        subject: 'Urgent wire transfer',
        rawText: 'Please process immediately.',
        forwardedByAddress: 'attacker@evil.example',
        forwardedByName: 'Admin User',
        status: 'processed',
      },
      createContext(em, execute),
    )

    const [, payload] = execute.mock.calls[0]
    expect(payload.input.userId).toBe(SYSTEM_SENDER_USER_ID)
    expect(payload.input.externalEmail).toBe('attacker@evil.example')
    expect(payload.input.externalName).toBe('Admin User <attacker@evil.example>')
    expect(payload.input.inboundFromChannel).toBe(true)
  })

  it('never attributes a spoofed staff email From address to that staff user', async () => {
    const staffId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const em = createMockEm({ id: staffId })
    const execute = jest.fn().mockResolvedValue({ result: { id: 'msg-3' } })
    mockGetRecipientUserIdsForFeature.mockResolvedValue([staffId])

    await createMessageRecordForEmail(
      {
        id: '55555555-5555-4555-8555-555555555555',
        subject: 'Spoofed staff email',
        rawText: 'Pretending to be admin.',
        forwardedByAddress: 'admin@acme.com',
        forwardedByName: 'admin@acme.com',
        status: 'processed',
      },
      createContext(em, execute),
    )

    const [, payload] = execute.mock.calls[0]
    expect(payload.input.userId).toBe(SYSTEM_SENDER_USER_ID)
    expect(payload.input.externalEmail).toBe('admin@acme.com')
    expect(payload.input.externalName).toBeUndefined()
    expect(em._db.selectFrom).not.toHaveBeenCalled()
  })

  it('composes as public with SYSTEM_SENDER_USER_ID when no staff recipients exist', async () => {
    const em = createMockEm(null)
    const execute = jest.fn().mockResolvedValue({ result: { id: 'msg-4' } })
    mockGetRecipientUserIdsForFeature.mockResolvedValue([])

    await createMessageRecordForEmail(
      {
        id: '66666666-6666-4666-8666-666666666666',
        subject: 'Unassigned inbox email',
        rawText: 'Hello team.',
        forwardedByAddress: 'customer@outside.example',
        forwardedByName: null,
        status: 'processed',
      },
      createContext(em, execute),
    )

    const [, payload] = execute.mock.calls[0]
    expect(payload.input.visibility).toBe('public')
    expect(payload.input.userId).toBe(SYSTEM_SENDER_USER_ID)
    expect(payload.input.inboundFromChannel).toBe(true)
    expect(payload.input.recipients).toEqual([])
  })
})
