import type { EntityManager } from '@mikro-orm/postgresql'
jest.mock('../markdownEmailBody', () => ({
  renderMarkdownEmailBody: jest.fn(async (body: string) => `<rendered>${body}</rendered>`),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

import { renderMarkdownEmailBody } from '../markdownEmailBody'
import {
  buildSenderBody,
  COMPOSE_SENDER_FIELD,
  delegateComposeToSender,
  requiresSenderDelegation,
  validateMessageSender,
} from '../composeSenderDelegation'

const CHANNEL_ID = '22222222-2222-2222-2222-222222222222'

const actor = {
  userId: 'user-1',
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  auth: { sub: 'user-1' },
}

const publicCompose = {
  senderChannelId: CHANNEL_ID,
  visibility: 'public',
  externalEmail: 'client@example.com',
  subject: 'Quote',
  body: 'Here it is',
  isDraft: false,
}

function containerWith(sendAsUser: unknown) {
  return {
    resolve: <T>(name: string): T => {
      if (name === 'communicationChannelsSendAsUser') return sendAsUser as T
      throw new Error(`[internal] unexpected resolve: ${name}`)
    },
  }
}

const emptyContainer = {
  resolve: <T>(): T => {
    throw new Error('[internal] communication_channels is not registered')
  },
}

describe('buildSenderBody', () => {
  beforeEach(() => {
    ;(renderMarkdownEmailBody as jest.Mock).mockClear()
  })

  it('leaves a text body as plain text only', async () => {
    await expect(buildSenderBody('Plain words', 'text')).resolves.toEqual({
      plain: 'Plain words',
      bodyFormat: 'text',
    })
    expect(renderMarkdownEmailBody).not.toHaveBeenCalled()
  })

  it('keeps the markdown source as the plain alternative beside rendered html, tagged as markdown', async () => {
    const body = await buildSenderBody('# Heading', 'markdown')

    expect(renderMarkdownEmailBody).toHaveBeenCalledWith('# Heading')
    expect(body.plain).toBe('# Heading')
    expect(body.html).toBe('<rendered># Heading</rendered>')
    expect(body.bodyFormat).toBe('markdown')
  })

  it('does not render an empty markdown body', async () => {
    await expect(buildSenderBody('   ', 'markdown')).resolves.toEqual({
      plain: '   ',
      bodyFormat: 'markdown',
    })
    expect(renderMarkdownEmailBody).not.toHaveBeenCalled()
  })
})

describe('requiresSenderDelegation', () => {
  it('is false without a chosen sender', () => {
    expect(requiresSenderDelegation({ visibility: 'public' })).toBe(false)
  })

  it('is false for a draft, which is never delivered', () => {
    expect(requiresSenderDelegation({ senderChannelId: CHANNEL_ID, isDraft: true })).toBe(false)
  })

  it('is true for a real send through a chosen mailbox', () => {
    expect(requiresSenderDelegation({ senderChannelId: CHANNEL_ID, isDraft: false })).toBe(true)
  })
})

describe('delegateComposeToSender', () => {
  it('forwards the compose to the send-as-user facade', async () => {
    const sendAsUser = jest.fn().mockResolvedValue({
      ok: true,
      messageId: 'message-1',
      threadId: 'thread-1',
      channelId: CHANNEL_ID,
      providerKey: 'imap',
    })

    const result = await delegateComposeToSender(containerWith(sendAsUser), actor, publicCompose)

    expect(result).toEqual({ ok: true, messageId: 'message-1', threadId: 'thread-1' })
    expect(sendAsUser).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' }),
      expect.objectContaining({
        userChannelId: CHANNEL_ID,
        to: ['client@example.com'],
        subject: 'Quote',
        body: { plain: 'Here it is', bodyFormat: 'text' },
      }),
    )
  })

  it('preserves the saved message and unconfirmed submission from the mailbox', async () => {
    const saved = { ok: true, messageId: 'message-1', threadId: 'thread-1', deliveryEnqueueStatus: 'unconfirmed' }
    const sendAsUser = jest.fn().mockResolvedValue({ ...saved, channelId: CHANNEL_ID, providerKey: 'imap' })

    await expect(delegateComposeToSender(containerWith(sendAsUser), actor, publicCompose)).resolves.toEqual(saved)
    expect(sendAsUser).toHaveBeenCalledTimes(1)
  })

  it('renders a markdown body to html so the client is not sent raw markup', async () => {
    const sendAsUser = jest.fn().mockResolvedValue({
      ok: true,
      messageId: 'message-1',
      threadId: 'thread-1',
      channelId: CHANNEL_ID,
      providerKey: 'imap',
    })

    await delegateComposeToSender(containerWith(sendAsUser), actor, {
      ...publicCompose,
      body: '**bold** and a [link](https://example.com)',
      bodyFormat: 'markdown',
    })

    const sentBody = sendAsUser.mock.calls[0][2].body as {
      plain?: string
      html?: string
      bodyFormat?: string
    }
    expect(sentBody.plain).toBe('**bold** and a [link](https://example.com)')
    expect(sentBody.html).toBe('<rendered>**bold** and a [link](https://example.com)</rendered>')
    expect(sentBody.bodyFormat).toBe('markdown')
  })

  it('surfaces the facade 422 field errors on the composer sender field', async () => {
    const sendAsUser = jest.fn().mockResolvedValue({
      ok: false,
      status: 422,
      error: 'This channel needs reconnection before it can send messages.',
      fieldErrors: { channelId: 'This channel needs reconnection before it can send messages.' },
    })

    const result = await delegateComposeToSender(containerWith(sendAsUser), actor, publicCompose)

    expect(result).toEqual({
      ok: false,
      status: 422,
      error: 'This channel needs reconnection before it can send messages.',
      fieldErrors: {
        [COMPOSE_SENDER_FIELD]: 'This channel needs reconnection before it can send messages.',
      },
    })
  })

  it('surfaces a facade 409 that carries no field errors', async () => {
    const sendAsUser = jest.fn().mockResolvedValue({
      ok: false,
      status: 409,
      error: "Channel is in status 'connecting' (not connected)",
    })

    const result = await delegateComposeToSender(containerWith(sendAsUser), actor, publicCompose)

    expect(result.ok).toBe(false)
    expect(result).toMatchObject({
      status: 409,
      fieldErrors: { [COMPOSE_SENDER_FIELD]: "Channel is in status 'connecting' (not connected)" },
    })
  })

  it('refuses an internal-visibility compose', async () => {
    const sendAsUser = jest.fn()

    const result = await delegateComposeToSender(containerWith(sendAsUser), actor, {
      ...publicCompose,
      visibility: 'internal',
      externalEmail: undefined,
    })

    expect(result).toMatchObject({ ok: false, status: 422 })
    expect(sendAsUser).not.toHaveBeenCalled()
  })

  it('refuses files without their temporary compose owner', async () => {
    const sendAsUser = jest.fn()

    const withAttachments = await delegateComposeToSender(containerWith(sendAsUser), actor, {
      ...publicCompose,
      attachmentIds: ['33333333-3333-3333-3333-333333333333'],
    })
    const withLibraryAttachment = await delegateComposeToSender(containerWith(sendAsUser), actor, {
      ...publicCompose,
      attachmentRecordId: 'library-record-1',
    })

    expect(withAttachments).toMatchObject({ ok: false, status: 422 })
    expect(withLibraryAttachment).toMatchObject({
      ok: false,
      status: 422,
      fieldErrors: { [COMPOSE_SENDER_FIELD]: expect.any(String) },
    })
    expect(sendAsUser).not.toHaveBeenCalled()
  })

  it('passes temporary uploads and linked records through the mailbox facade', async () => {
    const sendAsUser = jest.fn().mockResolvedValue({ ok: true, messageId: 'sent-1', threadId: 'thread-1' })
    const attachmentIds = ['33333333-3333-4333-8333-333333333333']
    const objects = [{ entityModule: 'customers', entityType: 'person', entityId: '44444444-4444-4444-8444-444444444444' }]
    const attachmentRecordId = 'messages-composer:test-session'

    const result = await delegateComposeToSender(containerWith(sendAsUser), actor, {
      ...publicCompose,
      type: 'default',
      attachmentIds,
      attachmentRecordId,
      objects,
    })

    expect(result).toEqual({ ok: true, messageId: 'sent-1', threadId: 'thread-1' })
    expect(sendAsUser).toHaveBeenCalledWith(expect.anything(), actor, expect.objectContaining({
      composerPayload: {
        messageType: 'default',
        objects,
        uploads: { recordId: attachmentRecordId, attachmentIds },
      },
    }))
  })

  it.each([
    { attachmentIds: ['33333333-3333-4333-8333-333333333333'] },
    { objects: [{ entityModule: 'customers', entityType: 'person', entityId: '44444444-4444-4444-8444-444444444444' }] },
  ])('refuses a saved draft with an unsupported payload (%j)', async (payload) => {
    const sendAsUser = jest.fn()

    const result = await delegateComposeToSender(containerWith(sendAsUser), actor, {
      ...publicCompose,
      ...payload,
    }, {
      em: {} as EntityManager,
      messageId: 'draft-1',
      threadId: 'draft-1',
    })

    expect(result).toMatchObject({
      ok: false,
      status: 422,
      fieldErrors: { [COMPOSE_SENDER_FIELD]: expect.any(String) },
    })
    expect(sendAsUser).not.toHaveBeenCalled()
  })

  it('degrades to a field error when communication_channels is absent', async () => {
    const result = await delegateComposeToSender(emptyContainer, actor, publicCompose)

    expect(result).toMatchObject({
      ok: false,
      status: 422,
      fieldErrors: { [COMPOSE_SENDER_FIELD]: 'Sending from your own mailbox is not available.' },
    })
  })

  it('passes every "to" address and the separate flag to the mailbox send', async () => {
    const sendAsUser = jest.fn(async () => ({ ok: true, messageId: 'm-1', threadId: 't-1', channelId: CHANNEL_ID, providerKey: 'imap' }))
    const { externalEmail: _single, ...multiCompose } = publicCompose

    const result = await delegateComposeToSender(containerWith(sendAsUser), actor, {
      ...multiCompose,
      externalEmails: ['a@example.com', 'b@example.com'],
      sendSeparately: true,
    })

    expect(result).toEqual({ ok: true, messageId: 'm-1', threadId: 't-1' })
    expect(sendAsUser).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ to: ['a@example.com', 'b@example.com'], sendSeparately: true }),
    )
  })

  it('still refuses a public compose without any external address', async () => {
    const sendAsUser = jest.fn()
    const { externalEmail: _single, ...noAddress } = publicCompose

    const result = await delegateComposeToSender(containerWith(sendAsUser), actor, noAddress)

    expect(result).toMatchObject({ ok: false, status: 422 })
    expect(sendAsUser).not.toHaveBeenCalled()
  })
})

describe('validateMessageSender', () => {
  function validatorContainer(supportsAttachments: boolean) {
    return {
      resolve: <T>(name: string): T => {
        if (name === 'communicationChannelsValidateSenderChannel') return (async () => ({ ok: true, supportsAttachments })) as T
        throw new Error(`[internal] unexpected resolve: ${name}`)
      },
    }
  }

  it('accepts attachments when the mailbox can send them', async () => {
    await expect(validateMessageSender(validatorContainer(true), actor, { ...publicCompose, attachmentIds: ['a-1'] }))
      .resolves.toEqual({ ok: true })
  })

  it('refuses attachments as a field error when the mailbox cannot send them', async () => {
    const result = await validateMessageSender(validatorContainer(false), actor, { ...publicCompose, attachmentRecordId: 'library-record-1' })

    expect(result).toMatchObject({
      ok: false,
      status: 422,
      fieldErrors: { [COMPOSE_SENDER_FIELD]: 'The selected mailbox cannot send attachments. Remove the attachments or choose another sender.' },
    })
  })

  it('accepts a mailbox without file support when nothing is attached', async () => {
    await expect(validateMessageSender(validatorContainer(false), actor, publicCompose)).resolves.toEqual({ ok: true })
  })

  it('accepts linked records, which stay on the message', async () => {
    const result = await validateMessageSender(validatorContainer(true), actor, {
      ...publicCompose,
      objects: [{ entityModule: 'sales', entityType: 'order', entityId: 'order-1' }],
    })

    expect(result).toEqual({ ok: true })
  })
})
