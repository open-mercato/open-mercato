jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import { MetadataError } from '@mikro-orm/core'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerInteraction } from '../../data/entities'
import {
  buildEmailThreadSummaryPrompt,
  computeMessageSetDigest,
  EMAIL_THREAD_SUMMARY_WINDOW_SIZE,
} from '../emailThreadSummary'
import {
  buildThreadMessageDtos,
  loadEmailThreadWindowMessages,
  resolveEmailThreadMembership,
  type EmailThreadMessageEntry,
  type EmailThreadMessageReader,
  type EmailThreadWindowEntry,
  type ResolveEmailThreadMembershipOptions,
} from '../personEmailThreads'
import { buildEmailVisibilityMikroFilter } from '../visibilityFilter'

const mockFindWithDecryption = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>
const mockFindOneWithDecryption = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>

const tenantId = 'tenant-1'
const organizationId = 'org-1'
const personEntityId = 'person-entity-1'
const anchorLinkId = 'link-anchor'
const anchorMessageId = 'message-anchor'
const em = { marker: 'entity-manager' } as unknown as EntityManager

type Row = Record<string, unknown>
type LinkRow = { id: string; messageId: string | null } & Row
type InteractionRow = {
  id: string
  externalMessageId: string | null
  occurredAt: Date | null
  authorUserId: string | null
}
type ThreadMessage = { id: string; updatedAt: string | null }
type RecordedRead = { entity: unknown; where: Row; options: Row | undefined; scope: unknown }

function position(index: number): string {
  return String(index).padStart(3, '0')
}

function buildThread(count: number): { messages: ThreadMessage[]; links: LinkRow[]; interactions: InteractionRow[] } {
  const messages: ThreadMessage[] = []
  const links: LinkRow[] = []
  const interactions: InteractionRow[] = []
  for (let index = 1; index <= count; index += 1) {
    const suffix = position(index)
    messages.push({ id: `message-${suffix}`, updatedAt: `2026-12-01T00:00:00.${suffix}Z` })
    links.push({ id: `link-${suffix}`, messageId: `message-${suffix}` })
    interactions.push({
      id: `interaction-${suffix}`,
      externalMessageId: `link-${suffix}`,
      occurredAt: new Date(`2026-12-01T00:00:00.${suffix}Z`),
      authorUserId: 'user-ada',
    })
  }
  return { messages, links, interactions }
}

function inList(where: Row, field: string): unknown[] | null {
  const condition = where[field]
  if (typeof condition !== 'object' || condition === null) return null
  const values: unknown = Reflect.get(condition, '$in')
  return Array.isArray(values) ? values : null
}

function mockReads(fixture: {
  anchorLink?: LinkRow | null
  links?: LinkRow[]
  interactions?: InteractionRow[]
  messages?: Row[]
}): void {
  const anchorLink = fixture.anchorLink === undefined ? { id: anchorLinkId, messageId: anchorMessageId } : fixture.anchorLink
  mockFindOneWithDecryption.mockImplementation(async () => anchorLink as never)
  mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, rawWhere: unknown) => {
    const where = rawWhere as Row
    if (entity === 'MessageChannelLink') {
      const byId = inList(where, 'id')
      const byMessageId = inList(where, 'messageId')
      return (fixture.links ?? []).filter((link) =>
        byId ? byId.includes(link.id) : (byMessageId ?? []).includes(link.messageId),
      ) as never
    }
    if (entity === CustomerInteraction) {
      const linkIds = inList(where, 'externalMessageId') ?? []
      return (fixture.interactions ?? []).filter((interaction) =>
        linkIds.includes(interaction.externalMessageId),
      ) as never
    }
    if (entity === 'Message') {
      const ids = inList(where, 'id') ?? []
      return (fixture.messages ?? []).filter((message) => ids.includes(message.id)) as never
    }
    throw new Error(`[internal] unexpected read of ${String(entity)}`)
  })
}

function readsOf(entity: unknown): RecordedRead[] {
  return mockFindWithDecryption.mock.calls
    .filter((call) => call[1] === entity)
    .map((call) => ({
      entity: call[1],
      where: call[2] as Row,
      options: call[3] as Row | undefined,
      scope: call[4],
    }))
}

function buildReader(messages: ThreadMessage[] | null, threadKey = 'thread-1') {
  const listThreadMessageIds = jest.fn<
    ReturnType<EmailThreadMessageReader['listThreadMessageIds']>,
    Parameters<EmailThreadMessageReader['listThreadMessageIds']>
  >(async () => (messages ? { threadKey, messages } : null))
  const reader: EmailThreadMessageReader = { listThreadMessageIds }
  return { reader, listThreadMessageIds }
}

function buildOptions(overrides: Partial<ResolveEmailThreadMembershipOptions> = {}) {
  const filterReadableInteractionIds = jest.fn(async (ids: readonly string[]) => [...ids])
  const options: ResolveEmailThreadMembershipOptions = {
    anchor: { entityId: personEntityId, externalMessageId: anchorLinkId },
    tenantId,
    organizationId,
    viewerUserId: 'user-ada',
    threadReader: buildReader([]).reader,
    filterReadableInteractionIds,
    windowSize: EMAIL_THREAD_SUMMARY_WINDOW_SIZE,
    ...overrides,
  }
  return { options, filterReadableInteractionIds }
}

async function resolveWindow(overrides: Partial<ResolveEmailThreadMembershipOptions>): Promise<EmailThreadWindowEntry[]> {
  const membership = await resolveEmailThreadMembership(em, buildOptions(overrides).options)
  if (!membership.ok) throw new Error(`[internal] expected a window, got ${membership.reason}`)
  return membership.window
}

beforeEach(() => {
  mockFindWithDecryption.mockReset()
  mockFindOneWithDecryption.mockReset()
})

describe('resolveEmailThreadMembership', () => {
  describe('refusals', () => {
    it('is unavailable, with no read at all, when the messages thread reader is not registered', async () => {
      mockReads({})
      const { options } = buildOptions({ threadReader: null })

      await expect(resolveEmailThreadMembership(em, options)).resolves.toEqual({ ok: false, reason: 'unavailable' })

      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
      expect(mockFindWithDecryption).not.toHaveBeenCalled()
    })

    it('is not found when the anchor link does not exist in scope', async () => {
      mockReads({ anchorLink: null })
      const { reader, listThreadMessageIds } = buildReader(buildThread(3).messages)
      const { options } = buildOptions({ threadReader: reader })

      await expect(resolveEmailThreadMembership(em, options)).resolves.toEqual({ ok: false, reason: 'not_found' })

      expect(listThreadMessageIds).not.toHaveBeenCalled()
      expect(mockFindWithDecryption).not.toHaveBeenCalled()
    })

    it('is not found when the anchor link points at no message', async () => {
      mockReads({ anchorLink: { id: anchorLinkId, messageId: null } })
      const { reader, listThreadMessageIds } = buildReader(buildThread(3).messages)
      const { options } = buildOptions({ threadReader: reader })

      await expect(resolveEmailThreadMembership(em, options)).resolves.toEqual({ ok: false, reason: 'not_found' })
      expect(listThreadMessageIds).not.toHaveBeenCalled()
    })

    it('is not found when the thread reader does not know the message in this scope', async () => {
      mockReads({})
      const { reader, listThreadMessageIds } = buildReader(null)
      const { options } = buildOptions({ threadReader: reader })

      await expect(resolveEmailThreadMembership(em, options)).resolves.toEqual({ ok: false, reason: 'not_found' })

      expect(listThreadMessageIds).toHaveBeenCalledTimes(1)
      expect(mockFindWithDecryption).not.toHaveBeenCalled()
    })

    it('is unavailable when the channel link entity is not registered', async () => {
      mockFindOneWithDecryption.mockRejectedValue(MetadataError.missingMetadata('MessageChannelLink'))
      const { reader, listThreadMessageIds } = buildReader(buildThread(3).messages)
      const { options } = buildOptions({ threadReader: reader })

      await expect(resolveEmailThreadMembership(em, options)).resolves.toEqual({ ok: false, reason: 'unavailable' })
      expect(listThreadMessageIds).not.toHaveBeenCalled()
    })

    it('lets any other failure of the anchor link read surface', async () => {
      mockFindOneWithDecryption.mockRejectedValue(new Error('[internal] connection reset'))
      const { options } = buildOptions({ threadReader: buildReader(buildThread(3).messages).reader })

      await expect(resolveEmailThreadMembership(em, options)).rejects.toThrow('[internal] connection reset')
    })
  })

  describe('anchor and thread lookup', () => {
    it('reads the anchor link by id in tenant and organization, ids only', async () => {
      const thread = buildThread(2)
      mockReads(thread)
      await resolveWindow({ threadReader: buildReader(thread.messages).reader })

      expect(mockFindOneWithDecryption).toHaveBeenCalledTimes(1)
      const [passedEm, entity, where, options, scope] = mockFindOneWithDecryption.mock.calls[0]
      expect(passedEm).toBe(em)
      expect(entity).toBe('MessageChannelLink')
      expect(where).toEqual({ id: anchorLinkId, tenantId, organizationId })
      expect(options).toEqual({ fields: ['id', 'messageId'], disableIdentityMap: true })
      expect(scope).toEqual({ tenantId, organizationId })
    })

    it('asks the thread reader for the anchor message thread, capped at 200 messages', async () => {
      const thread = buildThread(2)
      mockReads(thread)
      const { reader, listThreadMessageIds } = buildReader(thread.messages)

      await resolveWindow({ threadReader: reader })

      expect(listThreadMessageIds).toHaveBeenCalledTimes(1)
      expect(listThreadMessageIds).toHaveBeenCalledWith({ tenantId, organizationId }, anchorMessageId, { limit: 200 })
    })

    it('returns the thread key the reader answered', async () => {
      const thread = buildThread(1)
      mockReads(thread)
      const { options } = buildOptions({ threadReader: buildReader(thread.messages, 'thread-root-42').reader })

      await expect(resolveEmailThreadMembership(em, options)).resolves.toMatchObject({
        ok: true,
        threadKey: 'thread-root-42',
      })
    })

    it('answers an empty window for a thread with no message, without further reads', async () => {
      mockReads({})
      const { options, filterReadableInteractionIds } = buildOptions({ threadReader: buildReader([]).reader })

      await expect(resolveEmailThreadMembership(em, options)).resolves.toEqual({
        ok: true,
        threadKey: 'thread-1',
        window: [],
      })
      expect(mockFindWithDecryption).not.toHaveBeenCalled()
      expect(filterReadableInteractionIds).not.toHaveBeenCalled()
    })
  })

  describe('window', () => {
    it('is the first 12 readable messages in reader order, each with its version, link and author', async () => {
      const thread = buildThread(20)
      mockReads(thread)

      const window = await resolveWindow({ threadReader: buildReader(thread.messages).reader })

      expect(window).toHaveLength(12)
      expect(window.map((entry) => entry.messageId)).toEqual(thread.messages.slice(0, 12).map((message) => message.id))
      expect(window[0]).toEqual({
        messageId: 'message-001',
        updatedAt: '2026-12-01T00:00:00.001Z',
        linkId: 'link-001',
        authorUserId: 'user-ada',
        occurredAt: new Date('2026-12-01T00:00:00.001Z'),
      })
    })

    it('keeps reader order even when the database returns rows in another order', async () => {
      const thread = buildThread(6)
      mockReads({ links: [...thread.links].reverse(), interactions: [...thread.interactions].reverse() })

      const window = await resolveWindow({ threadReader: buildReader(thread.messages).reader })

      expect(window.map((entry) => entry.messageId)).toEqual(thread.messages.map((message) => message.id))
    })

    it('returns every readable message when the thread has fewer than 12', async () => {
      const thread = buildThread(5)
      mockReads(thread)
      const window = await resolveWindow({ threadReader: buildReader(thread.messages).reader })
      expect(window).toHaveLength(5)
    })

    it('honours the window size it is given', async () => {
      const thread = buildThread(10)
      mockReads(thread)
      const window = await resolveWindow({ threadReader: buildReader(thread.messages).reader, windowSize: 3 })
      expect(window.map((entry) => entry.messageId)).toEqual(['message-001', 'message-002', 'message-003'])
    })

    it('stops walking the thread once the window is full', async () => {
      const thread = buildThread(120)
      mockReads(thread)
      const { options, filterReadableInteractionIds } = buildOptions({
        threadReader: buildReader(thread.messages).reader,
      })

      const membership = await resolveEmailThreadMembership(em, options)

      expect(membership.ok && membership.window).toHaveLength(12)
      const linkReads = readsOf('MessageChannelLink')
      expect(linkReads).toHaveLength(1)
      expect(inList(linkReads[0].where, 'messageId')).toEqual(thread.messages.slice(0, 50).map((message) => message.id))
      expect(readsOf(CustomerInteraction)).toHaveLength(1)
      expect(filterReadableInteractionIds).toHaveBeenCalledTimes(1)
    })

    it('walks further chunks of 50 only until 12 readable messages are found', async () => {
      const thread = buildThread(120)
      const readablePositions = new Set([3, 17, 28, 44, 50, 51, 52, 60, 61, 70, 80, 90, 95, 99, 110])
      const interactions = thread.interactions.filter((_interaction, index) => readablePositions.has(index + 1))
      mockReads({ links: thread.links, interactions })

      const window = await resolveWindow({ threadReader: buildReader(thread.messages).reader })

      expect(window.map((entry) => entry.messageId)).toEqual(
        [3, 17, 28, 44, 50, 51, 52, 60, 61, 70, 80, 90].map((index) => `message-${position(index)}`),
      )
      const linkReads = readsOf('MessageChannelLink')
      expect(linkReads).toHaveLength(2)
      expect(inList(linkReads[1].where, 'messageId')).toEqual(
        thread.messages.slice(50, 100).map((message) => message.id),
      )
    })

    it('walks the whole thread when it never fills the window', async () => {
      const thread = buildThread(120)
      const interactions = thread.interactions.filter((_interaction, index) => index % 40 === 0)
      mockReads({ links: thread.links, interactions })

      const window = await resolveWindow({ threadReader: buildReader(thread.messages).reader })

      expect(window.map((entry) => entry.messageId)).toEqual(['message-001', 'message-041', 'message-081'])
      expect(readsOf('MessageChannelLink').map((read) => inList(read.where, 'messageId')?.length)).toEqual([50, 50, 20])
    })

    it('leaves out messages that are not anchored to this record', async () => {
      const thread = buildThread(4)
      const interactions = thread.interactions.filter((interaction) => interaction.id !== 'interaction-002')
      mockReads({ links: thread.links, interactions })

      const window = await resolveWindow({ threadReader: buildReader(thread.messages).reader })

      expect(window.map((entry) => entry.messageId)).toEqual(['message-001', 'message-003', 'message-004'])
    })

    it('leaves out messages that have no channel link', async () => {
      const thread = buildThread(3)
      const links = thread.links.filter((link) => link.id !== 'link-002')
      mockReads({ links, interactions: thread.interactions })

      const window = await resolveWindow({ threadReader: buildReader(thread.messages).reader })

      expect(window.map((entry) => entry.messageId)).toEqual(['message-001', 'message-003'])
    })

    it('skips the record guard for a chunk with no visible interaction', async () => {
      const thread = buildThread(3)
      mockReads({ links: thread.links, interactions: [] })
      const { options, filterReadableInteractionIds } = buildOptions({
        threadReader: buildReader(thread.messages).reader,
      })

      await expect(resolveEmailThreadMembership(em, options)).resolves.toMatchObject({ ok: true, window: [] })
      expect(filterReadableInteractionIds).not.toHaveBeenCalled()
    })

    it('carries a null message version through to the window', async () => {
      const thread = buildThread(1)
      mockReads(thread)
      const window = await resolveWindow({
        threadReader: buildReader([{ id: 'message-001', updatedAt: null }]).reader,
      })
      expect(window[0].updatedAt).toBeNull()
    })
  })

  describe('"send separately" duplicates', () => {
    const messages: ThreadMessage[] = [{ id: 'message-001', updatedAt: '2026-12-02T00:00:00.000Z' }]
    const links: LinkRow[] = [
      { id: 'link-c', messageId: 'message-001' },
      { id: 'link-a', messageId: 'message-001' },
      { id: 'link-b', messageId: 'message-001' },
    ]
    const interactions: InteractionRow[] = [
      { id: 'interaction-c', externalMessageId: 'link-c', occurredAt: new Date('2026-12-02T00:00:03.000Z'), authorUserId: 'user-cid' },
      { id: 'interaction-a', externalMessageId: 'link-a', occurredAt: new Date('2026-12-02T00:00:01.000Z'), authorUserId: 'user-ada' },
      { id: 'interaction-b', externalMessageId: 'link-b', occurredAt: new Date('2026-12-02T00:00:02.000Z'), authorUserId: 'user-ben' },
    ]

    it('collapse to one window entry per message, fed by the lowest link id', async () => {
      mockReads({ links, interactions })

      const window = await resolveWindow({ threadReader: buildReader(messages).reader })

      expect(window).toEqual([
        {
          messageId: 'message-001',
          updatedAt: '2026-12-02T00:00:00.000Z',
          linkId: 'link-a',
          authorUserId: 'user-ada',
          occurredAt: new Date('2026-12-02T00:00:01.000Z'),
        },
      ])
    })

    it('choose the same link whatever order the rows come back in', async () => {
      mockReads({ links: [...links].reverse(), interactions: [...interactions].reverse() })
      const window = await resolveWindow({ threadReader: buildReader(messages).reader })
      expect(window.map((entry) => entry.linkId)).toEqual(['link-a'])
    })

    it('fall back to the lowest link the viewer can read', async () => {
      mockReads({ links, interactions })
      const window = await resolveWindow({
        threadReader: buildReader(messages).reader,
        filterReadableInteractionIds: async (ids) => ids.filter((id) => id !== 'interaction-a'),
      })
      expect(window).toHaveLength(1)
      expect(window[0]).toMatchObject({ linkId: 'link-b', authorUserId: 'user-ben' })
    })

    it('count once toward the window size', async () => {
      const thread = buildThread(13)
      const duplicateLinks: LinkRow[] = [{ id: 'link-001-copy', messageId: 'message-001' }]
      const duplicateInteractions: InteractionRow[] = [
        { id: 'interaction-001-copy', externalMessageId: 'link-001-copy', occurredAt: null, authorUserId: 'user-ada' },
      ]
      mockReads({
        links: [...thread.links, ...duplicateLinks],
        interactions: [...thread.interactions, ...duplicateInteractions],
      })

      const window = await resolveWindow({ threadReader: buildReader(thread.messages).reader })

      expect(window.map((entry) => entry.messageId)).toEqual(thread.messages.slice(0, 12).map((message) => message.id))
      expect(window[0].linkId).toBe('link-001')
    })

    it('batch the interaction lookup at 500 link ids for a message with thousands of recipients', async () => {
      const recipientLinks: LinkRow[] = Array.from({ length: 1200 }, (_unused, index) => ({
        id: `link-${String(index + 1).padStart(4, '0')}`,
        messageId: 'message-001',
      }))
      const recipientInteractions: InteractionRow[] = [
        { id: 'interaction-0900', externalMessageId: 'link-0900', occurredAt: null, authorUserId: 'user-ada' },
        { id: 'interaction-0007', externalMessageId: 'link-0007', occurredAt: null, authorUserId: 'user-ada' },
      ]
      mockReads({ links: recipientLinks, interactions: recipientInteractions })
      const { options, filterReadableInteractionIds } = buildOptions({ threadReader: buildReader(messages).reader })

      const membership = await resolveEmailThreadMembership(em, options)

      expect(readsOf(CustomerInteraction).map((read) => inList(read.where, 'externalMessageId')?.length)).toEqual([
        500, 500, 200,
      ])
      expect(filterReadableInteractionIds).toHaveBeenCalledTimes(1)
      expect(filterReadableInteractionIds).toHaveBeenCalledWith(['interaction-0007', 'interaction-0900'])
      expect(membership.ok && membership.window.map((entry) => entry.linkId)).toEqual(['link-0007'])
    })
  })

  describe('record-level read guard', () => {
    it('receives the ids of the visible interactions of the chunk', async () => {
      const thread = buildThread(3)
      mockReads(thread)
      const { options, filterReadableInteractionIds } = buildOptions({
        threadReader: buildReader(thread.messages).reader,
      })

      await resolveEmailThreadMembership(em, options)

      expect(filterReadableInteractionIds).toHaveBeenCalledTimes(1)
      expect(filterReadableInteractionIds).toHaveBeenCalledWith(['interaction-001', 'interaction-002', 'interaction-003'])
    })

    it('removes a message from the window, which changes the message set digest', async () => {
      const thread = buildThread(5)
      mockReads(thread)
      const reader = buildReader(thread.messages).reader

      const unrestricted = await resolveWindow({ threadReader: reader })
      const restricted = await resolveWindow({
        threadReader: reader,
        filterReadableInteractionIds: async (ids) => ids.filter((id) => id !== 'interaction-002'),
      })

      expect(unrestricted.map((entry) => entry.messageId)).toContain('message-002')
      expect(restricted.map((entry) => entry.messageId)).toEqual([
        'message-001',
        'message-003',
        'message-004',
        'message-005',
      ])
      expect(computeMessageSetDigest(restricted)).not.toBe(computeMessageSetDigest(unrestricted))
    })

    it('lets the next older message take the freed slot of a full window', async () => {
      const thread = buildThread(20)
      mockReads(thread)
      const reader = buildReader(thread.messages).reader

      const unrestricted = await resolveWindow({ threadReader: reader })
      const restricted = await resolveWindow({
        threadReader: reader,
        filterReadableInteractionIds: async (ids) => ids.filter((id) => id !== 'interaction-004'),
      })

      expect(restricted).toHaveLength(12)
      expect(restricted.map((entry) => entry.messageId)).not.toContain('message-004')
      expect(restricted[11].messageId).toBe('message-013')
      expect(computeMessageSetDigest(restricted)).not.toBe(computeMessageSetDigest(unrestricted))
    })

    it('gives two viewers with the same readable set the same hash', async () => {
      const thread = buildThread(6)
      mockReads(thread)
      const reader = buildReader(thread.messages).reader

      const forAda = await resolveWindow({ threadReader: reader, viewerUserId: 'user-ada' })
      const forBen = await resolveWindow({ threadReader: reader, viewerUserId: 'user-ben' })

      expect(computeMessageSetDigest(forBen)).toBe(computeMessageSetDigest(forAda))
    })

    it('answers an empty window when the guard denies everything', async () => {
      const thread = buildThread(4)
      mockReads(thread)
      const window = await resolveWindow({
        threadReader: buildReader(thread.messages).reader,
        filterReadableInteractionIds: async () => [],
      })
      expect(window).toEqual([])
    })
  })

  describe('queries', () => {
    const sharedConversations = [{ personEntityId, ownerUserId: 'user-ben' }]
    const sharedChannelIds = ['channel-shared-1']

    it('reads the thread links by message id in tenant and organization', async () => {
      const thread = buildThread(3)
      mockReads(thread)
      await resolveWindow({ threadReader: buildReader(thread.messages).reader })

      const [linkRead] = readsOf('MessageChannelLink')
      expect(linkRead.where).toEqual({
        messageId: { $in: ['message-001', 'message-002', 'message-003'] },
        tenantId,
        organizationId,
      })
      expect(linkRead.scope).toEqual({ tenantId, organizationId })
    })

    it('reads only email interactions of the anchor record that the viewer may see', async () => {
      const thread = buildThread(3)
      mockReads(thread)
      await resolveWindow({
        threadReader: buildReader(thread.messages).reader,
        sharedConversations,
        sharedChannelIds,
      })

      const interactionReads = readsOf(CustomerInteraction)
      expect(interactionReads).toHaveLength(1)
      const visibility = buildEmailVisibilityMikroFilter({
        currentUserId: 'user-ada',
        userFeatures: undefined,
        sharedConversations,
        sharedChannelIds,
      })
      expect(Object.keys(visibility)).toEqual(['$or'])
      expect(interactionReads[0].where).toEqual({
        entity: personEntityId,
        interactionType: 'email',
        deletedAt: null,
        tenantId,
        organizationId,
        externalMessageId: { $in: ['link-001', 'link-002', 'link-003'] },
        $or: visibility.$or,
      })
      expect(interactionReads[0].scope).toEqual({ tenantId, organizationId })
    })

    it('carries the whole visibility predicate as one $or, with the owner, share and shared-mailbox arms', async () => {
      const thread = buildThread(1)
      mockReads(thread)
      await resolveWindow({
        threadReader: buildReader(thread.messages).reader,
        sharedConversations,
        sharedChannelIds,
      })

      const where = readsOf(CustomerInteraction)[0].where
      expect(Object.keys(where).filter((key) => key.startsWith('$'))).toEqual(['$or'])
      expect(where.$or).toEqual([
        { interactionType: { $ne: 'email' } },
        { visibility: null },
        { visibility: { $ne: 'private' } },
        { authorUserId: 'user-ada' },
        { entity: personEntityId, authorUserId: 'user-ben' },
        { channelId: { $in: ['channel-shared-1'] } },
      ])
    })

    it('stays owner-only and fail-closed for a viewer without shares or an identity', async () => {
      const thread = buildThread(1)
      mockReads(thread)
      await resolveWindow({ threadReader: buildReader(thread.messages).reader, viewerUserId: null })

      expect(readsOf(CustomerInteraction)[0].where.$or).toEqual([
        { interactionType: { $ne: 'email' } },
        { visibility: null },
        { visibility: { $ne: 'private' } },
      ])
    })

    it('answers too_large instead of reading an unbounded number of links for one chunk of the thread', async () => {
      const thread = buildThread(3)
      const extraLinks = Array.from({ length: 2001 }, (_unused, index) => ({
        id: `bulk-link-${index}`,
        messageId: thread.messages[0].id,
      }))
      mockReads({ links: [...thread.links, ...extraLinks], interactions: thread.interactions })
      const { options } = buildOptions({ threadReader: buildReader(thread.messages).reader })

      await expect(resolveEmailThreadMembership(em, options)).resolves.toEqual({ ok: false, reason: 'too_large' })
      expect(readsOf(CustomerInteraction)).toHaveLength(0)
    })

    it('requests id projections only, so no email content is decrypted on the cache-hit path', async () => {
      const thread = buildThread(60)
      const interactions = thread.interactions.filter((_interaction, index) => index % 10 === 0)
      mockReads({ links: thread.links, interactions })
      await resolveWindow({ threadReader: buildReader(thread.messages).reader })

      const linkReads = readsOf('MessageChannelLink')
      const interactionReads = readsOf(CustomerInteraction)
      expect(linkReads).toHaveLength(2)
      expect(interactionReads).toHaveLength(2)
      for (const read of linkReads) {
        expect(read.options).toEqual({ fields: ['id', 'messageId'], limit: 2001, disableIdentityMap: true })
      }
      for (const read of interactionReads) {
        expect(read.options).toEqual({
          fields: ['id', 'externalMessageId', 'occurredAt', 'authorUserId'],
          disableIdentityMap: true,
        })
      }
      expect(readsOf('Message')).toHaveLength(0)
      expect(mockFindWithDecryption).toHaveBeenCalledTimes(4)
      const requestedFields = mockFindWithDecryption.mock.calls.flatMap((call) => {
        const fields: unknown = Reflect.get((call[3] ?? {}) as object, 'fields')
        return Array.isArray(fields) ? fields : ['<every column>']
      })
      expect(new Set(requestedFields)).toEqual(
        new Set(['id', 'messageId', 'externalMessageId', 'occurredAt', 'authorUserId']),
      )
    })
  })
})

const contentLinks: LinkRow[] = [
  {
    id: 'link-001',
    messageId: 'message-001',
    direction: 'outbound',
    providerKey: 'gmail',
    channelPayload: { text: 'Ben: attached is the revised offer.' },
    channelMetadata: { to: ['alice@client.example'], subject: 'Re: Offer' },
  },
  {
    id: 'link-002',
    messageId: 'message-002',
    direction: 'inbound',
    providerKey: 'gmail',
    channelPayload: {
      from: [{ address: 'alice@client.example', name: 'Alice Client' }],
      to: ['ada@org.example'],
      subject: 'Re: Offer',
      text: 'Alice: can you lower the price?',
    },
    channelMetadata: {},
  },
  {
    id: 'link-003',
    messageId: 'message-003',
    direction: 'outbound',
    providerKey: 'gmail',
    channelPayload: { text: 'Ada: here is our offer.' },
    channelMetadata: { to: ['alice@client.example'], subject: 'Offer' },
  },
]

const contentMessages: Row[] = [
  { id: 'message-001', threadId: 'thread-1', subject: 'Re: Offer', body: 'unused', sentAt: '2026-12-03T10:00:00.000Z' },
  { id: 'message-002', threadId: 'thread-1', subject: 'Re: Offer', body: 'unused', sentAt: '2026-12-02T10:00:00.000Z' },
  { id: 'message-003', threadId: 'thread-1', subject: 'Offer', body: 'unused', sentAt: '2026-12-01T10:00:00.000Z' },
]

const contentWindow: EmailThreadWindowEntry[] = [
  { messageId: 'message-001', updatedAt: '2026-12-03T10:00:00.000Z', linkId: 'link-001', authorUserId: 'user-ben', occurredAt: null },
  { messageId: 'message-002', updatedAt: '2026-12-02T10:00:00.000Z', linkId: 'link-002', authorUserId: 'user-ada', occurredAt: null },
  { messageId: 'message-003', updatedAt: '2026-12-01T10:00:00.000Z', linkId: 'link-003', authorUserId: 'user-ada', occurredAt: null },
]

function toPrompt(entries: EmailThreadMessageEntry[]): string {
  const result = buildEmailThreadSummaryPrompt({
    messages: entries.map((entry) => ({
      direction: entry.message.direction,
      fromName: entry.message.fromName,
      fromEmail: entry.message.fromEmail,
      authorUserId: entry.authorUserId,
      subject: entry.message.subject,
      bodyText: entry.message.bodyText,
      sentAt: entry.message.sentAt,
    })),
    staffUserIdByEmail: new Map(),
    locale: 'en',
  })
  if (result.empty) throw new Error('[internal] expected a non-empty prompt')
  return result.prompt
}

describe('loadEmailThreadWindowMessages', () => {
  it('runs no query for an empty window', async () => {
    mockReads({})
    await expect(
      loadEmailThreadWindowMessages(em, { window: [], tenantId, organizationId }),
    ).resolves.toEqual([])
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('loads the chosen links and their messages in tenant and organization', async () => {
    mockReads({ links: contentLinks, messages: contentMessages })

    await loadEmailThreadWindowMessages(em, { window: contentWindow, tenantId, organizationId })

    expect(mockFindWithDecryption).toHaveBeenCalledTimes(2)
    const [linkRead] = readsOf('MessageChannelLink')
    const [messageRead] = readsOf('Message')
    expect(linkRead.where).toEqual({
      id: { $in: ['link-001', 'link-002', 'link-003'] },
      tenantId,
      organizationId,
    })
    expect(messageRead.where).toEqual({
      id: { $in: ['message-001', 'message-002', 'message-003'] },
      tenantId,
      organizationId,
    })
    expect(linkRead.scope).toEqual({ tenantId, organizationId })
    expect(messageRead.scope).toEqual({ tenantId, organizationId })
  })

  it('returns one entry per window message, in window order', async () => {
    mockReads({ links: [...contentLinks].reverse(), messages: [...contentMessages].reverse() })

    const entries = await loadEmailThreadWindowMessages(em, { window: contentWindow, tenantId, organizationId })

    expect(entries.map((entry) => entry.message.id)).toEqual(['link-001', 'link-002', 'link-003'])
    expect(entries.map((entry) => entry.message.messageId)).toEqual(['message-001', 'message-002', 'message-003'])
    expect(entries.map((entry) => entry.message.sentAt)).toEqual([
      '2026-12-03T10:00:00.000Z',
      '2026-12-02T10:00:00.000Z',
      '2026-12-01T10:00:00.000Z',
    ])
    expect(entries.map((entry) => entry.threadKey)).toEqual(['thread-1', 'thread-1', 'thread-1'])
  })

  it('carries the author on outbound entries and never on inbound ones', async () => {
    mockReads({ links: contentLinks, messages: contentMessages })

    const entries = await loadEmailThreadWindowMessages(em, { window: contentWindow, tenantId, organizationId })

    expect(entries.map((entry) => [entry.message.direction, entry.authorUserId])).toEqual([
      ['outbound', 'user-ben'],
      ['inbound', null],
      ['outbound', 'user-ada'],
    ])
  })

  it('decrypts the content the prompt needs: sender, subject and body', async () => {
    mockReads({ links: contentLinks, messages: contentMessages })

    const entries = await loadEmailThreadWindowMessages(em, { window: contentWindow, tenantId, organizationId })

    expect(entries[1].message).toMatchObject({
      direction: 'inbound',
      fromName: 'Alice Client',
      fromEmail: 'alice@client.example',
      subject: 'Re: Offer',
      bodyText: 'Alice: can you lower the price?',
    })
    expect(entries[0].message).toMatchObject({
      direction: 'outbound',
      fromEmail: null,
      subject: 'Re: Offer',
      bodyText: 'Ben: attached is the revised offer.',
    })
  })

  it('builds the viewer-relative fields with no viewer and no names', async () => {
    mockReads({ links: contentLinks, messages: contentMessages })

    const entries = await loadEmailThreadWindowMessages(em, { window: contentWindow, tenantId, organizationId })

    for (const entry of entries) {
      expect(entry.message.authoredByViewer).toBe(false)
      expect(entry.message.authorName).toBeNull()
    }
  })

  it('skips a window entry whose link has gone since the window was resolved', async () => {
    mockReads({ links: contentLinks.filter((link) => link.id !== 'link-002'), messages: contentMessages })

    const entries = await loadEmailThreadWindowMessages(em, { window: contentWindow, tenantId, organizationId })

    expect(entries.map((entry) => entry.message.id)).toEqual(['link-001', 'link-003'])
  })

  it('feeds a prompt that numbers the two colleagues by first appearance', async () => {
    mockReads({ links: contentLinks, messages: contentMessages })

    const entries = await loadEmailThreadWindowMessages(em, { window: contentWindow, tenantId, organizationId })

    expect(toPrompt(entries)).toBe(
      [
        'Language: English (en)',
        'Thread subject: Re: Offer',
        'Messages, oldest first:',
        '',
        '[outbound, staff: Team member 1, 2026-12-01T10:00:00.000Z]',
        '> Ada: here is our offer.',
        '',
        '[inbound, external: Alice Client <alice@client.example>, 2026-12-02T10:00:00.000Z]',
        '> Alice: can you lower the price?',
        '',
        '[outbound, staff: Team member 2, 2026-12-03T10:00:00.000Z]',
        '> Ben: attached is the revised offer.',
      ].join('\n'),
    )
  })
})

describe('buildThreadMessageDtos', () => {
  const messageById = new Map(contentMessages.map((message) => [String(message.id), message]))
  const linkContextById = new Map(
    contentWindow.map((entry) => [entry.linkId, { occurredAt: entry.occurredAt, authorUserId: entry.authorUserId }]),
  )

  it('keeps the outbound author viewer-independent while the Emails tab fields follow the viewer', () => {
    const forAda = buildThreadMessageDtos(contentLinks, {
      messageById,
      linkContextById,
      viewerUserId: 'user-ada',
      authorNames: new Map([['user-ben', 'Ben Teammate']]),
    })
    const forBen = buildThreadMessageDtos(contentLinks, {
      messageById,
      linkContextById,
      viewerUserId: 'user-ben',
      authorNames: new Map([['user-ada', 'Ada Owner']]),
    })

    expect(forAda.map((entry) => entry.authorUserId)).toEqual(['user-ben', null, 'user-ada'])
    expect(forBen.map((entry) => entry.authorUserId)).toEqual(['user-ben', null, 'user-ada'])
    expect(forAda.map((entry) => entry.message.authoredByViewer)).toEqual([false, false, true])
    expect(forBen.map((entry) => entry.message.authoredByViewer)).toEqual([true, false, false])
    expect(forAda.map((entry) => entry.message.authorName)).toEqual(['Ben Teammate', null, null])
    expect(forBen.map((entry) => entry.message.authorName)).toEqual([null, null, 'Ada Owner'])
  })

  it('yields a byte-identical summary prompt for two different viewers of the same messages', () => {
    const forAda = buildThreadMessageDtos(contentLinks, {
      messageById,
      linkContextById,
      viewerUserId: 'user-ada',
      authorNames: new Map([['user-ben', 'Ben Teammate']]),
    })
    const forBen = buildThreadMessageDtos(contentLinks, {
      messageById,
      linkContextById,
      viewerUserId: 'user-ben',
      authorNames: new Map([['user-ada', 'Ada Owner']]),
    })
    const forNobody = buildThreadMessageDtos(contentLinks, {
      messageById,
      linkContextById,
      viewerUserId: null,
      authorNames: new Map(),
    })

    const promptForAda = toPrompt(forAda)
    expect(toPrompt(forBen)).toBe(promptForAda)
    expect(toPrompt(forNobody)).toBe(promptForAda)
    expect(promptForAda).not.toContain('Ben Teammate')
    expect(promptForAda).not.toContain('Ada Owner')
    expect(promptForAda).not.toContain('user-ada')
    expect(promptForAda).not.toContain('user-ben')
  })

  it('never attributes an inbound message to the mailbox owner recorded on its interaction', () => {
    const entries = buildThreadMessageDtos([contentLinks[1]], {
      messageById,
      linkContextById,
      viewerUserId: 'user-ada',
      authorNames: new Map(),
    })
    expect(linkContextById.get('link-002')?.authorUserId).toBe('user-ada')
    expect(entries[0].authorUserId).toBeNull()
    expect(entries[0].message.authoredByViewer).toBe(false)
  })

  it('skips a row without a link id', () => {
    const entries = buildThreadMessageDtos([{ messageId: 'message-001', direction: 'outbound' }], {
      messageById,
      linkContextById,
      viewerUserId: null,
      authorNames: new Map(),
    })
    expect(entries).toEqual([])
  })
})
