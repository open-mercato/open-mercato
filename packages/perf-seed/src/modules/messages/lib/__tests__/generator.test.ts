import { createHash } from 'node:crypto'
import {
  buildBatch,
  buildThreadBundle,
  parseAnchorDate,
  planThread,
  resolveThreadCount,
} from '../generator'
import { messageActionDataSchema } from '@open-mercato/core/modules/messages/data/validators'
import {
  BODY_SNIPPETS,
  MESSAGE_PRIORITIES,
  MESSAGE_STATUSES,
  OBJECT_ENTITY_SPECS,
  PERF_PROFILES,
  REGISTERED_MESSAGE_TYPES,
  REPLY_SNIPPETS,
  SUBJECT_KEYWORDS,
  SUBJECT_PREFIX_HEADS,
  THREAD_BUCKETS,
} from '../profile'
import { MESSAGE_SEED_TABLES, type GeneratorContext } from '../types'

const SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

const OTHER_ORG_SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '33333333-3333-4333-8333-333333333333',
}

const OWNERS = [
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5',
]

const stubHashToken = (raw: string) => createHash('sha256').update(`test:${raw}`).digest('hex')

function makeCtx(overrides: Partial<GeneratorContext> = {}): GeneratorContext {
  const profile = PERF_PROFILES['perf-v1']
  const tier = overrides.tier ?? 'XS'
  return {
    profile,
    tier,
    seed: 42,
    anchor: parseAnchorDate('2026-11-26'),
    scope: SCOPE,
    threadCount: overrides.threadCount ?? resolveThreadCount(profile, tier, 0.1),
    refs: { owners: OWNERS },
    hashToken: stubHashToken,
    ...overrides,
  }
}

describe('messages perfSeed generator', () => {
  it('is strictly deterministic across repeated runs and chunk boundaries', () => {
    const ctx = makeCtx()
    const full = buildBatch(ctx, 0, ctx.threadCount)
    const repeat = buildBatch(ctx, 0, ctx.threadCount)
    expect(repeat).toEqual(full)

    const splitA = buildBatch(ctx, 0, 10)
    const splitB = buildBatch(ctx, 10, ctx.threadCount)
    for (const table of MESSAGE_SEED_TABLES) {
      expect([...splitA.rows[table], ...splitB.rows[table]]).toEqual(full.rows[table])
    }
  })

  it('interleaves every type, status, priority, bucket, visibility, and table at --tier XS --scale 0.1', () => {
    const ctx = makeCtx()
    expect(ctx.threadCount).toBe(25)
    const batch = buildBatch(ctx, 0, ctx.threadCount)

    for (const table of MESSAGE_SEED_TABLES) {
      expect(batch.rows[table].length).toBeGreaterThan(0)
    }

    const types = new Set(batch.rows.messages.map((row) => String(row.type)))
    const statuses = new Set(batch.rows.messages.map((row) => String(row.status)))
    const priorities = new Set(batch.rows.messages.map((row) => String(row.priority)))
    const visibilities = new Set(batch.rows.messages.map((row) => String(row.visibility)))
    const buckets = new Set(
      Array.from({ length: ctx.threadCount }, (_, index) => planThread(ctx, index).bucket),
    )

    for (const type of REGISTERED_MESSAGE_TYPES) expect(types.has(type)).toBe(true)
    for (const status of MESSAGE_STATUSES) expect(statuses.has(status)).toBe(true)
    for (const priority of MESSAGE_PRIORITIES) expect(priorities.has(priority)).toBe(true)
    for (const bucket of THREAD_BUCKETS) expect(buckets.has(bucket)).toBe(true)
    expect(visibilities.has('internal')).toBe(true)
    expect(visibilities.has('public')).toBe(true)
  })

  it('enforces domain invariants and unique constraints across all 9 tables', () => {
    const ctx = makeCtx()
    const batch = buildBatch(ctx, 0, ctx.threadCount)

    const messageById = new Map(batch.rows.messages.map((row) => [String(row.id), row]))
    const idempotencyKeys = new Set<string>()
    for (const row of batch.rows.messages) {
      const status = String(row.status)
      if (status === 'sent') {
        expect(row.is_draft).toBe(false)
        expect(row.sent_at).toBeInstanceOf(Date)
        expect(row.thread_id).toBeTruthy()
      } else {
        expect(row.is_draft).toBe(true)
        expect(row.sent_at).toBeNull()
        if (status === 'scheduled' || status === 'releasing') {
          expect(row.scheduled_at).toBeInstanceOf(Date)
          const scheduled = row.scheduled_at as Date
          expect(scheduled.getTime()).toBeGreaterThan(ctx.anchor.getTime())
          expect(scheduled.getUTCSeconds()).toBe(0)
          expect(scheduled.getUTCMilliseconds()).toBe(0)
        }
      }
      if (row.idempotency_key) {
        const key = String(row.idempotency_key)
        expect(idempotencyKeys.has(key)).toBe(false)
        idempotencyKeys.add(key)
      }
    }

    // messages.defaultWithObjects objects must never carry action fields
    for (const obj of batch.rows.message_objects) {
      const parent = messageById.get(String(obj.message_id))
      expect(parent).toBeDefined()
      if (parent?.type === 'messages.defaultWithObjects') {
        expect(obj.action_required).toBe(false)
        expect(obj.action_type).toBeNull()
        expect(obj.action_label).toBeNull()
      }
      expect(typeof obj.entity_snapshot).toBe('string')
      expect(() => JSON.parse(String(obj.entity_snapshot))).not.toThrow()
    }

    // Unique (message_id, recipient_user_id) in message_recipients
    const recipientPairs = new Set<string>()
    for (const row of batch.rows.message_recipients) {
      const key = `${String(row.message_id)}|${String(row.recipient_user_id)}`
      expect(recipientPairs.has(key)).toBe(false)
      recipientPairs.add(key)
    }

    // Unique (message_id, recipient_user_id) in message_channel_inbox_states
    const inboxPairs = new Set<string>()
    for (const row of batch.rows.message_channel_inbox_states) {
      const key = `${String(row.message_id)}|${String(row.recipient_user_id)}`
      expect(inboxPairs.has(key)).toBe(false)
      inboxPairs.add(key)
    }

    // Globally unique tokens in message_access_tokens
    const tokens = new Set<string>()
    for (const row of batch.rows.message_access_tokens) {
      const token = String(row.token)
      expect(tokens.has(token)).toBe(false)
      tokens.add(token)
    }

    // Unique message_id in message_confirmations
    const confirmedMessages = new Set<string>()
    for (const row of batch.rows.message_confirmations) {
      const messageId = String(row.message_id)
      expect(confirmedMessages.has(messageId)).toBe(false)
      confirmedMessages.add(messageId)
      const parent = messageById.get(messageId)
      expect(parent?.type).toBe('messages.confirmation')
      expect(parent?.action_taken).toBe('confirmation')
      expect(typeof parent?.action_result).toBe('string')
    }

    // Unique (message_id, role, email_hash) in message_external_participants
    const participantKeys = new Set<string>()
    for (const row of batch.rows.message_external_participants) {
      const key = `${String(row.message_id)}|${String(row.role)}|${String(row.email_hash)}`
      expect(participantKeys.has(key)).toBe(false)
      participantKeys.add(key)
    }

    // Unique (tenant_id, utc_day, recipient_hash) in message_external_recipient_days
    const recipientDays = new Set<string>()
    for (const row of batch.rows.message_external_recipient_days) {
      expect(row).not.toHaveProperty('organization_id')
      const key = `${String(row.tenant_id)}|${String(row.utc_day)}|${String(row.recipient_hash)}`
      expect(recipientDays.has(key)).toBe(false)
      recipientDays.add(key)
    }

    // Unique (scope, tenant_id, subject_id, window_start) in message_external_email_windows
    const windows = new Set<string>()
    for (const row of batch.rows.message_external_email_windows) {
      expect(row).not.toHaveProperty('organization_id')
      const key = `${String(row.scope)}|${String(row.tenant_id)}|${String(row.subject_id)}|${String(row.window_start)}`
      expect(windows.has(key)).toBe(false)
      windows.add(key)
      expect(Number(row.window_start)).toBeGreaterThan(0)
      expect(Number(row.window_start)).toBeLessThan(2_147_483_647)
    }
  })

  it('derives disjoint globally unique keys across different organizations in the same tenant', () => {
    const batchA = buildBatch(makeCtx({ scope: SCOPE }), 0, 25)
    const batchB = buildBatch(makeCtx({ scope: OTHER_ORG_SCOPE }), 0, 25)

    const tokensA = new Set(batchA.rows.message_access_tokens.map((row) => String(row.token)))
    for (const row of batchB.rows.message_access_tokens) {
      expect(tokensA.has(String(row.token))).toBe(false)
    }

    const idempA = new Set(
      batchA.rows.messages.map((row) => row.idempotency_key).filter(Boolean).map(String),
    )
    for (const row of batchB.rows.messages) {
      if (row.idempotency_key) expect(idempA.has(String(row.idempotency_key))).toBe(false)
    }

    const daysA = new Set(
      batchA.rows.message_external_recipient_days.map(
        (row) => `${String(row.tenant_id)}|${String(row.utc_day)}|${String(row.recipient_hash)}`,
      ),
    )
    for (const row of batchB.rows.message_external_recipient_days) {
      const key = `${String(row.tenant_id)}|${String(row.utc_day)}|${String(row.recipient_hash)}`
      expect(daysA.has(key)).toBe(false)
    }
  })

  it('handles a single-owner tenant without failing or dropping internal recipients', () => {
    const ctx = makeCtx({ refs: { owners: [OWNERS[0]!] }, threadCount: 12 })
    const bundle = buildThreadBundle(ctx, 0)
    expect(bundle.rows.messages.length).toBeGreaterThan(0)
    expect(bundle.rows.message_recipients.length).toBeGreaterThan(0)
    expect(bundle.rows.message_recipients[0]?.recipient_user_id).toBe(OWNERS[0])
  })

  it('emits only registered message object specs on allowed message types and valid action_data payloads', () => {
    const allowedObjectSpecs = new Map<string, Set<string>>([
      ['sales:order', new Set(['view'])],
      ['sales:quote', new Set(['view'])],
      ['customers:company', new Set(['view'])],
      ['catalog:product', new Set(['view'])],
    ])
    const allowedMessageTypesForObjects = new Set(['default', 'messages.defaultWithObjects'])

    for (const spec of OBJECT_ENTITY_SPECS) {
      const actions = allowedObjectSpecs.get(`${spec.entityModule}:${spec.entityType}`)
      expect(actions).toBeDefined()
      expect(actions?.has(spec.actionType)).toBe(true)
    }

    const ctx = makeCtx({ threadCount: 40 })
    const batch = buildBatch(ctx, 0, 40)
    const messageById = new Map(batch.rows.messages.map((row) => [String(row.id), row]))

    expect(batch.rows.message_objects.length).toBeGreaterThan(0)
    for (const obj of batch.rows.message_objects) {
      const parent = messageById.get(String(obj.message_id))
      expect(parent).toBeDefined()
      expect(allowedMessageTypesForObjects.has(String(parent?.type))).toBe(true)
      const actions = allowedObjectSpecs.get(`${String(obj.entity_module)}:${String(obj.entity_type)}`)
      expect(actions).toBeDefined()
      if (obj.action_type) {
        expect(actions?.has(String(obj.action_type))).toBe(true)
      }
    }

    let validatedActionDataCount = 0
    for (const msg of batch.rows.messages) {
      if (msg.type === 'messages.confirmation') {
        expect(msg.action_data).toBeNull()
      }
      if (msg.action_data != null) {
        const parsed = messageActionDataSchema.safeParse(JSON.parse(String(msg.action_data)))
        expect(parsed.success).toBe(true)
        validatedActionDataCount += 1
      }
    }
    expect(validatedActionDataCount).toBeGreaterThan(0)
  })

  it('orders reply timestamps strictly monotonically within every multi-message thread and keeps body snippets disjoint from search keywords/prefixes', () => {
    const ctx = makeCtx({ threadCount: 40 })
    let multiMessageThreads = 0
    for (let i = 0; i < 40; i += 1) {
      const bundle = buildThreadBundle(ctx, i)
      const msgs = bundle.rows.messages
      if (msgs.length > 1) {
        multiMessageThreads += 1
        for (let idx = 1; idx < msgs.length; idx += 1) {
          const prevCreated = (msgs[idx - 1]!.created_at as Date).getTime()
          const currCreated = (msgs[idx]!.created_at as Date).getTime()
          expect(currCreated).toBeGreaterThan(prevCreated)
          if (msgs[idx - 1]!.sent_at && msgs[idx]!.sent_at) {
            expect((msgs[idx]!.sent_at as Date).getTime()).toBeGreaterThan((msgs[idx - 1]!.sent_at as Date).getTime())
          }
        }
      }
    }
    expect(multiMessageThreads).toBeGreaterThan(0)

    const terms = [...SUBJECT_KEYWORDS, ...SUBJECT_PREFIX_HEADS].map((term) => term.toLowerCase())
    for (const snippet of [...BODY_SNIPPETS, ...REPLY_SNIPPETS]) {
      const lowered = snippet.toLowerCase()
      for (const term of terms) {
        expect(lowered).not.toContain(term)
      }
    }
  })
})
