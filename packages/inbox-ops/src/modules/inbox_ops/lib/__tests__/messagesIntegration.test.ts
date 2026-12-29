/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import { getRecipientUserIdsForFeature } from '@open-mercato/core/modules/notifications/lib/notificationRecipients'
import {
  createMessageRecordForEmail,
  createMessageRecordForReply,
  resolveMessageSenderUserId,
} from '../messagesIntegration'

jest.mock('@open-mercato/core/modules/notifications/lib/notificationRecipients', () => ({
  getRecipientUserIdsForFeature: jest.fn(),
}))

const SYSTEM_SENDER_USER_ID = '00000000-0000-0000-0000-000000000000'

const scope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
  userId: 'admin-1',
}

function createMockKysely(result: { id: string } | null = null) {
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
  return { getKysely: jest.fn().mockReturnValue(db), _db: db }
}

function createContext(recipients: string[], candidates = ['a', 'b'], lookupResult: { id: string } | null = null) {
  const em = createMockEm(lookupResult)
  const execute = jest.fn().mockResolvedValue({ result: { id: 'msg-1' } })
  const filterUsersByOrganizationFeatures = jest.fn().mockResolvedValue(recipients)
  const services: Record<string, unknown> = {
    em,
    commandBus: { execute },
    rbacService: { filterUsersByOrganizationFeatures },
  }
  jest.mocked(getRecipientUserIdsForFeature).mockResolvedValue(candidates)
  const container = { resolve: <T = unknown>(name: string) => services[name] as T }
  return { ctx: { container, scope }, em, execute, filterUsersByOrganizationFeatures }
}

beforeEach(() => {
  jest.mocked(getRecipientUserIdsForFeature).mockReset()
})

describe('resolveMessageSenderUserId', () => {
  it.each([
    ['admin@acme.com', ['admin-1', 'admin-2']],
    ['outside@vendor.example', ['colleague-1', 'colleague-2']],
    ['', []],
  ] as const)(
    'always returns SYSTEM_SENDER_USER_ID and never queries users for From %s',
    async (address, users) => {
      const em = createMockEm({ id: 'staff-user-id' })

      const result = await resolveMessageSenderUserId(
        em as unknown as EntityManager,
        address,
        [...users],
        scope,
      )

      expect(result).toBe(SYSTEM_SENDER_USER_ID)
      expect(em.getKysely).not.toHaveBeenCalled()
      expect(em._db.selectFrom).not.toHaveBeenCalled()
    },
  )
})

describe('inbox message delivery', () => {
  it('delivers only to organization-scoped recipients with SYSTEM_SENDER_USER_ID, inboundFromChannel, and stable idempotencyKey', async () => {
    const staffId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const { ctx, em, execute, filterUsersByOrganizationFeatures } = createContext(
      [staffId],
      [staffId, 'other-org-user'],
      { id: 'other-tenant-user' },
    )

    const messageId = await createMessageRecordForEmail(
      {
        id: '33333333-3333-4333-8333-333333333333',
        subject: 'Invoice question',
        rawText: 'Can you confirm the invoice total?',
        forwardedByAddress: '  outside@vendor.example  ',
        forwardedByName: null,
        status: 'processed',
      },
      ctx,
    )

    expect(messageId).toBe('msg-1')
    expect(filterUsersByOrganizationFeatures).toHaveBeenCalledWith(
      [staffId, 'other-org-user'],
      scope,
      ['inbox_ops.proposals.view'],
    )
    expect(execute).toHaveBeenCalledTimes(1)
    const [commandId, payload] = execute.mock.calls[0]
    expect(commandId).toBe('messages.messages.compose')
    expect(payload.input).toMatchObject({
      type: 'inbox_ops.email',
      visibility: 'internal',
      idempotencyKey: 'inbox_ops:email:33333333-3333-4333-8333-333333333333',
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
    const { ctx, execute } = createContext([staffId], [staffId], { id: staffId })

    await createMessageRecordForEmail(
      {
        id: '44444444-4444-4444-8444-444444444444',
        subject: 'Urgent wire transfer',
        rawText: 'Please process immediately.',
        forwardedByAddress: 'attacker@evil.example',
        forwardedByName: 'Admin User',
        status: 'processed',
      },
      ctx,
    )

    const [, payload] = execute.mock.calls[0]
    expect(payload.input.userId).toBe(SYSTEM_SENDER_USER_ID)
    expect(payload.input.externalEmail).toBe('attacker@evil.example')
    expect(payload.input.externalName).toBe('Admin User <attacker@evil.example>')
    expect(payload.input.inboundFromChannel).toBe(true)
    expect(payload.input.idempotencyKey).toBe('inbox_ops:email:44444444-4444-4444-8444-444444444444')
  })

  it('never attributes a spoofed staff email From address to that staff user', async () => {
    const staffId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const { ctx, em, execute } = createContext([staffId], [staffId], { id: staffId })

    await createMessageRecordForEmail(
      {
        id: '55555555-5555-4555-8555-555555555555',
        subject: 'Spoofed staff email',
        rawText: 'Pretending to be admin.',
        forwardedByAddress: 'admin@acme.com',
        forwardedByName: 'admin@acme.com',
        status: 'processed',
      },
      ctx,
    )

    const [, payload] = execute.mock.calls[0]
    expect(payload.input.userId).toBe(SYSTEM_SENDER_USER_ID)
    expect(payload.input.externalEmail).toBe('admin@acme.com')
    expect(payload.input.externalName).toBeUndefined()
    expect(payload.input.inboundFromChannel).toBe(true)
    expect(em._db.selectFrom).not.toHaveBeenCalled()
  })

  it('does not publish unaddressed messages or replies when no scoped recipients exist', async () => {
    const { ctx, execute } = createContext([])

    expect(
      await createMessageRecordForEmail(
        {
          id: '66666666-6666-4666-8666-666666666666',
          subject: 'Unassigned inbox email',
          rawText: 'Hello team.',
          forwardedByAddress: 'customer@outside.example',
          forwardedByName: null,
          status: 'processed',
        },
        ctx,
      ),
    ).toBeNull()
    expect(
      await createMessageRecordForReply(
        { to: 'x@example.org', body: 'Hello', subject: 'Re' },
        '66666666-6666-4666-8666-666666666666',
        ctx,
      ),
    ).toBeNull()
    expect(execute).not.toHaveBeenCalled()
  })
})
