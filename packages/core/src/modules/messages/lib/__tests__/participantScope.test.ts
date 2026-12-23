import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
  type SqlBool,
} from 'kysely'
import {
  applyMessageParticipantScope,
  buildAuthorSenderClause,
  channelInboxWideningClause,
  type ChannelInboxPredicate,
  type InboundMessagePredicate,
  type MessagesParticipantScopeDatabase,
} from '../participantScope'
import { SYSTEM_SENDER_USER_ID } from '../constants'

// A minimal recording Kysely builder: it captures the join conditions and the
// expression terms the helper emits so the participant-scope predicate can be
// asserted without a live database.
function makeRecorder() {
  const joinOnRefCalls: unknown[][] = []
  const joinOnCalls: unknown[][] = []
  const expressionCalls: unknown[][] = []
  const joinBuilder: any = {
    onRef: (...args: unknown[]) => { joinOnRefCalls.push(args); return joinBuilder },
    on: (...args: unknown[]) => { joinOnCalls.push(args); return joinBuilder },
  }
  const expressionBuilder: any = (...args: unknown[]) => { expressionCalls.push(args); return args }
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
    execute: async () => [] as Array<{ id: string }>,
  }
  return { query, joinOnRefCalls, joinOnCalls, expressionCalls }
}

describe('applyMessageParticipantScope (#4133, #13873)', () => {
  it('joins message_recipients on the current user, excluding soft-deleted rows', () => {
    const recorder = makeRecorder()
    applyMessageParticipantScope(recorder.query.selectFrom('messages as m'), 'user-1')

    expect(recorder.joinOnRefCalls).toContainEqual(['m.id', '=', 'r.message_id'])
    expect(recorder.joinOnCalls).toContainEqual(['r.recipient_user_id', '=', 'user-1'])
    // Recipient soft-delete is part of the shared visibility boundary — it lives
    // in the helper, not the call sites, so it cannot drift.
    expect(recorder.joinOnCalls).toContainEqual(['r.deleted_at', 'is', null])
  })

  it('scopes visibility to genuine author sender (excluding technical senders) OR matched non-draft recipient (#13912)', () => {
    const recorder = makeRecorder()
    applyMessageParticipantScope(recorder.query.selectFrom('messages as m'), 'user-1')

    expect(recorder.expressionCalls).toContainEqual(['m.sender_user_id', '=', 'user-1'])
    expect(recorder.expressionCalls).toContainEqual(['m.sender_user_id', '!=', SYSTEM_SENDER_USER_ID])
    expect(recorder.expressionCalls).toContainEqual(['m.idempotency_key', 'like', 'cc:%'])
    expect(recorder.expressionCalls).toContainEqual(['r.message_id', 'is not', null])
    expect(recorder.expressionCalls).toContainEqual(['m.is_draft', '=', false])
  })

  it('requires m.is_draft = false on the recipient branch so drafts stay author-only (#13912)', () => {
    const { sql: text, parameters } = compileScope('user-1')

    expect(text).toMatch(/\("r"\."message_id" is not null and "m"\."is_draft" = \$\d+\)/)
    expect(parameters).toContain(false)
  })

  it('emits NULL-safe technical-sender exclusion and optional inbound predicate in SQL (#13873)', () => {
    const inboundPredicate: InboundMessagePredicate = () => sql<SqlBool>`inbound_link(m.id)`
    const compiled = compileDb()
      .selectFrom('messages as m')
      .select('m.id')
      .where((eb) => buildAuthorSenderClause(eb, 'user-42', inboundPredicate))
      .compile()
    const text = compiled.sql.replace(/\s+/g, ' ')

    expect(text).toContain('"m"."sender_user_id" = $1')
    expect(text).toContain('"m"."sender_user_id" != $2')
    expect(text).toContain('"m"."source_entity_type" is null')
    expect(text).toContain('"m"."idempotency_key" is null')
    expect(text).toContain('not "m"."idempotency_key" like $')
    expect(text).toContain('not inbound_link(m.id)')
    expect(compiled.parameters).toEqual([
      'user-42',
      SYSTEM_SENDER_USER_ID,
      'communication_channels.external_conversation',
      'cc:%',
    ])
  })
})

function compileDb() {
  return new Kysely<MessagesParticipantScopeDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
    },
  })
}

function compileScope(
  userId: string,
  predicate?: ChannelInboxPredicate | null,
  inboundPredicate?: InboundMessagePredicate | null,
) {
  const compiled = applyMessageParticipantScope(
    compileDb().selectFrom('messages as m'),
    userId,
    predicate,
    inboundPredicate,
  )
    .select('m.id')
    .compile()
  return { sql: compiled.sql.replace(/\s+/g, ' '), parameters: compiled.parameters }
}

describe('applyMessageParticipantScope — channel-inbox widening (#6106)', () => {
  const hubPredicate = () => sql<SqlBool>`hub_predicate(m.id)`

  it('keeps the participant-only rule when no predicate is given', () => {
    const { sql: text } = compileScope('user-1')

    expect(text).not.toContain('hub_predicate')
    expect(text).not.toContain('"visibility"')
  })

  it('keeps the participant-only rule for a null predicate', () => {
    expect(compileScope('user-1', null).sql).not.toContain('hub_predicate')
  })

  it('excludes inbound channel messages from the sender branch when inbound predicate is provided (#13873)', () => {
    const inboundPredicate: InboundMessagePredicate = () => sql<SqlBool>`inbound_link(m.id)`
    const { sql: text } = compileScope('user-1', null, inboundPredicate)

    expect(text).toContain('not inbound_link(m.id)')
  })

  it('adds the widening as a third OR branch next to sender and non-draft recipient', () => {
    const { sql: text } = compileScope('user-1', hubPredicate)

    expect(text).toMatch(/"m"\."sender_user_id" = \$\d+/)
    expect(text).toMatch(/\("r"\."message_id" is not null and "m"\."is_draft" = \$\d+\)/)
    expect(text).toMatch(/\("r"\."message_id" is not null and "m"\."is_draft" = \$\d+\) or \("m"\."is_draft" = \$\d+ and "m"\."visibility" = \$\d+ and/)
    expect(text).toContain('hub_predicate(m.id)')
  })

  it('excludes drafts from channelInboxWideningClause (#13912)', () => {
    const compiled = compileDb()
      .selectFrom('messages as m')
      .select('m.id')
      .where((eb) => channelInboxWideningClause(eb, 'user-9', hubPredicate))
      .compile()

    expect(compiled.sql).toContain('"m"."is_draft" = $1')
    expect(compiled.parameters[0]).toBe(false)
  })

  it('confines the widening to public external-conversation messages', () => {
    const { parameters } = compileScope('user-1', hubPredicate)

    expect(parameters).toContain('public')
    expect(parameters).toContain('communication_channels.external_conversation')
  })

  it('widens only when the caller has no recipient row at all, deleted rows included', () => {
    const { sql: text } = compileScope('user-1', hubPredicate)

    const notExists = text.match(/not exists \(select 1 as "one" from "message_recipients" as "rx" where [^)]*\)/)
    expect(notExists).not.toBeNull()
    expect(notExists![0]).toContain('"rx"."message_id" = "m"."id"')
    expect(notExists![0]).toContain('"rx"."recipient_user_id" = $')
    // The join keeps its deleted_at filter; the NOT EXISTS must not — otherwise a
    // message the caller deleted would reappear through the widened branch.
    expect(notExists![0]).not.toContain('deleted_at')
  })

  it('exposes the same clause for the list route, the counter and the recipient helper', () => {
    const compiled = compileDb()
      .selectFrom('messages as m')
      .select('m.id')
      .where((eb) => channelInboxWideningClause(eb, 'user-9', hubPredicate))
      .compile()

    expect(compiled.sql).toContain('hub_predicate(m.id)')
    expect(compiled.parameters).toEqual(
      expect.arrayContaining(['public', 'communication_channels.external_conversation', 'user-9']),
    )
  })
})
