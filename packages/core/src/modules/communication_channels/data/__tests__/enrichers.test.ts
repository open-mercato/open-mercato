import { enrichers } from '../enrichers'
import { ChannelThreadMapping, CommunicationChannel, ExternalConversation, MessageChannelLink, MessageReaction } from '../entities'
import { Message } from '../../../messages/data/entities'
import type { ResponseEnricher } from '@open-mercato/shared/lib/crud/response-enricher'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { applyMessageParticipantScope, type MessagesParticipantScopeDatabase } from '../../../messages/lib/participantScope'
import { buildChannelInboxPredicate } from '../../lib/channel-inbox-predicate'
import { buildInboundMessagePredicate } from '../../lib/inbound-message-predicate'

const findEnricher = (id: string): ResponseEnricher => {
  const e = enrichers.find((x) => x.id === id)
  if (!e) throw new Error(`Enricher ${id} not found in exported array`)
  return e
}

function makeParticipantQuery(rows: Array<{ id: string }>) {
  const joinBuilder: any = {
    onRef: jest.fn(() => joinBuilder),
    on: jest.fn(() => joinBuilder),
  }
  const expressionBuilder: any = jest.fn((...args: unknown[]) => args)
  expressionBuilder.or = jest.fn((expressions: unknown[]) => ({ or: expressions }))
  expressionBuilder.and = jest.fn((expressions: unknown[]) => ({ and: expressions }))
  expressionBuilder.not = jest.fn((expression: unknown) => ({ not: expression }))
  const query: any = {
    selectFrom: jest.fn(() => query),
    leftJoin: jest.fn((_table: string, join: (builder: any) => unknown) => {
      join(joinBuilder)
      return query
    }),
    select: jest.fn(() => query),
    distinct: jest.fn(() => query),
    where: jest.fn((...args: unknown[]) => {
      if (typeof args[0] === 'function') args[0](expressionBuilder)
      return query
    }),
    execute: jest.fn(async () => rows),
  }
  return { expressionBuilder, joinBuilder, query }
}

describe('communication_channels enrichers — registration', () => {
  it('exports exactly 2 enrichers, all targeting messages.message', () => {
    expect(enrichers).toHaveLength(2)
    for (const e of enrichers) {
      expect(e.targetEntity).toBe('messages.message')
    }
  })

  it('every enricher is feature-gated by communication_channels.view', () => {
    for (const e of enrichers) {
      expect(e.features).toEqual(['communication_channels.view'])
    }
  })

  it('every enricher implements enrichMany (no N+1)', () => {
    for (const e of enrichers) {
      expect(typeof e.enrichMany).toBe('function')
    }
  })

  it('namespaces enriched fields with `_channel*` / `_reactions` prefixes (fallback shape)', () => {
    for (const e of enrichers) {
      const fallback = (e.fallback ?? {}) as Record<string, unknown>
      const keys = Object.keys(fallback)
      // Every enricher's fallback uses an underscore-prefixed key (per AGENTS.md).
      expect(keys.length).toBeGreaterThan(0)
      for (const key of keys) {
        expect(key.startsWith('_')).toBe(true)
      }
    }
  })

  it('every enricher has a stable id under the communication_channels namespace', () => {
    for (const e of enrichers) {
      expect(e.id.startsWith('communication_channels.')).toBe(true)
    }
  })
})

describe('communication_channels enrichers — short-circuit empty input', () => {
  function ctx() {
    return {
      organizationId: 'org',
      tenantId: 'tenant',
      userId: 'user',
      em: { find: jest.fn(async () => []) },
      container: { resolve: () => null },
    } as any
  }

  it('returns empty array when invoked with no records', async () => {
    for (const e of enrichers) {
      const out = await e.enrichMany!([], ctx())
      expect(out).toEqual([])
    }
  })
})

describe('messageReactionsEnricher — grouping + reactedByMe', () => {
  const enricher = findEnricher('communication_channels.message-reactions')
  const currentUserId = 'user-1'

  function ctx() {
    return {
      organizationId: 'org',
      tenantId: 'tenant',
      userId: currentUserId,
      em: {
        getKysely: () => makeParticipantQuery([{ id: 'm1' }]).query,
        find: jest.fn(async (_entity: unknown) => [
          // 3× thumbsup, one of which is from current user
          { messageId: 'm1', emoji: '👍', reactedByUserId: 'user-1', reactedByExternalId: null, providerKey: 'slack', reactedByDisplayName: null },
          { messageId: 'm1', emoji: '👍', reactedByUserId: null, reactedByExternalId: 'U2', providerKey: 'slack', reactedByDisplayName: 'External 2' },
          { messageId: 'm1', emoji: '👍', reactedByUserId: 'user-3', reactedByExternalId: null, providerKey: 'slack', reactedByDisplayName: null },
          // 1× heart, not from current user
          { messageId: 'm1', emoji: '❤️', reactedByUserId: 'user-4', reactedByExternalId: null, providerKey: 'slack', reactedByDisplayName: null },
        ]),
      },
      container: { resolve: () => null },
    } as any
  }

  it('groups reactions by emoji with correct counts, reactedByMe, and descending count order', async () => {
    const out = await enricher.enrichMany!([{ id: 'm1' }] as any, ctx())
    const reactions = (out[0] as any)._reactions
    expect(reactions).toBeDefined()
    expect(reactions.length).toBe(2)
    expect(reactions[0].emoji).toBe('👍')
    expect(reactions[0].count).toBe(3)
    expect(reactions[0].reactedByMe).toBe(true)
    expect(reactions[1].emoji).toBe('❤️')
    expect(reactions[1].count).toBe(1)
    expect(reactions[1].reactedByMe).toBe(false)
  })
})

describe('messageReactionsEnricher — batched lookup (no N+1)', () => {
  const enricher = findEnricher('communication_channels.message-reactions')

  it('issues a single bounded reaction query regardless of record count', async () => {
    const find = jest.fn(async () => [])
    const ctx = {
      organizationId: 'org',
      tenantId: 'tenant',
      userId: 'user-1',
      em: { find },
      container: { resolve: () => null },
    } as any
    const records = Array.from({ length: 25 }, (_, i) => ({ id: `m-${i}` }))
    ctx.em.getKysely = () => makeParticipantQuery(records).query

    const out = await enricher.enrichMany!(records as any, ctx)

    expect(out).toHaveLength(25)
    // A per-record (N+1) implementation would hit the data source 25 times;
    // the batched enricher issues exactly one query for the whole page.
    expect(find).toHaveBeenCalledTimes(1)
  })
})

describe('communication_channels enrichers — no duplicate MessageChannelLink lookups (#3183)', () => {
  // em.find branches on the entity argument so we can count per-entity queries.
  // findWithDecryption is a thin wrapper over em.find(entity, where, options),
  // so each entity passed to findWithDecryption surfaces here as call[0].
  function makeFind() {
    return jest.fn(async (entity: unknown, _where: unknown) => {
      if (entity === MessageChannelLink) {
        return [
          {
            messageId: 'm1',
            externalConversationId: 'c1',
            providerKey: 'slack',
            channelType: 'chat',
            direction: 'inbound',
            deliveryStatus: 'sent',
            channelContentType: 'text',
            channelPayload: { blocks: [] },
            interactiveState: null,
            channelMetadata: null,
          },
          {
            messageId: 'm2',
            externalConversationId: 'c1',
            providerKey: 'slack',
            channelType: 'chat',
            direction: 'outbound',
            deliveryStatus: null,
            channelContentType: null,
            channelPayload: null,
            interactiveState: null,
            channelMetadata: null,
          },
        ]
      }
      if (entity === ExternalConversation) {
        return [{ id: 'c1', channelId: 'ch1', contactPersonId: 'p1', assignedUserId: 'u9', subject: 'Hello' }]
      }
      if (entity === CommunicationChannel) {
        return [{ id: 'ch1', capabilities: { reactions: true } }]
      }
      // MessageReaction → none
      return []
    })
  }

  it('runs the full enrichment pass with a single MessageChannelLink (and ExternalConversation) query', async () => {
    const find = makeFind()
    const { query: participantQuery } = makeParticipantQuery([{ id: 'm1' }, { id: 'm2' }])
    const ctx = {
      organizationId: 'org',
      tenantId: 'tenant',
      userId: 'user-1',
      em: { find, getKysely: () => participantQuery },
      container: { resolve: () => null },
    } as any

    // Mirror the enricher-runner: every active enricher runs sequentially over the
    // same page, threading the progressively enriched records and sharing one em.
    let items: any[] = [{ id: 'm1' }, { id: 'm2' }]
    for (const e of enrichers) {
      items = (await e.enrichMany!(items, ctx)) as any[]
    }

    const linkQueries = find.mock.calls.filter((c) => c[0] === MessageChannelLink)
    const conversationQueries = find.mock.calls.filter((c) => c[0] === ExternalConversation)
    // Before #3183 the channel/payload/contact enrichers each issued their own
    // MessageChannelLink $in query (3 total) and two of them queried
    // ExternalConversation (2 total). A single batched channel enricher loads each
    // batch once per pass.
    expect(linkQueries).toHaveLength(1)
    expect(conversationQueries).toHaveLength(1)
  })

  it('the merged channel enricher produces _channel, _channelPayload and _channelContact in one pass', async () => {
    const find = makeFind()
    const { query: participantQuery } = makeParticipantQuery([{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }])
    const ctx = {
      organizationId: 'org',
      tenantId: 'tenant',
      userId: 'user-1',
      em: { find, getKysely: () => participantQuery },
      container: { resolve: () => null },
    } as any

    const enricher = findEnricher('communication_channels.message-channel')
    const out = (await enricher.enrichMany!(
      [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }] as any,
      ctx,
    )) as any[]

    // m1: link → conversation → channel all resolve.
    expect(out[0]._channel).toMatchObject({
      providerKey: 'slack',
      channelType: 'chat',
      direction: 'inbound',
      deliveryStatus: 'sent',
      capabilities: { reactions: true },
    })
    expect(out[0]._channelPayload).toMatchObject({
      channelContentType: 'text',
      channelPayload: { blocks: [] },
    })
    expect(out[0]._channelContact).toMatchObject({
      contactPersonId: 'p1',
      assignedUserId: 'u9',
      subject: 'Hello',
    })

    // m2: link + resolvable conversation/channel, but it is an outbound payload-less row.
    expect(out[1]._channel).not.toBeNull()
    expect(out[1]._channelPayload).not.toBeNull()
    expect(out[1]._channelContact).toMatchObject({ contactPersonId: 'p1' })

    // m3: no link → every channel field is null.
    expect(out[2]._channel).toBeNull()
    expect(out[2]._channelPayload).toBeNull()
    expect(out[2]._channelContact).toBeNull()
  })

  it('does not enrich channel data for a same-organization non-participant', async () => {
    const find = makeFind()
    const { expressionBuilder, joinBuilder, query: participantQuery } = makeParticipantQuery([{ id: 'm1' }])
    const ctx = {
      organizationId: 'org',
      tenantId: 'tenant',
      userId: 'user-1',
      em: { find, getKysely: () => participantQuery },
      container: { resolve: () => null },
    } as any

    const enricher = findEnricher('communication_channels.message-channel')
    const out = (await enricher.enrichMany!([{ id: 'm1' }, { id: 'm2' }] as any, ctx)) as any[]

    expect(out[0]._channelPayload).toMatchObject({ channelPayload: { blocks: [] } })
    expect(out[1]).toMatchObject({
      _channel: null,
      _channelPayload: null,
      _channelContact: null,
    })

    const linkQuery = find.mock.calls.find(([entity]) => entity === MessageChannelLink)
    expect(linkQuery?.[1]).toMatchObject({ messageId: { $in: ['m1'] } })
    expect(joinBuilder.on).toHaveBeenCalledWith('r.recipient_user_id', '=', 'user-1')
    expect(joinBuilder.on).toHaveBeenCalledWith('r.deleted_at', 'is', null)
    expect(participantQuery.where).toHaveBeenCalledWith('m.tenant_id', '=', 'tenant')
    expect(participantQuery.where).toHaveBeenCalledWith('m.organization_id', '=', 'org')
    expect(participantQuery.where).toHaveBeenCalledWith('m.deleted_at', 'is', null)
    expect(expressionBuilder).toHaveBeenCalledWith('m.sender_user_id', '=', 'user-1')
    expect(expressionBuilder).toHaveBeenCalledWith('r.message_id', 'is not', null)
  })
})

describe('message-channel enricher — participant scope agrees with the list route (#4133)', () => {
  // Records the join conditions and OR-expression terms a Kysely builder emits,
  // so the participant predicate can be compared regardless of call site.
  function makeScopeRecorder() {
    const onRef: unknown[][] = []
    const on: unknown[][] = []
    const or: unknown[][] = []
    const joinBuilder: any = {
      onRef: (...args: unknown[]) => { onRef.push(args); return joinBuilder },
      on: (...args: unknown[]) => { on.push(args); return joinBuilder },
    }
    const expressionBuilder: any = (...args: unknown[]) => { or.push(args); return args }
    expressionBuilder.or = (expressions: unknown[]) => ({ or: expressions })
    expressionBuilder.and = (expressions: unknown[]) => ({ and: expressions })
    expressionBuilder.not = (expression: unknown) => ({ not: expression })
    const query: any = {
      selectFrom: () => query,
      leftJoin: (_table: string, join: (builder: any) => unknown) => { join(joinBuilder); return query },
      select: () => query,
      distinct: () => query,
      where: (...args: unknown[]) => {
        if (typeof args[0] === 'function') (args[0] as (eb: unknown) => unknown)(expressionBuilder)
        return query
      },
      execute: async () => [{ id: 'm1' }],
    }
    return { query, signature: () => ({ onRef, on, or }) }
  }

  it('the enricher guard and the list route all-folder derive one participant set', async () => {
    const enricher = findEnricher('communication_channels.message-channel')

    // List route `all` folder: it calls the shared helper directly on its query.
    const routeRecorder = makeScopeRecorder()
    applyMessageParticipantScope(routeRecorder.query.selectFrom('messages as m'), 'user-1')

    // Enricher: run its participant guard through a recording Kysely builder.
    const enricherRecorder = makeScopeRecorder()
    await enricher.enrichMany!([{ id: 'm1' }] as any, {
      organizationId: 'org',
      tenantId: 'tenant',
      userId: 'user-1',
      em: { find: jest.fn(async () => []), getKysely: () => enricherRecorder.query },
      container: { resolve: () => null },
    } as any)

    // Both must emit the exact same author-OR-recipient predicate — a drift in
    // either call site would break this equality.
    expect(enricherRecorder.signature()).toEqual(routeRecorder.signature())
    expect(routeRecorder.signature().onRef).toEqual([['m.id', '=', 'r.message_id']])
    expect(routeRecorder.signature().on).toEqual([
      ['r.recipient_user_id', '=', 'user-1'],
      ['r.deleted_at', 'is', null],
    ])
    expect(routeRecorder.signature().or).toContainEqual(['m.sender_user_id', '=', 'user-1'])
    expect(routeRecorder.signature().or).toContainEqual(['r.message_id', 'is not', null])
  })
})

describe('message-channel enricher — channel-inbox widening follows the list route (#6106)', () => {
  function run(options: { granted: boolean; hub?: boolean }) {
    const recorded: CompiledQuery[] = []
    const db = new Kysely<MessagesParticipantScopeDatabase>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createQueryCompiler: () => new PostgresQueryCompiler(),
        createIntrospector: (instance) => new PostgresIntrospector(instance),
      },
      log: (event) => {
        if (event.level === 'query') recorded.push(event.query)
      },
    })
    const rbac = { userHasAllFeatures: jest.fn(async () => options.granted) }
    const container = {
      resolve: (name: string) => {
        if (name === 'rbacService') return rbac
        if (name === 'communicationChannelsBuildChannelInboxPredicate') {
          return options.hub === false ? undefined : buildChannelInboxPredicate
        }
        return null
      },
    }
    const enricher = findEnricher('communication_channels.message-channel')
    return enricher
      .enrichMany!([{ id: 'm1' }], {
        organizationId: 'org',
        tenantId: 'tenant',
        userId: 'user-1',
        em: { find: jest.fn(async () => []), getKysely: () => db },
        container,
      })
      .then(() => ({ recorded, rbac }))
  }

  it('gates channel data on the same channel-inbox predicate the list applies', async () => {
    const { recorded, rbac } = await run({ granted: true })

    const text = recorded[0]!.sql.replace(/\s+/g, ' ')
    expect(rbac.userHasAllFeatures).toHaveBeenCalledWith('user-1', ['messages.view'], {
      tenantId: 'tenant',
      organizationId: 'org',
    })
    expect(text).toContain('"mcl"."direction" = $')
    expect(text).toContain('"ctm"."assigned_user_id" is null')
    expect(text).toMatch(/not exists \(select 1 as "one" from "message_recipients" as "rx"/)
    expect(recorded[0]!.parameters).toEqual(
      expect.arrayContaining(['public', 'communication_channels.external_conversation', 'inbound']),
    )
  })

  it('stays participant-only for a caller without messages.view', async () => {
    const { recorded } = await run({ granted: false })

    expect(recorded[0]!.sql).not.toContain('message_channel_links')
    expect(recorded[0]!.sql).not.toContain('channel_thread_mappings')
  })

  it('stays participant-only when the predicate is not registered', async () => {
    const { recorded } = await run({ granted: true, hub: false })

    expect(recorded[0]!.sql).not.toContain('channel_thread_mappings')
  })

  it('excludes technical senders via inbound predicate while keeping recipient participation intact (#13873)', async () => {
    const recorded: CompiledQuery[] = []
    const db = new Kysely<MessagesParticipantScopeDatabase>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createQueryCompiler: () => new PostgresQueryCompiler(),
        createIntrospector: (instance) => new PostgresIntrospector(instance),
      },
      log: (event) => {
        if (event.level === 'query') recorded.push(event.query)
      },
    })
    const container = {
      resolve: (name: string) => {
        if (name === 'rbacService') return { userHasAllFeatures: jest.fn(async () => false) }
        if (name === 'communicationChannelsBuildInboundMessagePredicate') return buildInboundMessagePredicate
        return null
      },
    }
    const enricher = findEnricher('communication_channels.message-channel')
    await enricher.enrichMany!([{ id: 'm1' }], {
      organizationId: 'org',
      tenantId: 'tenant',
      userId: 'user-1',
      em: { find: jest.fn(async () => []), getKysely: () => db },
      container,
    })

    const text = recorded[0]!.sql.replace(/\s+/g, ' ')
    expect(text).toContain('not exists (select 1 as "one" from "message_channel_links" as "mcl_in"')
    expect(text).toContain('"r"."message_id" is not null')
    expect(recorded[0]!.parameters).toContain('inbound')
  })
})

describe('messageReactionsEnricher — participant scope (#3834)', () => {
  const enricher = findEnricher('communication_channels.message-reactions')
  const reactionRows = [
    { id: 'r1', messageId: 'm1', emoji: '👍', reactedByUserId: 'user-1', reactedByExternalId: null, providerKey: 'gmail', reactedByDisplayName: null },
    { id: 'r2', messageId: 'm2', emoji: '❤️', reactedByUserId: null, reactedByExternalId: 'ext-2', providerKey: 'gmail', reactedByDisplayName: 'Private Contact' },
  ]

  it('returns no reactions for a same-organization non-participant and never loads them', async () => {
    const find = jest.fn(async (_entity: unknown, where: { messageId: { $in: string[] } }) =>
      reactionRows.filter((row) => where.messageId.$in.includes(row.messageId)),
    )
    const { expressionBuilder, joinBuilder, query } = makeParticipantQuery([{ id: 'm1' }])
    const ctx = {
      organizationId: 'org',
      tenantId: 'tenant',
      userId: 'user-1',
      em: { find, getKysely: () => query },
      container: { resolve: () => null },
    } as any

    const out = (await enricher.enrichMany!([{ id: 'm1' }, { id: 'm2' }] as any, ctx)) as any[]

    expect(out[0]._reactions).toEqual([
      expect.objectContaining({ emoji: '👍', count: 1, reactedByMe: true, myReactionId: 'r1' }),
    ])
    expect(out[1]._reactions).toEqual([])
    expect(find.mock.calls[0]?.[1]).toMatchObject({ messageId: { $in: ['m1'] } })
    expect(joinBuilder.on).toHaveBeenCalledWith('r.recipient_user_id', '=', 'user-1')
    expect(query.where).toHaveBeenCalledWith('m.tenant_id', '=', 'tenant')
    expect(query.where).toHaveBeenCalledWith('m.organization_id', '=', 'org')
    expect(expressionBuilder).toHaveBeenCalledWith('m.sender_user_id', '=', 'user-1')
  })

  it('skips the reaction query entirely when the caller participates in none of the messages', async () => {
    const find = jest.fn(async () => reactionRows)
    const ctx = {
      organizationId: 'org',
      tenantId: 'tenant',
      userId: 'user-9',
      em: { find, getKysely: () => makeParticipantQuery([]).query },
      container: { resolve: () => null },
    } as any

    const out = (await enricher.enrichMany!([{ id: 'm1' }, { id: 'm2' }] as any, ctx)) as any[]

    expect(out.map((record) => record._reactions)).toEqual([[], []])
    expect(find).not.toHaveBeenCalled()
  })

  it('fails closed without an authenticated user', async () => {
    const find = jest.fn(async () => reactionRows)
    const getKysely = jest.fn(() => makeParticipantQuery([{ id: 'm1' }]).query)
    const ctx = {
      organizationId: 'org',
      tenantId: 'tenant',
      userId: undefined,
      em: { find, getKysely },
      container: { resolve: () => null },
    } as any

    const out = (await enricher.enrichMany!([{ id: 'm1' }] as any, ctx)) as any[]

    expect(out[0]._reactions).toEqual([])
    expect(getKysely).not.toHaveBeenCalled()
    expect(find).not.toHaveBeenCalled()
  })
})

describe('messageReactionsEnricher — public shared-channel reader fallback (#10388)', () => {
  const enricher = findEnricher('communication_channels.message-reactions')

  function setupChannelReadCtx(options: {
    userFeatures?: string[]
    messages?: Array<{ id: string; threadId?: string | null }>
    mappings?: Array<{ messageThreadId: string; channelId: string; assignedUserId?: string | null }>
    channels?: Array<{ id: string; userId: string | null }>
    reactions?: Array<{
      id: string
      messageId: string
      emoji: string
      reactedByUserId: string | null
      reactedByExternalId: string | null
      providerKey: string
      reactedByDisplayName: string | null
    }>
  } = {}) {
    const find = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === Message) {
        return options.messages ?? [{ id: 'm1', threadId: 't1' }]
      }
      if (entity === ChannelThreadMapping) {
        return options.mappings ?? [{ messageThreadId: 't1', channelId: 'ch-shared' }]
      }
      if (entity === CommunicationChannel) {
        return options.channels ?? [{ id: 'ch-shared', userId: null }]
      }
      if (entity === MessageReaction) {
        const ids = (where.messageId as { $in?: string[] } | undefined)?.$in ?? []
        const all = options.reactions ?? [
          {
            id: 'r-own',
            messageId: 'm1',
            emoji: '🔥',
            reactedByUserId: 'employee-1',
            reactedByExternalId: null,
            providerKey: 'slack',
            reactedByDisplayName: null,
          },
        ]
        return all.filter((row) => ids.includes(row.messageId))
      }
      return []
    })
    const ctx = {
      organizationId: 'org',
      tenantId: 'tenant',
      userId: 'employee-1',
      userFeatures: options.userFeatures ?? ['messages.view', 'communication_channels.view'],
      em: {
        find,
        getKysely: () => makeParticipantQuery([]).query,
      },
      container: { resolve: () => null },
    } as any
    return { ctx, find }
  }

  it('enriches _reactions including reactedByMe and myReactionId for an authorized non-participant public channel reader', async () => {
    const { ctx, find } = setupChannelReadCtx()

    const out = (await enricher.enrichMany!([{ id: 'm1' }] as any, ctx)) as any[]

    expect(out[0]._reactions).toEqual([
      expect.objectContaining({ emoji: '🔥', count: 1, reactedByMe: true, myReactionId: 'r-own' }),
    ])
    const messageQuery = find.mock.calls.find(([entity]) => entity === Message)
    expect(messageQuery?.[1]).toMatchObject({
      id: { $in: ['m1'] },
      tenantId: 'tenant',
      organizationId: 'org',
      deletedAt: null,
      visibility: 'public',
      sourceEntityType: 'communication_channels.external_conversation',
    })
  })

  it('does not enrich _reactions when caller lacks messages.view', async () => {
    const { ctx, find } = setupChannelReadCtx({ userFeatures: ['communication_channels.view'] })

    const out = (await enricher.enrichMany!([{ id: 'm1' }] as any, ctx)) as any[]

    expect(out[0]._reactions).toEqual([])
    expect(find).not.toHaveBeenCalled()
  })

  it('does not enrich _reactions when channel is another user personal mailbox or missing/deleted', async () => {
    const foreign = setupChannelReadCtx({ channels: [{ id: 'ch-shared', userId: 'other-user' }] })
    expect(((await enricher.enrichMany!([{ id: 'm1' }] as any, foreign.ctx)) as any[])[0]._reactions).toEqual([])
    expect(foreign.find.mock.calls.some(([entity]) => entity === MessageReaction)).toBe(false)

    const deleted = setupChannelReadCtx({ channels: [] })
    expect(((await enricher.enrichMany!([{ id: 'm1' }] as any, deleted.ctx)) as any[])[0]._reactions).toEqual([])
    expect(deleted.find.mock.calls.some(([entity]) => entity === MessageReaction)).toBe(false)

    const unmapped = setupChannelReadCtx({ mappings: [] })
    expect(((await enricher.enrichMany!([{ id: 'm1' }] as any, unmapped.ctx)) as any[])[0]._reactions).toEqual([])
    expect(unmapped.find.mock.calls.some(([entity]) => entity === MessageReaction)).toBe(false)
  })

  it('requires access to every mapped channel on a multi-channel thread (#10612)', async () => {
    const { ctx, find } = setupChannelReadCtx({
      mappings: [
        { messageThreadId: 't1', channelId: 'ch-shared' },
        { messageThreadId: 't1', channelId: 'ch-private' },
      ],
      channels: [
        { id: 'ch-shared', userId: null },
        { id: 'ch-private', userId: 'other-user' },
      ],
    })

    const out = (await enricher.enrichMany!([{ id: 'm1' }] as any, ctx)) as any[]

    expect(out[0]._reactions).toEqual([])
    expect(find.mock.calls.some(([entity]) => entity === MessageReaction)).toBe(false)
  })

  it('batches channel-readable lookups across multiple messages without N+1 queries', async () => {
    const records = [{ id: 'm1' }, { id: 'm2' }]
    const { ctx, find } = setupChannelReadCtx({
      messages: [
        { id: 'm1', threadId: 't1' },
        { id: 'm2', threadId: 't2' },
      ],
      mappings: [
        { messageThreadId: 't1', channelId: 'ch-shared' },
        { messageThreadId: 't2', channelId: 'ch-shared' },
      ],
      reactions: [
        { id: 'r1', messageId: 'm1', emoji: '👍', reactedByUserId: 'employee-1', reactedByExternalId: null, providerKey: 'slack', reactedByDisplayName: null },
        { id: 'r2', messageId: 'm2', emoji: '🎉', reactedByUserId: 'other-user', reactedByExternalId: null, providerKey: 'slack', reactedByDisplayName: null },
      ],
    })

    const out = (await enricher.enrichMany!(records as any, ctx)) as any[]

    expect(out[0]._reactions).toEqual([expect.objectContaining({ emoji: '👍', reactedByMe: true, myReactionId: 'r1' })])
    expect(out[1]._reactions).toEqual([expect.objectContaining({ emoji: '🎉', reactedByMe: false, myReactionId: null })])
    expect(find.mock.calls.filter(([entity]) => entity === Message)).toHaveLength(1)
    expect(find.mock.calls.filter(([entity]) => entity === ChannelThreadMapping)).toHaveLength(1)
    expect(find.mock.calls.filter(([entity]) => entity === CommunicationChannel)).toHaveLength(1)
    expect(find.mock.calls.filter(([entity]) => entity === MessageReaction)).toHaveLength(1)
  })

  it('denies _reactions when the channel thread is assigned to another operator and allows the assignee', async () => {
    const reassigned = setupChannelReadCtx({
      mappings: [{ messageThreadId: 't1', channelId: 'ch-shared', assignedUserId: 'colleague-1' }],
    })
    const deniedOut = (await enricher.enrichMany!([{ id: 'm1' }] as any, reassigned.ctx)) as any[]
    expect(deniedOut[0]._reactions).toEqual([])
    expect(reassigned.find.mock.calls.some(([entity]) => entity === MessageReaction)).toBe(false)

    const assignedToSelf = setupChannelReadCtx({
      mappings: [{ messageThreadId: 't1', channelId: 'ch-shared', assignedUserId: 'EMPLOYEE-1' }],
    })
    const allowedOut = (await enricher.enrichMany!([{ id: 'm1' }] as any, assignedToSelf.ctx)) as any[]
    expect(allowedOut[0]._reactions).toEqual([
      expect.objectContaining({ emoji: '🔥', count: 1, reactedByMe: true, myReactionId: 'r-own' }),
    ])

    const mixed = setupChannelReadCtx({
      mappings: [
        { messageThreadId: 't1', channelId: 'ch-shared', assignedUserId: null },
        { messageThreadId: 't1', channelId: 'ch-shared', assignedUserId: 'colleague-1' },
      ],
    })
    const mixedOut = (await enricher.enrichMany!([{ id: 'm1' }] as any, mixed.ctx)) as any[]
    expect(mixedOut[0]._reactions).toEqual([])
    expect(mixed.find.mock.calls.some(([entity]) => entity === MessageReaction)).toBe(false)
  })

  it('excludes unsent drafts from channel-thread reaction fallback queries (#13912)', async () => {
    const { ctx, find } = setupChannelReadCtx({ messages: [] })
    const out = (await enricher.enrichMany!([{ id: 'm1' }] as any, ctx)) as any[]
    expect(out[0]._reactions).toEqual([])
    const messageCall = find.mock.calls.find(([entity]) => entity === Message)
    expect(messageCall?.[1]).toMatchObject({
      deletedAt: null,
      isDraft: false,
      visibility: 'public',
    })
  })
})
