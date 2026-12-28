jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ t: (_key: string, fallback: string) => fallback })),
}))

jest.mock('../mutation-guards', () => {
  class ChannelMutationBlockedError extends Error {
    errors: Record<string, string> = {}
  }
  return {
    ChannelMutationBlockedError,
    guardOutboundCreate: jest.fn(async () => undefined),
  }
})

const enqueue = jest.fn(async () => undefined)
jest.mock('../queue', () => ({
  COMMUNICATION_CHANNELS_QUEUES: { outbound: 'communication-channels-outbound', draftOutbound: 'communication-channels-draft-outbound' },
  getCommunicationChannelsQueue: jest.fn(() => ({ enqueue })),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import polish from '../../i18n/pl.json'
import {
  MAX_SEND_AS_USER_HTML_BODY_CHARS,
  MAX_SEND_AS_USER_PLAIN_BODY_CHARS,
  sendAsUser,
} from '../send-as-user'
import { COMMUNICATION_CHANNELS_QUEUES, getCommunicationChannelsQueue } from '../queue'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { composeMessageSchema } from '@open-mercato/core/modules/messages/data/validators'
import {
  ChannelThreadMapping,
  CommunicationChannel,
  ExternalConversation,
  MessageChannelLink,
} from '../../data/entities'

const mockFindOne = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>

const TENANT = '550e8400-e29b-41d4-a716-446655440020'
const ORG = '550e8400-e29b-41d4-a716-446655440030'
const CHANNEL = '550e8400-e29b-41d4-a716-446655440060'
const USER = '550e8400-e29b-41d4-a716-446655440070'
const COLLEAGUE = '550e8400-e29b-41d4-a716-446655440071'
const THREAD = '550e8400-e29b-41d4-a716-446655440080'
const PARENT = '550e8400-e29b-41d4-a716-446655440090'
const OTHER_THREAD = '550e8400-e29b-41d4-a716-446655440081'

type Row = Record<string, unknown>
type Created = { entity: unknown; data: Row }
type Store = {
  channels: Row[]
  conversations: Row[]
  mappings: Row[]
  links: Row[]
}

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (expected === null) return row[key] === null || row[key] === undefined
    return row[key] === expected
  })
}

function rowsFor(store: Store, entity: unknown): Row[] {
  if (entity === CommunicationChannel) return store.channels
  if (entity === ExternalConversation) return store.conversations
  if (entity === ChannelThreadMapping) return store.mappings
  if (entity === MessageChannelLink) return store.links
  throw new Error(`unexpected entity lookup: ${String(entity)}`)
}

function sortedByCreatedAt(rows: Row[]): Row[] {
  return [...rows].sort((left, right) => Number(left.createdAt ?? 0) - Number(right.createdAt ?? 0))
}

function primeStore(store: Store) {
  mockFindOne.mockImplementation(async (_em, entity, where) => {
    const found = sortedByCreatedAt(rowsFor(store, entity)).find((row) => matches(row, where as Row))
    return (found ?? null) as never
  })
}

function makeContainer() {
  const created: Created[] = []
  const em = {
    create: jest.fn((entity: unknown, data: Row) => {
      const row = { id: `${created.length + 1}-new`, ...data }
      created.push({ entity, data: row })
      return row
    }),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    transactional: jest.fn(async (work: (trx: unknown) => Promise<void>) => work(em)),
    fork: (): unknown => em,
  }
  const commandBus = {
    execute: jest.fn(async () => ({ result: { id: 'msg-reply', threadId: THREAD } })),
  }
  const container = {
    resolve: (name: string) => {
      if (name === 'em') return em
      if (name === 'commandBus') return commandBus
      if (name === 'channelAdapterRegistry') return { get: () => undefined }
      throw new Error(`unexpected resolve: ${name}`)
    },
  } as unknown as AppContainer
  return { container, created, commandBus, em }
}

const channel: Row = {
  id: CHANNEL,
  userId: USER,
  providerKey: 'gmail',
  channelType: 'email',
  isActive: true,
  status: 'connected',
  tenantId: TENANT,
  organizationId: ORG,
  deletedAt: null,
}

const scoped = { tenantId: TENANT, organizationId: ORG }

function conversationRow(id: string, ref: string, createdAt: number): Row {
  return { id, channelId: CHANNEL, externalConversationId: ref, subject: 'Offer', assignedUserId: USER, createdAt, ...scoped }
}

function mappingRow(conversationId: string, ref: string, createdAt: number, messageThreadId = THREAD): Row {
  return {
    id: `map-${conversationId}`,
    externalConversationId: conversationId,
    messageThreadId,
    channelId: CHANNEL,
    externalThreadRef: ref,
    createdAt,
    ...scoped,
  }
}

const input = {
  userChannelId: CHANNEL,
  to: ['client@example.com'],
  subject: 'Re: Offer',
  body: { plain: 'Thanks' },
  parentMessageId: PARENT,
}

const actor = { userId: USER, tenantId: TENANT, organizationId: ORG }

function createdLink(created: Created[]): Row | undefined {
  return created.find((row) => row.entity === MessageChannelLink)?.data
}

describe('sendAsUser: saved drafts', () => {
  beforeEach(() => {
    enqueue.mockClear()
    jest.mocked(getCommunicationChannelsQueue).mockClear()
    primeStore({ channels: [channel], conversations: [], mappings: [], links: [] })
  })

  it('queues the exact outbound link before committing the saved draft', async () => {
    const { container, created, commandBus, em } = makeContainer()
    const transaction = em as unknown as EntityManager

    await withAtomicFlush(transaction, [async () => {
      await expect(sendAsUser(container, actor, input, { draft: { em: transaction, messageId: THREAD, threadId: THREAD } }))
        .resolves.toMatchObject({ ok: true, messageId: THREAD, threadId: THREAD })
      const link = createdLink(created)
      expect(link).toMatchObject({ messageId: THREAD, direction: 'outbound' })
      expect(getCommunicationChannelsQueue).toHaveBeenCalledWith(COMMUNICATION_CHANNELS_QUEUES.draftOutbound)
      expect(enqueue).toHaveBeenCalledWith({ messageId: THREAD, scope: scoped, attempt: 1, draftLinkId: link?.id })
      expect(em.commit).not.toHaveBeenCalled()
    }], { transaction: true })

    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(em.commit).toHaveBeenCalledTimes(1)
    expect(enqueue).toHaveBeenCalledTimes(1)
  })

  it('reports an unavailable queue so the caller can roll back the draft and link', async () => {
    const { container, em } = makeContainer()
    const transaction = em as unknown as EntityManager
    enqueue.mockRejectedValueOnce(new Error('queue unavailable'))

    await expect(withAtomicFlush(transaction, [async () => {
      const result = await sendAsUser(container, actor, input, { draft: { em: transaction, messageId: THREAD, threadId: THREAD } })
      expect(result).toMatchObject({ ok: false, status: 503 })
      if (!result.ok) throw new CrudHttpError(result.status, result.error)
    }], { transaction: true })).rejects.toMatchObject({ status: 503 })

    expect(em.rollback).toHaveBeenCalledTimes(1)
    expect(em.commit).not.toHaveBeenCalled()
  })
})

describe('sendAsUser: authorizing a different mailbox owner', () => {
  const colleague = { ...actor, userId: COLLEAGUE }

  beforeEach(() => {
    mockFindOne.mockReset()
    enqueue.mockClear()
  })

  it.each([
    { channels: [], status: 404, error: 'Nie znaleziono kanału' },
    { channels: [channel], status: 403, error: 'Możesz wysyłać wiadomości tylko przez własne kanały.' },
  ])('localizes the $status send-from error', async ({ channels, status, error }) => {
    const translations = await resolveTranslations()
    jest.mocked(resolveTranslations).mockResolvedValueOnce({ ...translations, t: createTranslator(polish) })
    const { container, commandBus } = makeContainer()
    primeStore({ channels, conversations: [], mappings: [], links: [] })

    await expect(sendAsUser(container, colleague, input)).resolves.toEqual({ ok: false, status, error })
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it.each([
    {
      label: 'missing body',
      payload: { ...input, body: {} },
      targetChannel: channel,
      status: 422,
      error: 'Podaj treść wiadomości w polu body.plain lub body.html.',
    },
    {
      label: 'missing recipient',
      payload: { ...input, to: [] },
      targetChannel: channel,
      status: 422,
      error: 'Podaj co najmniej jednego odbiorcę.',
    },
    {
      label: 'disabled connected channel',
      payload: input,
      targetChannel: { ...channel, isActive: false, status: 'connected' },
      status: 409,
      error: 'Kanał jest wyłączony.',
    },
    {
      label: 'errored channel with localized status',
      payload: input,
      targetChannel: { ...channel, isActive: true, status: 'error' },
      status: 409,
      error: 'Kanał ma status „Błąd” i nie jest połączony.',
    },
    {
      label: 'invalid attachment reference',
      payload: { ...input, attachments: [{ kind: 'attachment', attachmentId: 'not-a-uuid' }] as never },
      targetChannel: channel,
      status: 422,
      error: 'Wybierz prawidłowe pliki do załączenia.',
    },
  ])('localizes $label refusals in sendAsUser', async ({ payload, targetChannel, status, error }) => {
    const translations = await resolveTranslations()
    jest.mocked(resolveTranslations).mockResolvedValueOnce({ ...translations, t: createTranslator(polish) })
    const { container, commandBus } = makeContainer()
    primeStore({ channels: [targetChannel], conversations: [], mappings: [], links: [] })

    await expect(sendAsUser(container, actor, payload)).resolves.toEqual({ ok: false, status, error })
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('localizes sendAdapterUnavailable when attachments are sent on a channel without a registered adapter', async () => {
    const translations = await resolveTranslations()
    jest.mocked(resolveTranslations).mockResolvedValueOnce({ ...translations, t: createTranslator(polish) })
    const { container, commandBus } = makeContainer()
    const baseResolve = container.resolve.bind(container)
    container.resolve = ((name: string) => {
      if (name === 'channelAdapterRegistry') return { get: () => undefined }
      return baseResolve(name)
    }) as typeof container.resolve
    primeStore({ channels: [channel], conversations: [], mappings: [], links: [] })

    await expect(sendAsUser(container, actor, {
      ...input,
      attachments: [{
        kind: 'attachment',
        attachmentId: '550e8400-e29b-41d4-a716-446655440099',
        owner: { entityId: 'attachments:library', recordId: '550e8400-e29b-41d4-a716-446655440098' },
      }],
    })).resolves.toEqual({
      ok: false,
      status: 409,
      error: 'Dostawca tego kanału jest niedostępny.',
    })
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('requires a policy and records the authorized employee as the message author', async () => {
    const { container, commandBus, created } = makeContainer()
    primeStore({ channels: [channel], conversations: [], mappings: [], links: [] })
    const sendInput = { ...input, channelMetadata: { fromName: 'Chris at Orders' } }
    const deniedPolicy = jest.fn(async () => false)

    await expect(sendAsUser(container, colleague, sendInput)).resolves.toMatchObject({ ok: false, status: 403 })
    await expect(sendAsUser(container, colleague, sendInput, { authorizeNonOwner: deniedPolicy }))
      .resolves.toMatchObject({ ok: false, status: 403 })
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()

    const authorizeNonOwner = jest.fn(async () => true)
    const result = await sendAsUser(container, colleague, sendInput, { authorizeNonOwner })

    expect(result).toMatchObject({ ok: true, channelId: CHANNEL })
    expect(authorizeNonOwner).toHaveBeenCalledWith({ id: CHANNEL, userId: USER, providerKey: 'gmail', channelType: 'email' }, colleague)
    expect(commandBus.execute).toHaveBeenCalledWith('messages.messages.compose', expect.objectContaining({
      input: expect.objectContaining({ userId: COLLEAGUE, sourceEntityId: CHANNEL }),
    }))
    expect(channel.userId).toBe(USER)
    expect(createdLink(created)?.channelMetadata).toMatchObject({ fromName: 'Chris at Orders' })
    expect(enqueue).toHaveBeenCalledTimes(1)
  })

  it.each([
    { channelFields: { userId: null }, status: 403 },
    { channelFields: { tenantId: 'other-tenant' }, status: 404 },
    { channelFields: { organizationId: 'other-organization' }, status: 404 },
  ])('refuses an ineligible mailbox with $status before calling the policy', async ({ channelFields, status }) => {
    const { container, commandBus } = makeContainer()
    primeStore({ channels: [{ ...channel, ...channelFields }], conversations: [], mappings: [], links: [] })
    const authorizeNonOwner = jest.fn(async () => true)

    await expect(sendAsUser(container, colleague, input, { authorizeNonOwner }))
      .resolves.toMatchObject({ ok: false, status })
    expect(authorizeNonOwner).not.toHaveBeenCalled()
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('refuses a legacy personal channel belonging to a tenant-scoped provider with 403', async () => {
    const { container, commandBus } = makeContainer()
    const baseResolve = container.resolve.bind(container)
    container.resolve = ((name: string) => {
      if (name === 'channelAdapterRegistry') {
        return { get: () => ({ providerKey: 'ses', channelType: 'email', channelScope: 'tenant', capabilities: {} }) }
      }
      return baseResolve(name)
    }) as typeof container.resolve
    primeStore({
      channels: [{ ...channel, providerKey: 'ses', userId: USER }],
      conversations: [],
      mappings: [],
      links: [],
    })

    await expect(sendAsUser(container, actor, input)).resolves.toMatchObject({
      ok: false,
      status: 403,
      code: 'provider_is_tenant_scoped',
    })
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('propagates channelAdapterRegistry resolution errors instead of bypassing the tenant-scope guard', async () => {
    const { container, commandBus } = makeContainer()
    const baseResolve = container.resolve.bind(container)
    const registryError = new Error('broken channelAdapterRegistry construction')
    container.resolve = ((name: string) => {
      if (name === 'channelAdapterRegistry') throw registryError
      return baseResolve(name)
    }) as typeof container.resolve
    primeStore({
      channels: [{ ...channel, providerKey: 'ses', userId: USER }],
      conversations: [],
      mappings: [],
      links: [],
    })

    await expect(sendAsUser(container, actor, input)).rejects.toThrow(registryError)
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('keeps the active and connected checks for an authorized non-owner', async () => {
    const { container, commandBus } = makeContainer()
    primeStore({ channels: [{ ...channel, isActive: false }], conversations: [], mappings: [], links: [] })

    await expect(sendAsUser(container, colleague, input, { authorizeNonOwner: () => true }))
      .resolves.toMatchObject({ ok: false, status: 409 })
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })
})

describe('sendAsUser: conversation of a follow-up send', () => {
  beforeEach(() => {
    mockFindOne.mockReset()
    enqueue.mockClear()
  })

  it('reuses the conversation the thread is already mapped to on this channel', async () => {
    const { container, created } = makeContainer()
    primeStore({
      channels: [channel],
      conversations: [conversationRow('conv-gmail', 'gmail-thread:gm-thread-1', 1)],
      mappings: [mappingRow('conv-gmail', 'gmail-thread:gm-thread-1', 1)],
      links: [],
    })

    const result = await sendAsUser(container, actor, input)

    expect(result).toMatchObject({ ok: true, messageId: 'msg-reply', threadId: THREAD })
    expect(created.find((row) => row.entity === ExternalConversation)).toBeUndefined()
    expect(created.find((row) => row.entity === ChannelThreadMapping)).toBeUndefined()
    expect(createdLink(created)?.externalConversationId).toBe('conv-gmail')
    expect(enqueue).toHaveBeenCalledTimes(1)
  })

  it("joins the parent message's conversation when the thread maps to several conversations on the channel", async () => {
    const { container, created } = makeContainer()
    primeStore({
      channels: [channel],
      conversations: [
        conversationRow('conv-a', 'gmail-thread:gm-a', 1),
        conversationRow('conv-b', 'gmail-thread:gm-b', 2),
      ],
      mappings: [
        mappingRow('conv-a', 'gmail-thread:gm-a', 1),
        mappingRow('conv-b', 'gmail-thread:gm-b', 2),
      ],
      links: [{ id: 'link-parent', messageId: PARENT, externalConversationId: 'conv-b', createdAt: 2, ...scoped }],
    })

    const result = await sendAsUser(container, actor, input)

    expect(result).toMatchObject({ ok: true })
    expect(created.find((row) => row.entity === ExternalConversation)).toBeUndefined()
    expect(created.find((row) => row.entity === ChannelThreadMapping)).toBeUndefined()
    expect(createdLink(created)?.externalConversationId).toBe('conv-b')
  })

  it("ignores the parent's links on other channels and falls back to the oldest mapping of the thread", async () => {
    const { container, created } = makeContainer()
    primeStore({
      channels: [channel],
      conversations: [
        conversationRow('conv-b', 'gmail-thread:gm-b', 2),
        conversationRow('conv-a', 'gmail-thread:gm-a', 1),
        { ...conversationRow('conv-other', 'gmail-thread:gm-x', 0), channelId: 'other-channel' },
      ],
      mappings: [
        mappingRow('conv-b', 'gmail-thread:gm-b', 2),
        mappingRow('conv-a', 'gmail-thread:gm-a', 1),
      ],
      links: [{ id: 'link-parent', messageId: PARENT, externalConversationId: 'conv-other', createdAt: 0, ...scoped }],
    })

    const result = await sendAsUser(container, actor, input)

    expect(result).toMatchObject({ ok: true })
    expect(createdLink(created)?.externalConversationId).toBe('conv-a')
    const fallbackLookup = mockFindOne.mock.calls.find(
      ([, entity, where]) => entity === ChannelThreadMapping && !('externalConversationId' in (where as Row)),
    )
    expect(fallbackLookup?.[3]).toEqual({ orderBy: { createdAt: 'asc' } })
  })

  it("falls back to the thread's own conversation when the parent's conversation is mapped to another thread", async () => {
    const { container, created } = makeContainer()
    primeStore({
      channels: [channel],
      conversations: [
        conversationRow('conv-parent', 'gmail-thread:gm-parent', 1),
        conversationRow('conv-thread', 'gmail-thread:gm-thread', 2),
      ],
      mappings: [
        mappingRow('conv-parent', 'gmail-thread:gm-parent', 1, OTHER_THREAD),
        mappingRow('conv-thread', 'gmail-thread:gm-thread', 2),
      ],
      links: [{ id: 'link-parent', messageId: PARENT, externalConversationId: 'conv-parent', createdAt: 1, ...scoped }],
    })

    const result = await sendAsUser(container, actor, input)

    expect(result).toMatchObject({ ok: true })
    expect(created.find((row) => row.entity === ChannelThreadMapping)).toBeUndefined()
    expect(createdLink(created)?.externalConversationId).toBe('conv-thread')
  })

  it('opens an outbound placeholder conversation for a thread the channel has not seen', async () => {
    const { container, created } = makeContainer()
    primeStore({ channels: [channel], conversations: [], mappings: [], links: [] })

    const result = await sendAsUser(container, actor, input)

    expect(result).toMatchObject({ ok: true })
    const conversation = created.find((row) => row.entity === ExternalConversation)
    expect(conversation?.data.externalConversationId).toBe(`outbound:${THREAD}`)
    const mapping = created.find((row) => row.entity === ChannelThreadMapping)
    expect(mapping?.data.externalThreadRef).toBe(`outbound:${THREAD}`)
    expect(createdLink(created)?.externalConversationId).toBe(conversation?.data.id)
  })
})

describe('sendAsUser external email admission', () => {
  beforeEach(() => {
    mockFindOne.mockReset()
    enqueue.mockClear()
  })

  it('refuses a connected chat channel before composing or enqueuing email', async () => {
    const { container, commandBus, created } = makeContainer()
    primeStore({
      channels: [{ ...channel, providerKey: 'discord', channelType: 'chat' }],
      conversations: [],
      mappings: [],
      links: [],
    })

    const result = await sendAsUser(container, actor, input)

    expect(result).toEqual({
      ok: false,
      status: 422,
      error: 'Select an email channel to send this message.',
      fieldErrors: { userChannelId: 'Select an email channel to send this message.' },
    })
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(created).toHaveLength(0)
    expect(enqueue).not.toHaveBeenCalled()
  })

  it.each([256, 500])('preserves a %i-character subject through compose validation without inventing a recipient name', async (length) => {
    const { container, commandBus, created } = makeContainer()
    primeStore({ channels: [channel], conversations: [], mappings: [], links: [] })
    const subject = 'S'.repeat(length)
    commandBus.execute.mockImplementationOnce(async (...args: unknown[]) => {
      const execution = args[1] as { input: unknown }
      const parsed = composeMessageSchema.parse(execution.input)
      expect(parsed.subject).toBe(subject)
      expect(parsed.externalName).toBeUndefined()
      return { result: { id: 'msg-reply', threadId: THREAD } }
    })

    const result = await sendAsUser(container, actor, { ...input, subject })

    expect(result).toMatchObject({ ok: true, messageId: 'msg-reply' })
    expect(created.find((row) => row.entity === ExternalConversation)?.data.subject).toBe(subject)
    expect(createdLink(created)?.channelMetadata).toMatchObject({ subject })
    expect(enqueue).toHaveBeenCalledTimes(1)
  })

  it('carries all to/cc/bcc recipients into the existing compose boundary', async () => {
    const { container, commandBus } = makeContainer()
    primeStore({ channels: [channel], conversations: [], mappings: [], links: [] })
    await sendAsUser(container, actor, { ...input, cc: ['copy@example.com'], bcc: ['hidden@example.com'] })
    expect(commandBus.execute.mock.calls[0]).toEqual([
      'messages.messages.compose',
      expect.objectContaining({ input: expect.objectContaining({
        sendViaEmail: false,
        externalEmailRecipients: ['client@example.com', 'copy@example.com', 'hidden@example.com'],
      }) }),
    ])
    expect(commandBus.execute).toHaveBeenCalledTimes(1)
  })

  it('preserves budget429 and Retry-After before channel rows or delivery jobs exist', async () => {
    const { container, created, commandBus } = makeContainer()
    primeStore({ channels: [channel], conversations: [], mappings: [], links: [] })
    const error = Object.assign(new CrudHttpError(429, { error: 'Budget exhausted' }), {
      headers: new Headers({ 'Retry-After': '60' }),
    })
    commandBus.execute.mockRejectedValueOnce(error)
    const result = await sendAsUser(container, actor, input)
    expect(result).toMatchObject({ ok: false, status: 429, error: 'Budget exhausted', headers: { 'retry-after': '60' } })
    expect(created).toHaveLength(0)
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('rejects an HTML body over the send-as-user cap before looking up channels or running htmlToText', async () => {
    const { container, commandBus } = makeContainer()
    const result = await sendAsUser(container, actor, {
      ...input,
      body: { html: '<'.repeat(MAX_SEND_AS_USER_HTML_BODY_CHARS + 1) },
    })

    expect(result).toMatchObject({
      ok: false,
      status: 422,
      fieldErrors: { body: expect.any(String) },
    })
    expect(mockFindOne).not.toHaveBeenCalled()
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('rejects a plain body over the send-as-user cap before looking up channels', async () => {
    const { container, commandBus } = makeContainer()
    const result = await sendAsUser(container, actor, {
      ...input,
      body: { plain: 'a'.repeat(MAX_SEND_AS_USER_PLAIN_BODY_CHARS + 1) },
    })

    expect(result).toMatchObject({
      ok: false,
      status: 422,
      fieldErrors: { body: expect.any(String) },
    })
    expect(mockFindOne).not.toHaveBeenCalled()
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('rejects HTML whose extracted plaintext exceeds the 50,000-char message cap with 422 instead of failing in compose', async () => {
    const { container, commandBus } = makeContainer()
    primeStore({ channels: [channel], conversations: [], mappings: [], links: [] })
    const polishT = createTranslator(polish)
    ;(resolveTranslations as jest.Mock).mockResolvedValueOnce({ t: polishT })

    const result = await sendAsUser(container, actor, {
      ...input,
      body: { html: '<'.repeat(MAX_SEND_AS_USER_PLAIN_BODY_CHARS + 10_000) },
    })

    expect(result).toEqual({
      ok: false,
      status: 422,
      error: 'Treść wiadomości przekracza maksymalną długość 50000 znaków.',
      fieldErrors: {
        body: 'Treść wiadomości przekracza maksymalną długość 50000 znaków.',
      },
    })
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('accepts HTML at the exact 100,000-char cap when its converted plaintext stays within 50,000 chars', async () => {
    const { container, commandBus } = makeContainer()
    primeStore({ channels: [channel], conversations: [], mappings: [], links: [] })
    const fillerTag = '<b></b>'
    const padding = fillerTag.repeat(Math.floor((MAX_SEND_AS_USER_HTML_BODY_CHARS - 20) / fillerTag.length))
    const htmlAtCap = `${padding}<p>ok</p>`.padEnd(MAX_SEND_AS_USER_HTML_BODY_CHARS, ' ')

    const result = await sendAsUser(container, actor, {
      ...input,
      body: { html: htmlAtCap },
    })

    expect(result).toMatchObject({ ok: true })
    expect(commandBus.execute).toHaveBeenCalledTimes(1)
  })
})
