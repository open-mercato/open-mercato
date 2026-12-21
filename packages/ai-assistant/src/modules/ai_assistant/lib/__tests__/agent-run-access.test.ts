/** @jest-environment node */

import { MikroORM, PostgreSqlDriver, RawQueryFragment, type EntityManager, type FilterQuery } from '@mikro-orm/postgresql'
import {
  AiAgentRun,
  AiChatConversation,
  AiChatConversationParticipant,
} from '../../data/entities'
import {
  buildAgentRunScopeFilter,
  listReadableConversationIds,
  type AiAgentRunAccessContext,
} from '../agent-run-access'

const TENANT_ID = '00000000-0000-4000-8000-0000000000a1'
const ORG_ID = '00000000-0000-4000-8000-0000000000b1'
const USER_ID = '00000000-0000-4000-8000-0000000000c1'
const OTHER_USER_ID = '00000000-0000-4000-8000-0000000000c2'

describe('agent-run-access SQL compilation', () => {
  let orm: MikroORM

  beforeAll(async () => {
    orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      dbName: 'compile_only',
      connect: false,
      entities: [AiAgentRun, AiChatConversation, AiChatConversationParticipant],
    })
  })

  afterAll(async () => {
    await orm.close(true)
  })

  it('compiles buildAgentRunScopeFilter to a scoped EXISTS subquery without $in or visibility for non-null org', async () => {
    const em = orm.em.fork()
    const ctx: AiAgentRunAccessContext = {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      canViewAll: false,
    }
    const scope = await buildAgentRunScopeFilter(em, ctx)
    const where: FilterQuery<AiAgentRun> = { $and: [scope, { userId: OTHER_USER_ID }] }

    const selectQuery = em.createQueryBuilder(AiAgentRun, 'r').select('r.id').where(where).toQuery()
    const countQuery = em.createQueryBuilder(AiAgentRun, 'r').count('r.id').where(where).toQuery()

    for (const compiled of [selectQuery, countQuery]) {
      expect(compiled.sql).toContain('exists (select 1 from "ai_chat_conversations" as "conv"')
      expect(compiled.sql).toContain('from "ai_chat_conversation_participants" as "p"')
      expect(compiled.sql).toContain('"conv"."conversation_id" = r."conversation_id"')
      expect(compiled.sql).toContain('"conv"."organization_id" = ?')
      expect(compiled.sql).toContain('"p"."organization_id" = ?')
      expect(compiled.sql).toContain('"conv"."deleted_at" is null')
      expect(compiled.sql).toContain('"p"."deleted_at" is null')
      expect(compiled.sql).not.toMatch(/\bvisibility\b/i)
      expect(compiled.sql).not.toMatch(/\bin\s*\(/i)
      expect(compiled.params).toEqual([
        TENANT_ID,
        ORG_ID,
        USER_ID,
        TENANT_ID,
        ORG_ID,
        USER_ID,
        ORG_ID,
        USER_ID,
        OTHER_USER_ID,
      ])
    }
  })

  it('compiles buildAgentRunScopeFilter with IS NULL org scoping when organizationId is null', async () => {
    const em = orm.em.fork()
    const ctx: AiAgentRunAccessContext = {
      tenantId: TENANT_ID,
      organizationId: null,
      userId: USER_ID,
      canViewAll: false,
    }
    const scope = await buildAgentRunScopeFilter(em, ctx)
    const compiled = em.createQueryBuilder(AiAgentRun, 'r').select('r.id').where(scope).toQuery()

    expect(compiled.sql).toContain('"r"."organization_id" is null')
    expect(compiled.sql).toContain('"conv"."organization_id" is null')
    expect(compiled.sql).toContain('"p"."organization_id" is null')
    expect(compiled.sql).not.toMatch(/\bvisibility\b/i)
    expect(compiled.sql).not.toMatch(/\bin\s*\(/i)
    expect(compiled.params).toEqual([
      TENANT_ID,
      USER_ID,
      TENANT_ID,
      USER_ID,
      USER_ID,
    ])
  })

  it('compiles listReadableConversationIds with a participant EXISTS subquery and no $in or visibility', async () => {
    const captured: Array<{ where: FilterQuery<AiChatConversation>; options: unknown }> = []
    const realEm = orm.em.fork()
    const fakeEm = {
      find: async (_entity: unknown, where: FilterQuery<AiChatConversation>, options: unknown) => {
        captured.push({ where, options })
        return [{ conversationId: 'conv-1' }, { conversationId: 'conv-1' }]
      },
    } as unknown as EntityManager

    const ctx: AiAgentRunAccessContext = {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      canViewAll: false,
    }
    const ids = await listReadableConversationIds(fakeEm, ctx)
    expect(ids).toEqual(['conv-1'])
    expect(captured).toHaveLength(1)

    const orBranches = (captured[0].where as Record<string, unknown>).$or as Array<Record<string, unknown>>
    const [symbol] = Object.getOwnPropertySymbols(orBranches[1])
    expect(RawQueryFragment.isKnownFragmentSymbol(symbol)).toBe(true)

    const compiled = realEm
      .createQueryBuilder(AiChatConversation, 'c')
      .select('c.conversationId')
      .where(captured[0].where)
      .toQuery()

    expect(compiled.sql).toContain('exists (select 1 from "ai_chat_conversation_participants" as "p"')
    expect(compiled.sql).toContain('"p"."conversation_id" = c."conversation_id"')
    expect(compiled.sql).toContain('"p"."organization_id" = ?')
    expect(compiled.sql).not.toMatch(/\bvisibility\b/i)
    expect(compiled.sql).not.toMatch(/\bin\s*\(/i)
    expect(compiled.params).toEqual([
      TENANT_ID,
      ORG_ID,
      USER_ID,
      TENANT_ID,
      ORG_ID,
      USER_ID,
    ])
  })

  it('compiles listReadableConversationIds with IS NULL org scoping, restrictTo, and limit 1', async () => {
    const captured: Array<{ where: FilterQuery<AiChatConversation>; options: Record<string, unknown> }> = []
    const realEm = orm.em.fork()
    const fakeEm = {
      find: async (_entity: unknown, where: FilterQuery<AiChatConversation>, options: Record<string, unknown>) => {
        captured.push({ where, options })
        return [{ conversationId: 'conv-1' }]
      },
    } as unknown as EntityManager

    const ctx: AiAgentRunAccessContext = {
      tenantId: TENANT_ID,
      organizationId: null,
      userId: USER_ID,
      canViewAll: false,
    }
    const ids = await listReadableConversationIds(fakeEm, ctx, 'conv-1')
    expect(ids).toEqual(['conv-1'])
    expect(captured).toHaveLength(1)
    expect(captured[0].options).toMatchObject({ fields: ['conversationId'], limit: 1 })

    const compiled = realEm
      .createQueryBuilder(AiChatConversation, 'c')
      .select('c.conversationId')
      .where(captured[0].where)
      .limit(1)
      .toQuery()

    expect(compiled.sql).toContain('"c"."organization_id" is null')
    expect(compiled.sql).toContain('"c"."conversation_id" = ?')
    expect(compiled.sql).toContain('"p"."organization_id" is null')
    expect(compiled.sql).toContain('limit ?')
    expect(compiled.sql).not.toMatch(/\bvisibility\b/i)
    expect(compiled.sql).not.toMatch(/\bin\s*\(/i)
    expect(compiled.params).toEqual([
      TENANT_ID,
      'conv-1',
      USER_ID,
      TENANT_ID,
      USER_ID,
      1,
    ])
  })
})
