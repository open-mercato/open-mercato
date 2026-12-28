import {
  AiChatConversation,
  AiChatConversationParticipant,
} from '../../data/entities'

const findMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findMock(...args),
  findAndCountWithDecryption: jest.fn(),
}))

import { RawQueryFragment } from '@mikro-orm/postgresql'
import {
  AI_CONVERSATION_ID_QUERY_CHUNK_SIZE,
  buildAgentRunScopeFilter,
  canReadConversationRuns,
  listReadableConversationIds,
  type AiAgentRunAccessContext,
} from '../agent-run-access'

type Row = Record<string, unknown>
type Where = Record<string, unknown>

const TENANT_A = '00000000-0000-4000-8000-0000000000a1'
const TENANT_B = '00000000-0000-4000-8000-0000000000a2'
const ORG_A = '00000000-0000-4000-8000-0000000000b1'
const ORG_B = '00000000-0000-4000-8000-0000000000b2'
const OWNER_USER = '00000000-0000-4000-8000-0000000000c1'
const OTHER_USER = '00000000-0000-4000-8000-0000000000c2'

const em = {} as never

function makeCtx(overrides: Partial<AiAgentRunAccessContext> = {}): AiAgentRunAccessContext {
  return {
    tenantId: TENANT_A,
    organizationId: ORG_A,
    userId: OTHER_USER,
    canViewAll: false,
    ...overrides,
  }
}

function matches(row: Row, where: Where): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (key === '$or') return (expected as Where[]).some((branch) => matches(row, branch))
    if (key === '$and') return (expected as Where[]).every((branch) => matches(row, branch))
    const actual = row[key] ?? null
    if (expected && typeof expected === 'object' && !(expected instanceof Date)) {
      return Object.entries(expected as Where).every(([operator, value]) => {
        if (operator === '$in') return (value as unknown[]).includes(actual)
        throw new Error(`[internal] unsupported operator ${operator}`)
      })
    }
    return actual === expected
  })
}

function makeConversation(conversationId: string, overrides: Row = {}): Row {
  return {
    tenantId: TENANT_A,
    organizationId: ORG_A,
    conversationId,
    ownerUserId: OWNER_USER,
    visibility: 'private',
    deletedAt: null,
    ...overrides,
  }
}

function makeParticipant(conversationId: string, overrides: Row = {}): Row {
  return {
    tenantId: TENANT_A,
    organizationId: ORG_A,
    conversationId,
    userId: OTHER_USER,
    deletedAt: null,
    ...overrides,
  }
}

describe('agent-run-access', () => {
  let conversations: Row[] = []
  let participants: Row[] = []

  beforeEach(() => {
    jest.clearAllMocks()
    conversations = []
    participants = []
    findMock.mockImplementation(async (_em: unknown, entity: unknown, where: Where) => {
      const source =
        entity === AiChatConversation
          ? conversations
          : entity === AiChatConversationParticipant
            ? participants
            : []
      return source.filter((row) => matches(row, where))
    })
  })

  describe('listReadableConversationIds', () => {
    it('denies non-participants on organization-visible conversations', async () => {
      conversations = [makeConversation('conv-org', { visibility: 'organization' })]

      expect(await listReadableConversationIds(em, makeCtx())).toEqual([])
      expect(await canReadConversationRuns(em, makeCtx(), 'conv-org')).toBe(false)
    })

    it('allows owners and active participants, and denies revoked participants or deleted conversations', async () => {
      conversations = [
        makeConversation('conv-owned', { ownerUserId: OTHER_USER, visibility: 'organization' }),
        makeConversation('conv-shared', { visibility: 'organization' }),
        makeConversation('conv-revoked', { visibility: 'organization' }),
        makeConversation('conv-deleted', { visibility: 'organization', deletedAt: new Date() }),
      ]
      participants = [
        makeParticipant('conv-shared'),
        makeParticipant('conv-revoked', { deletedAt: new Date() }),
        makeParticipant('conv-deleted'),
      ]

      const ids = await listReadableConversationIds(em, makeCtx())
      expect(ids.sort()).toEqual(['conv-owned', 'conv-shared'])
    })

    it('enforces tenant and organization boundaries even when participant rows exist', async () => {
      conversations = [
        makeConversation('conv-same', { visibility: 'organization' }),
        makeConversation('conv-other-org', { organizationId: ORG_B, visibility: 'organization' }),
        makeConversation('conv-other-tenant', { tenantId: TENANT_B, visibility: 'organization' }),
      ]
      participants = [
        makeParticipant('conv-same'),
        makeParticipant('conv-other-org', { organizationId: ORG_B }),
        makeParticipant('conv-other-tenant', { tenantId: TENANT_B }),
      ]

      expect(await listReadableConversationIds(em, makeCtx())).toEqual(['conv-same'])
      expect(await canReadConversationRuns(em, makeCtx(), 'conv-other-org')).toBe(false)
      expect(await canReadConversationRuns(em, makeCtx(), 'conv-other-tenant')).toBe(false)
      expect(await canReadConversationRuns(em, makeCtx({ canViewAll: true }), 'conv-other-org')).toBe(false)
      expect(await canReadConversationRuns(em, makeCtx({ canViewAll: true }), 'conv-other-tenant')).toBe(false)
      expect(await canReadConversationRuns(em, makeCtx({ canViewAll: true }), 'conv-same')).toBe(true)
    })

    it('short-circuits participant lookup when restrictTo matches an owned conversation', async () => {
      conversations = [makeConversation('conv-owned', { ownerUserId: OTHER_USER })]

      expect(await canReadConversationRuns(em, makeCtx(), 'conv-owned')).toBe(true)
      expect(findMock).toHaveBeenCalledTimes(1)
      expect(findMock.mock.calls[0]?.[1]).toBe(AiChatConversation)
    })

    it('deduplicates, excludes owned ids, and chunks participant $in queries to AI_CONVERSATION_ID_QUERY_CHUNK_SIZE', async () => {
      const totalShared = AI_CONVERSATION_ID_QUERY_CHUNK_SIZE * 2 + 5
      conversations = [makeConversation('conv-owned', { ownerUserId: OTHER_USER })]
      participants = [
        makeParticipant('conv-owned'),
        makeParticipant('conv-owned'),
      ]

      for (let i = 0; i < totalShared; i += 1) {
        const id = `conv-shared-${i}`
        conversations.push(makeConversation(id, { visibility: 'shared' }))
        participants.push(makeParticipant(id))
        if (i === 0) participants.push(makeParticipant(id))
      }

      const ids = await listReadableConversationIds(em, makeCtx())
      expect(ids).toHaveLength(totalShared + 1)

      const chunkedCalls = findMock.mock.calls.filter(
        (call) =>
          call[1] === AiChatConversation &&
          typeof (call[2] as Where).conversationId === 'object' &&
          (call[2] as Where).conversationId !== null,
      )
      expect(chunkedCalls).toHaveLength(3)

      const chunkSizes = chunkedCalls.map((call) => {
        const inList = ((call[2] as Where).conversationId as { $in: string[] }).$in
        expect(inList.length).toBeLessThanOrEqual(AI_CONVERSATION_ID_QUERY_CHUNK_SIZE)
        expect(inList).not.toContain('conv-owned')
        return inList.length
      })
      expect(chunkSizes).toEqual([
        AI_CONVERSATION_ID_QUERY_CHUNK_SIZE,
        AI_CONVERSATION_ID_QUERY_CHUNK_SIZE,
        5,
      ])
    })

    it('never emits a visibility filter branch', async () => {
      conversations = [makeConversation('conv-org', { visibility: 'organization' })]
      await listReadableConversationIds(em, makeCtx())
      for (const call of findMock.mock.calls) {
        expect(JSON.stringify(call[2])).not.toContain('"visibility"')
      }
    })
  })

  describe('buildAgentRunScopeFilter', () => {
    it('uses a scoped EXISTS subquery instead of an unbounded $in when readable conversations exceed chunk size', async () => {
      const totalOwned = AI_CONVERSATION_ID_QUERY_CHUNK_SIZE + 5
      conversations = Array.from({ length: totalOwned }, (_, index) =>
        makeConversation(`conv-owned-${index}`, { ownerUserId: OTHER_USER }),
      )

      const filter = await buildAgentRunScopeFilter(em, makeCtx()) as { $or: Array<Record<string | symbol, unknown>> }
      expect(filter.$or).toHaveLength(2)
      expect(filter.$or[0]).toEqual({ userId: OTHER_USER })

      const existsBranch = filter.$or[1]
      expect(existsBranch).not.toHaveProperty('conversationId')
      const [rawKey] = Object.getOwnPropertySymbols(existsBranch)
      expect(rawKey).toBeDefined()
      const fragment = RawQueryFragment.getKnownFragment(rawKey)
      expect(fragment).toBeDefined()
      expect(fragment!.sql).toContain('exists (')
      expect(fragment!.sql).toContain('c."organization_id" = ?')
      expect(fragment!.sql).toContain('c."owner_user_id" = ?')
      expect(fragment!.sql).toContain('ai_chat_conversation_participants')
      expect(fragment!.sql).toContain('p."deleted_at" is null')
      expect(fragment!.sql).not.toContain('visibility')
      expect((fragment!.sql.match(/\?/g) ?? []).length).toBe(fragment!.params.length)
      expect(fragment!.params).toEqual([TENANT_A, ORG_A, OTHER_USER, OTHER_USER])
    })

    it('uses null-safe organization matching in the EXISTS subquery when organizationId is null', async () => {
      const totalOwned = AI_CONVERSATION_ID_QUERY_CHUNK_SIZE + 1
      conversations = Array.from({ length: totalOwned }, (_, index) =>
        makeConversation(`conv-null-org-${index}`, { ownerUserId: OTHER_USER, organizationId: null }),
      )

      const filter = await buildAgentRunScopeFilter(em, makeCtx({ organizationId: null })) as { $or: Array<Record<string | symbol, unknown>> }
      const [rawKey] = Object.getOwnPropertySymbols(filter.$or[1])
      const fragment = RawQueryFragment.getKnownFragment(rawKey)
      expect(fragment).toBeDefined()
      expect(fragment!.sql).toContain('c."organization_id" is null')
      expect(fragment!.sql).toContain('p."organization_id" is not distinct from c."organization_id"')
      expect((fragment!.sql.match(/\?/g) ?? []).length).toBe(fragment!.params.length)
      expect(fragment!.params).toEqual([TENANT_A, OTHER_USER, OTHER_USER])
    })
  })
})
