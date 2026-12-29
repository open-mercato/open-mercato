import { QueryOrder } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Message } from '../../data/entities'

const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

import {
  MESSAGE_THREAD_READER,
  MESSAGE_THREAD_READER_DEFAULT_LIMIT,
  createMessageThreadReader,
} from '../messageThreadReader'

type StoredMessage = {
  id: string
  threadId: string | null
  tenantId: string
  organizationId: string | null
  isDraft: boolean
  status: string
  sentAt: Date | null
  updatedAt: Date
  deletedAt: Date | null
  subject: string
  body: string
}

type FindOptionsShape = {
  fields?: string[]
  orderBy?: Record<string, string>
  limit?: number
  disableIdentityMap?: boolean
}

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '99999999-9999-4999-8999-999999999999'
const organizationId = '22222222-2222-4222-8222-222222222222'
const otherOrganizationId = '33333333-3333-4333-8333-333333333333'
const scope = { tenantId, organizationId }

const rootId = 'aaaaaaaa-0000-4000-8000-000000000001'
const replyOneId = 'aaaaaaaa-0000-4000-8000-000000000002'
const replyTwoId = 'aaaaaaaa-0000-4000-8000-000000000003'
const standaloneId = 'bbbbbbbb-0000-4000-8000-000000000001'

function message(overrides: Partial<StoredMessage> & { id: string }): StoredMessage {
  return {
    threadId: null,
    tenantId,
    organizationId,
    isDraft: false,
    status: 'sent',
    sentAt: new Date('2026-03-01T10:00:00.000Z'),
    updatedAt: new Date('2026-03-01T10:00:05.000Z'),
    deletedAt: null,
    subject: 'encrypted-subject',
    body: 'encrypted-body',
    ...overrides,
  }
}

function matchesCondition(actual: unknown, expected: unknown): boolean {
  if (expected === null) return actual === null || actual === undefined
  if (typeof expected === 'object') {
    const operators = expected as { $nin?: unknown[] }
    if (Array.isArray(operators.$nin)) return !operators.$nin.includes(actual)
    throw new Error('[internal] unsupported filter operator in test store')
  }
  return actual === expected
}

function matchesWhere(row: StoredMessage, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (key === '$or') {
      return (expected as Array<Record<string, unknown>>).some((branch) => matchesWhere(row, branch))
    }
    return matchesCondition((row as Record<string, unknown>)[key], expected)
  })
}

function compareByOrder(left: StoredMessage, right: StoredMessage, orderBy: Record<string, string>): number {
  for (const [key, rawDirection] of Object.entries(orderBy)) {
    const direction = rawDirection.toLowerCase()
    const leftValue = (left as Record<string, unknown>)[key]
    const rightValue = (right as Record<string, unknown>)[key]
    const leftMissing = leftValue === null || leftValue === undefined
    const rightMissing = rightValue === null || rightValue === undefined
    if (leftMissing || rightMissing) {
      if (leftMissing && rightMissing) continue
      const nullsFirst = direction.includes('nulls first')
      return leftMissing === nullsFirst ? -1 : 1
    }
    const leftComparable = leftValue instanceof Date ? leftValue.getTime() : String(leftValue)
    const rightComparable = rightValue instanceof Date ? rightValue.getTime() : String(rightValue)
    if (leftComparable === rightComparable) continue
    const ascending = leftComparable < rightComparable ? -1 : 1
    return direction.startsWith('desc') ? -ascending : ascending
  }
  return 0
}

function project(row: StoredMessage, fields: string[] | undefined): Partial<StoredMessage> {
  if (!fields) return { ...row }
  return Object.fromEntries(fields.map((field) => [field, (row as Record<string, unknown>)[field]]))
}

function harness(rows: StoredMessage[]) {
  mockFindOneWithDecryption.mockImplementation(
    async (_em: unknown, _entity: unknown, where: Record<string, unknown>, options?: FindOptionsShape) => {
      const found = rows.find((row) => matchesWhere(row, where))
      return found ? project(found, options?.fields) : null
    },
  )
  mockFindWithDecryption.mockImplementation(
    async (_em: unknown, _entity: unknown, where: Record<string, unknown>, options?: FindOptionsShape) => {
      const matched = rows.filter((row) => matchesWhere(row, where))
      const ordered = options?.orderBy
        ? [...matched].sort((left, right) => compareByOrder(left, right, options.orderBy ?? {}))
        : matched
      const limited = typeof options?.limit === 'number' ? ordered.slice(0, options.limit) : ordered
      return limited.map((row) => project(row, options?.fields))
    },
  )
  const em = { marker: 'request-em' } as unknown as EntityManager
  return { em, reader: createMessageThreadReader(em) }
}

function threadedRows(): StoredMessage[] {
  return [
    message({
      id: rootId,
      threadId: rootId,
      sentAt: new Date('2026-03-01T10:00:00.000Z'),
      updatedAt: new Date('2026-03-01T10:00:05.000Z'),
    }),
    message({
      id: replyOneId,
      threadId: rootId,
      sentAt: new Date('2026-03-02T10:00:00.000Z'),
      updatedAt: new Date('2026-03-02T10:00:05.000Z'),
    }),
    message({
      id: replyTwoId,
      threadId: rootId,
      sentAt: new Date('2026-03-03T10:00:00.000Z'),
      updatedAt: new Date('2026-03-04T08:30:00.000Z'),
    }),
  ]
}

describe('messageThreadReader', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('exposes the DI key the customers summary route resolves', () => {
    expect(MESSAGE_THREAD_READER).toBe('messageThreadReader')
    expect(MESSAGE_THREAD_READER_DEFAULT_LIMIT).toBe(200)
  })

  it('returns the thread root with its replies, newest first, for an anchor reply', async () => {
    const { reader } = harness(threadedRows())
    await expect(reader.listThreadMessageIds(scope, replyOneId)).resolves.toEqual({
      threadKey: rootId,
      messages: [
        { id: replyTwoId, updatedAt: '2026-03-04T08:30:00.000Z' },
        { id: replyOneId, updatedAt: '2026-03-02T10:00:05.000Z' },
        { id: rootId, updatedAt: '2026-03-01T10:00:05.000Z' },
      ],
    })
  })

  it('returns the same membership when the anchor is the thread root', async () => {
    const { reader } = harness(threadedRows())
    const fromRoot = await reader.listThreadMessageIds(scope, rootId)
    const fromReply = await reader.listThreadMessageIds(scope, replyTwoId)
    expect(fromRoot).toEqual(fromReply)
    expect(fromRoot?.messages.map((entry) => entry.id)).toEqual([replyTwoId, replyOneId, rootId])
  })

  it('uses the message id as the thread key when the message has no thread', async () => {
    const { reader } = harness([...threadedRows(), message({ id: standaloneId, threadId: null })])
    await expect(reader.listThreadMessageIds(scope, standaloneId)).resolves.toEqual({
      threadKey: standaloneId,
      messages: [{ id: standaloneId, updatedAt: '2026-03-01T10:00:05.000Z' }],
    })
  })

  it('keeps a legacy root with a null threadId together with the replies pointing at it', async () => {
    const rows = threadedRows().map((row) => (row.id === rootId ? { ...row, threadId: null } : row))
    const { reader } = harness(rows)
    const fromRoot = await reader.listThreadMessageIds(scope, rootId)
    const fromReply = await reader.listThreadMessageIds(scope, replyOneId)
    expect(fromRoot?.threadKey).toBe(rootId)
    expect(fromRoot?.messages.map((entry) => entry.id)).toEqual([replyTwoId, replyOneId, rootId])
    expect(fromReply).toEqual(fromRoot)
  })

  it('returns null and skips the thread query when the message is not in the tenant scope', async () => {
    const { reader } = harness(threadedRows())
    await expect(
      reader.listThreadMessageIds({ tenantId: otherTenantId, organizationId }, replyOneId),
    ).resolves.toBeNull()
    await expect(reader.listThreadMessageIds(scope, 'cccccccc-0000-4000-8000-000000000001')).resolves.toBeNull()
    expect(mockFindOneWithDecryption).toHaveBeenCalledTimes(2)
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('returns null without querying when the scope has no tenant or the message id is empty', async () => {
    const { reader } = harness(threadedRows())
    await expect(reader.listThreadMessageIds({ tenantId: '', organizationId }, replyOneId)).resolves.toBeNull()
    await expect(reader.listThreadMessageIds(scope, '')).resolves.toBeNull()
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('applies organization scoping to the anchor lookup and to the thread rows', async () => {
    const foreignReplyId = 'aaaaaaaa-0000-4000-8000-000000000009'
    const rows = [
      ...threadedRows(),
      message({
        id: foreignReplyId,
        threadId: rootId,
        organizationId: otherOrganizationId,
        sentAt: new Date('2026-03-05T10:00:00.000Z'),
      }),
    ]
    const { reader } = harness(rows)

    await expect(reader.listThreadMessageIds(scope, foreignReplyId)).resolves.toBeNull()

    const membership = await reader.listThreadMessageIds(scope, rootId)
    expect(membership?.messages.map((entry) => entry.id)).toEqual([replyTwoId, replyOneId, rootId])
    expect(mockFindOneWithDecryption.mock.calls[1][2]).toEqual({ id: rootId, tenantId, organizationId })
    expect(mockFindWithDecryption.mock.calls[0][2]).toMatchObject({ tenantId, organizationId })
  })

  it('omits the organization filter but keeps the tenant filter when the scope has no organization', async () => {
    const foreignReplyId = 'aaaaaaaa-0000-4000-8000-000000000009'
    const rows = [
      ...threadedRows(),
      message({
        id: foreignReplyId,
        threadId: rootId,
        organizationId: otherOrganizationId,
        sentAt: new Date('2026-03-05T10:00:00.000Z'),
      }),
      message({
        id: 'aaaaaaaa-0000-4000-8000-00000000000a',
        threadId: rootId,
        tenantId: otherTenantId,
        sentAt: new Date('2026-03-06T10:00:00.000Z'),
      }),
    ]
    const { reader } = harness(rows)
    const membership = await reader.listThreadMessageIds({ tenantId, organizationId: null }, rootId)

    expect(membership?.messages.map((entry) => entry.id)).toEqual([foreignReplyId, replyTwoId, replyOneId, rootId])
    const anchorWhere = mockFindOneWithDecryption.mock.calls[0][2]
    const threadWhere = mockFindWithDecryption.mock.calls[0][2]
    expect(anchorWhere).toEqual({ id: rootId, tenantId })
    expect(threadWhere).toMatchObject({ tenantId })
    expect(threadWhere).not.toHaveProperty('organizationId')
  })

  it('limits the thread rows to 200 by default and to the requested limit otherwise', async () => {
    const { reader } = harness(threadedRows())

    await reader.listThreadMessageIds(scope, rootId)
    expect(mockFindWithDecryption.mock.calls[0][3]).toMatchObject({ limit: 200 })

    const limited = await reader.listThreadMessageIds(scope, rootId, { limit: 2 })
    expect(mockFindWithDecryption.mock.calls[1][3]).toMatchObject({ limit: 2 })
    expect(limited?.messages.map((entry) => entry.id)).toEqual([replyTwoId, replyOneId])
  })

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])(
    'falls back to the default limit for the unusable limit %p',
    async (limit) => {
      const { reader } = harness(threadedRows())
      await reader.listThreadMessageIds(scope, rootId, { limit })
      expect(mockFindWithDecryption.mock.calls[0][3]).toMatchObject({ limit: 200 })
    },
  )

  it('keeps an inbound message with a null sentAt and orders it first', async () => {
    const undatedLowId = 'aaaaaaaa-0000-4000-8000-000000000000'
    const undatedHighId = 'aaaaaaaa-0000-4000-8000-0000000000ff'
    const rows = [
      ...threadedRows(),
      message({ id: undatedLowId, threadId: rootId, sentAt: null }),
      message({ id: undatedHighId, threadId: rootId, sentAt: null }),
    ]
    const { reader } = harness(rows)
    const membership = await reader.listThreadMessageIds(scope, rootId)

    expect(membership?.messages.map((entry) => entry.id)).toEqual([
      undatedHighId,
      undatedLowId,
      replyTwoId,
      replyOneId,
      rootId,
    ])
    expect(mockFindWithDecryption.mock.calls[0][3]).toMatchObject({
      orderBy: { sentAt: QueryOrder.DESC_NULLS_FIRST, id: QueryOrder.DESC },
    })
    expect(Object.keys(mockFindWithDecryption.mock.calls[0][3].orderBy)).toEqual(['sentAt', 'id'])
  })

  it('excludes drafts and deleted messages from the thread rows', async () => {
    const rows = [
      ...threadedRows(),
      message({ id: 'aaaaaaaa-0000-4000-8000-000000000011', threadId: rootId, isDraft: true, status: 'draft', sentAt: null }),
      message({
        id: 'aaaaaaaa-0000-4000-8000-000000000014',
        threadId: rootId,
        deletedAt: new Date('2026-03-06T00:00:00.000Z'),
      }),
    ]
    const { reader } = harness(rows)
    const membership = await reader.listThreadMessageIds(scope, rootId)

    expect(membership?.messages.map((entry) => entry.id)).toEqual([replyTwoId, replyOneId, rootId])
    expect(mockFindWithDecryption.mock.calls[0][2]).toEqual({
      tenantId,
      organizationId,
      $or: [{ threadId: rootId }, { id: rootId }],
      deletedAt: null,
      isDraft: false,
    })
  })

  it('does not filter the anchor lookup by draft, status or deletion', async () => {
    const draftAnchorId = 'aaaaaaaa-0000-4000-8000-000000000021'
    const deletedAnchorId = 'aaaaaaaa-0000-4000-8000-000000000022'
    const rows = [
      ...threadedRows(),
      message({ id: draftAnchorId, threadId: rootId, isDraft: true, status: 'draft', sentAt: null }),
      message({ id: deletedAnchorId, threadId: rootId, deletedAt: new Date('2026-03-06T00:00:00.000Z') }),
    ]
    const { reader } = harness(rows)

    const fromDraft = await reader.listThreadMessageIds(scope, draftAnchorId)
    const fromDeleted = await reader.listThreadMessageIds(scope, deletedAnchorId)

    expect(mockFindOneWithDecryption.mock.calls[0][2]).toEqual({ id: draftAnchorId, tenantId, organizationId })
    expect(fromDraft?.threadKey).toBe(rootId)
    expect(fromDraft?.messages.map((entry) => entry.id)).toEqual([replyTwoId, replyOneId, rootId])
    expect(fromDeleted).toEqual(fromDraft)
  })

  it('runs exactly two tenant-scoped queries that select only plain id columns', async () => {
    const { em, reader } = harness(threadedRows())
    const membership = await reader.listThreadMessageIds(scope, replyOneId)

    expect(mockFindOneWithDecryption).toHaveBeenCalledTimes(1)
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(1)

    const [anchorEm, anchorEntity, anchorWhere, anchorOptions, anchorScope] = mockFindOneWithDecryption.mock.calls[0]
    expect(anchorEm).toBe(em)
    expect(anchorEntity).toBe(Message)
    expect(anchorWhere).toEqual({ id: replyOneId, tenantId, organizationId })
    expect(anchorOptions).toEqual({ fields: ['id', 'threadId'], disableIdentityMap: true })
    expect(anchorScope).toEqual({ tenantId, organizationId })

    const [threadEm, threadEntity, threadWhere, threadOptions, threadScope] = mockFindWithDecryption.mock.calls[0]
    expect(threadEm).toBe(em)
    expect(threadEntity).toBe(Message)
    expect(threadWhere).toMatchObject({ tenantId, organizationId })
    expect(threadOptions).toEqual({
      fields: ['id', 'updatedAt'],
      orderBy: { sentAt: QueryOrder.DESC_NULLS_FIRST, id: QueryOrder.DESC },
      limit: 200,
      disableIdentityMap: true,
    })
    expect(threadScope).toEqual({ tenantId, organizationId })

    expect(membership?.messages.every((entry) => Object.keys(entry).join(',') === 'id,updatedAt')).toBe(true)
    expect(JSON.stringify(membership)).not.toMatch(/encrypted/)
  })

  it('serialises updatedAt as an ISO string and tolerates string or missing values', async () => {
    const { reader } = harness([])
    mockFindOneWithDecryption.mockResolvedValue({ id: rootId, threadId: null })
    mockFindWithDecryption.mockResolvedValue([
      { id: replyTwoId, updatedAt: new Date('2026-03-04T08:30:00.000Z') },
      { id: replyOneId, updatedAt: '2026-03-02T10:00:05Z' },
      { id: rootId, updatedAt: undefined },
    ])

    await expect(reader.listThreadMessageIds(scope, rootId)).resolves.toEqual({
      threadKey: rootId,
      messages: [
        { id: replyTwoId, updatedAt: '2026-03-04T08:30:00.000Z' },
        { id: replyOneId, updatedAt: '2026-03-02T10:00:05.000Z' },
        { id: rootId, updatedAt: null },
      ],
    })
  })
})
