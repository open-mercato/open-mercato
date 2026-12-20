import type { EntityManager } from '@mikro-orm/postgresql'
import { privacyModuleDeclarationSchema } from '@open-mercato/shared/modules/privacy'
import type { PrivacyRequest } from '@open-mercato/shared/modules/privacy'
import {
  AssistedSellingMessage,
  AssistedSellingParticipant,
  AssistedSellingProposal,
  AssistedSellingThread,
} from '../data/entities'
import privacy from '../privacy'
import { createAssistedSellingPrivacyHandler } from '../lib/privacy'
import { createConversationStore } from '../lib/__tests__/conversationStore'

type Row = Record<string, unknown>
type Where = Record<string, unknown>

const tables = new Map<unknown, Row[]>()
const decryptionScopes: Array<Record<string, unknown> | undefined> = []

function matches(row: Row, where: Where): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === '$or') return (condition as Where[]).some((part) => matches(row, part))
    if (key === '$and') return (condition as Where[]).every((part) => matches(row, part))
    const value = row[key] ?? null
    if (condition && typeof condition === 'object' && !(condition instanceof Date) && '$in' in condition) {
      return ((condition as { $in: unknown[] }).$in).includes(value)
    }
    return value === (condition ?? null)
  })
}

const mockEmit = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../events', () => ({ emitAssistedSellingEvent: (...args: unknown[]) => mockEmit(...args) }))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async (em: { find?: (...args: unknown[]) => Promise<Row[]> }, entity: unknown, where: Where, options: unknown, scope?: Record<string, unknown>) => {
    decryptionScopes.push(scope)
    if (typeof em?.find === 'function') return em.find(entity, where, options)
    return (tables.get(entity) ?? []).filter((row) => matches(row, where))
  }),
}))

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '99999999-9999-4999-8999-999999999999'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const PORTAL_USER = '44444444-4444-4444-8444-444444444444'
const PERSON = '55555555-5555-4555-8555-555555555555'
const REP = '66666666-6666-4666-8666-666666666666'
const OTHER_REP = '77777777-7777-4777-8777-777777777777'

const at = new Date('2026-12-01T10:00:00.000Z')

function thread(id: string, extra: Row = {}): Row {
  return {
    id,
    tenantId: TENANT_A,
    organizationId: ORG_A,
    storeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    buyerCartId: `${id.slice(0, 35)}c`,
    customerId: null,
    customerUserId: null,
    status: 'open',
    modeSnapshot: 'rep',
    assignedActorId: null,
    lastActivityAt: at,
    createdAt: at,
    updatedAt: at,
    deletedAt: null,
    ...extra,
  }
}

function participant(id: string, threadId: string, extra: Row): Row {
  return { id, threadId, tenantId: TENANT_A, organizationId: ORG_A, joinedAt: at, createdAt: at, updatedAt: at, deletedAt: null, ...extra }
}

function message(id: string, threadId: string, participantId: string | null, body: string, extra: Row = {}): Row {
  return {
    id,
    threadId,
    participantId,
    body,
    bodyFormat: 'text',
    tenantId: TENANT_A,
    organizationId: ORG_A,
    sentAt: at,
    createdAt: at,
    updatedAt: at,
    deletedAt: null,
    aiInputFlaggedAt: null,
    aiReadByTurnId: null,
    ...extra,
  }
}

function proposal(id: string, threadId: string, extra: Row = {}): Row {
  return {
    id,
    threadId,
    tenantId: TENANT_A,
    organizationId: ORG_A,
    proposalCartId: `${id.slice(0, 35)}d`,
    targetCartId: `${threadId.slice(0, 35)}c`,
    authoredByActorType: 'rep',
    authoredByActorId: REP,
    approvedByActorId: null,
    status: 'published',
    publishedAt: at,
    expiresAt: at,
    idempotencyKey: 'key-1',
    requestDigest: 'digest',
    responseSnapshot: { lines: [{ unitPriceNet: '10.00' }] },
    createdAt: at,
    updatedAt: at,
    deletedAt: null,
    ...extra,
  }
}

const T1 = 'b1000000-0000-4000-8000-000000000001'
const T2 = 'b1000000-0000-4000-8000-000000000002'
const T3 = 'b1000000-0000-4000-8000-000000000003'
const T4 = 'b1000000-0000-4000-8000-000000000004'
const T5 = 'b1000000-0000-4000-8000-000000000005'

function seed() {
  tables.clear()
  decryptionScopes.length = 0
  tables.set(AssistedSellingThread, [
    thread(T1, { customerUserId: PORTAL_USER, customerId: PERSON, assignedActorId: REP }),
    thread(T2, { customerId: PERSON }),
    thread(T3, { organizationId: ORG_B, customerUserId: PORTAL_USER }),
    thread(T4, { tenantId: TENANT_B, customerUserId: PORTAL_USER, customerId: PERSON, assignedActorId: REP }),
    thread(T5),
  ])
  tables.set(AssistedSellingParticipant, [
    participant('c1000000-0000-4000-8000-000000000001', T1, { actorType: 'rep', actorId: REP, displayName: 'Anna Rep' }),
    participant('c1000000-0000-4000-8000-000000000002', T1, { actorType: 'buyer', actorId: PORTAL_USER, displayName: null }),
    participant('c1000000-0000-4000-8000-000000000003', T5, { actorType: 'buyer', actorId: PORTAL_USER, displayName: null }),
    participant('c1000000-0000-4000-8000-000000000004', T5, { actorType: 'rep', actorId: OTHER_REP, displayName: 'Other Rep' }),
    participant('c1000000-0000-4000-8000-000000000005', T4, { tenantId: TENANT_B, actorType: 'rep', actorId: REP, displayName: 'Tenant B Rep' }),
  ])
  tables.set(AssistedSellingMessage, [
    message('d1000000-0000-4000-8000-000000000001', T1, 'c1000000-0000-4000-8000-000000000001', 'Four more units get the tier price'),
    message('d1000000-0000-4000-8000-000000000002', T5, 'c1000000-0000-4000-8000-000000000004', 'Hello from another rep'),
    message('d1000000-0000-4000-8000-000000000003', T4, 'c1000000-0000-4000-8000-000000000005', 'Tenant B text', { tenantId: TENANT_B }),
  ])
  tables.set(AssistedSellingProposal, [
    proposal('e1000000-0000-4000-8000-000000000001', T1),
    proposal('e1000000-0000-4000-8000-000000000002', T5, { authoredByActorId: OTHER_REP, approvedByActorId: REP }),
  ])
}

const handler = createAssistedSellingPrivacyHandler({} as EntityManager)

function request(kind: string, id: string, scope: PrivacyRequest['scope'] = { tenantId: TENANT_A }): PrivacyRequest {
  return { scope, subject: { kind, id }, lookup: {} }
}

type ExportedThread = Record<string, unknown> & {
  participants: Row[]
  messages: Row[]
  proposals: Row[]
}

describe('assisted_selling privacy declaration', () => {
  it('validates and claims the four conversation tables with export and erase', () => {
    expect(() => privacyModuleDeclarationSchema.parse(privacy)).not.toThrow()
    const [conversations] = privacy.dataClasses
    expect(conversations).toMatchObject({
      id: 'assisted_selling.conversations',
      handler: 'assistedSellingPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      capabilities: ['export', 'erase'],
      subjectKinds: ['customer_accounts:user', 'customers:person', 'auth:user'],
      identifierKinds: ['portal_user_id', 'person_id', 'user_id'],
    })
    expect(conversations.retentionPolicy?.mode).toBe('controller_managed')
    expect(Object.keys(privacy.exemptTables ?? {})).toEqual(['assisted_selling_store_settings'])
  })

  it('serves erasure through the handler', () => {
    expect(handler.eraseSubject).toEqual(expect.any(Function))
  })
})

describe('assisted_selling privacy handler', () => {
  beforeEach(seed)

  it('finds each subject kind by its identifier within the tenant', async () => {
    const subjects = await handler.findSubjects!(
      { tenantId: TENANT_A },
      {
        identifiers: [
          { kind: 'portal_user_id', value: PORTAL_USER },
          { kind: 'person_id', value: PERSON },
          { kind: 'user_id', value: REP },
          { kind: 'user_id', value: 'not-a-uuid' },
        ],
      },
    )
    expect(subjects).toEqual(
      expect.arrayContaining([
        { kind: 'customer_accounts:user', id: PORTAL_USER },
        { kind: 'customers:person', id: PERSON },
        { kind: 'auth:user', id: REP },
      ]),
    )
    expect(subjects).toHaveLength(3)
  })

  it('exports a portal user its own threads with participants, decrypted messages and proposal metadata', async () => {
    const result = await handler.exportSubject(request('customer_accounts:user', PORTAL_USER))
    expect(result.sections.map((section) => section.key)).toEqual(['assisted_selling_threads'])
    const records = result.sections[0].records as ExportedThread[]
    expect(records.map((record) => record.id).sort()).toEqual([T1, T3, T5].sort())
    const first = records.find((record) => record.id === T1)!
    expect(first.organizationId).toBe(ORG_A)
    expect(first.participants).toHaveLength(2)
    expect(first.messages.map((row) => row.body)).toEqual(['Four more units get the tier price'])
    expect(first.proposals).toHaveLength(1)
    expect(first.proposals[0]).not.toHaveProperty('requestDigest')
    expect(first.proposals[0]).not.toHaveProperty('responseSnapshot')
    expect(JSON.stringify(result)).not.toContain('Tenant B')
    expect(JSON.stringify(result)).not.toContain('unitPriceNet')
    for (const record of records) {
      for (const row of [record, ...record.participants, ...record.messages, ...record.proposals]) {
        expect(row.organizationId).toEqual(expect.any(String))
      }
    }
  })

  it('exports a person only the threads keyed on their customer id', async () => {
    const result = await handler.exportSubject(request('customers:person', PERSON))
    const records = result.sections[0].records as ExportedThread[]
    expect(records.map((record) => record.id).sort()).toEqual([T1, T2].sort())
  })

  it('keeps another organization out when the scope carries one', async () => {
    const result = await handler.exportSubject(
      request('customer_accounts:user', PORTAL_USER, { tenantId: TENANT_A, organizationId: ORG_A }),
    )
    const records = result.sections[0].records as ExportedThread[]
    expect(records.map((record) => record.id)).not.toContain(T3)
    expect(decryptionScopes.every((scope) => scope?.organizationId === ORG_A)).toBe(true)
  })

  it('exports a staff user their rep rows, authored messages, assigned threads and authored or approved proposals', async () => {
    const result = await handler.exportSubject(request('auth:user', REP))
    const byKey = Object.fromEntries(result.sections.map((section) => [section.key, section.records]))
    expect(byKey.assisted_selling_participants.map((row) => row.id)).toEqual(['c1000000-0000-4000-8000-000000000001'])
    expect(byKey.assisted_selling_messages.map((row) => row.body)).toEqual(['Four more units get the tier price'])
    expect(byKey.assisted_selling_threads.map((row) => row.id)).toEqual([T1])
    expect(byKey.assisted_selling_proposals.map((row) => row.id).sort()).toEqual([
      'e1000000-0000-4000-8000-000000000001',
      'e1000000-0000-4000-8000-000000000002',
    ])
    expect(JSON.stringify(result)).not.toContain('Hello from another rep')
    expect(JSON.stringify(result)).not.toContain('Tenant B')
  })

  it('exports nothing for another tenant and counts per subject', async () => {
    const otherTenant = await handler.exportSubject(request('auth:user', OTHER_REP, { tenantId: TENANT_B }))
    expect(otherTenant.sections).toEqual([])
    expect(await handler.countSubject!(request('customers:person', PERSON))).toEqual({
      sections: [{ key: 'assisted_selling_threads', records: 2 }],
      files: 0,
    })
    expect(await handler.exportSubject(request('customers:person', 'not-a-uuid'))).toEqual({ sections: [] })
    expect(await handler.exportSubject(request('sales:order', PERSON))).toEqual({ sections: [] })
  })
})

describe('assisted_selling privacy erasure (§5.10, RL-45)', () => {
  function seededStore() {
    seed()
    return createConversationStore({
      threads: tables.get(AssistedSellingThread),
      participants: tables.get(AssistedSellingParticipant),
      messages: tables.get(AssistedSellingMessage),
      proposals: [
        ...(tables.get(AssistedSellingProposal) ?? []).map((row) => ({ ...row, rejectionReason: 'too expensive' })),
        proposal('e1000000-0000-4000-8000-000000000003', T4, { tenantId: TENANT_B, authoredByActorId: REP, rejectionReason: 'Tenant B reason' }),
      ],
    })
  }

  function live(store: ReturnType<typeof seededStore>) {
    return store.rows(AssistedSellingThread).filter((row) => row.deletedAt === null).map((row) => row.id)
  }

  beforeEach(() => mockEmit.mockClear())

  it('counts a buyer erase on a dry run and writes nothing', async () => {
    const store = seededStore()
    const result = await createAssistedSellingPrivacyHandler(store.em).eraseSubject!(
      request('customer_accounts:user', PORTAL_USER),
      { dryRun: true, mode: 'hard_delete' },
    )
    expect(result.tableBreakdown).toEqual([
      { table: 'assisted_selling_threads', action: 'delete', count: 3 },
      { table: 'assisted_selling_participants', action: 'delete', count: 4 },
      { table: 'assisted_selling_messages', action: 'delete', count: 2 },
      { table: 'assisted_selling_proposals', action: 'anonymize', count: 2 },
    ])
    expect(result).toMatchObject({ deleted: 9, anonymized: 2, blockers: [] })
    expect(result.deletedRefs).toEqual(expect.arrayContaining([
      { entityType: 'assisted_selling:assisted_selling_thread', recordId: T1, organizationId: ORG_A },
      { entityType: 'assisted_selling:assisted_selling_message', recordId: 'd1000000-0000-4000-8000-000000000001', organizationId: ORG_A },
    ]))
    expect(store.em.nativeUpdate).not.toHaveBeenCalled()
    expect(store.em.nativeDelete).not.toHaveBeenCalled()
    expect(live(store)).toHaveLength(5)
  })

  it('erases every thread of a portal user through the erase routine, keeping proposals and other tenants', async () => {
    const store = seededStore()
    await createAssistedSellingPrivacyHandler(store.em).eraseSubject!(request('customer_accounts:user', PORTAL_USER), { dryRun: false })

    expect(live(store)).toEqual([T2, T4])
    expect(store.rows(AssistedSellingMessage).map((row) => row.body)).toEqual(['Tenant B text'])
    expect(store.rows(AssistedSellingProposal).map((row) => [row.id, row.rejectionReason])).toEqual([
      ['e1000000-0000-4000-8000-000000000001', null],
      ['e1000000-0000-4000-8000-000000000002', null],
      ['e1000000-0000-4000-8000-000000000003', 'Tenant B reason'],
    ])
    expect(mockEmit.mock.calls.map(([, payload]) => (payload as { threadId: string }).threadId).sort()).toEqual([T1, T3, T5].sort())
    expect(mockEmit).toHaveBeenCalledWith(
      'assisted_selling.thread.closed',
      { threadId: T3, tenantId: TENANT_A, organizationId: ORG_B, reason: 'erased' },
      { tenantId: TENANT_A, organizationId: ORG_B },
    )
  })

  it('keeps another organization out of a person erase when the scope names one', async () => {
    const store = seededStore()
    await createAssistedSellingPrivacyHandler(store.em).eraseSubject!(
      request('customer_accounts:user', PORTAL_USER, { tenantId: TENANT_A, organizationId: ORG_B }),
      { dryRun: false },
    )
    expect(live(store)).toEqual([T1, T2, T4, T5])
  })

  it('runs the write through the erase receipt and emits only after it returns', async () => {
    const store = seededStore()
    const order: string[] = []
    mockEmit.mockImplementation(async () => {
      order.push('emit')
    })
    const withReceipt = jest.fn(async (kind: string, mutate: (tx: EntityManager) => Promise<unknown>) => {
      const result = await mutate(store.em)
      order.push(`receipt:${kind}`)
      return result
    })
    await createAssistedSellingPrivacyHandler({} as EntityManager).eraseSubject!(request('customers:person', PERSON), {
      dryRun: false,
      execution: { runId: 'run', receiptId: 'receipt', leaseToken: 'lease', withReceipt: withReceipt as never },
    })
    expect(withReceipt).toHaveBeenCalledWith('erase', expect.any(Function))
    expect(live(store)).toEqual([T3, T4, T5])
    expect(order).toEqual(['receipt:erase', 'emit', 'emit'])
    mockEmit.mockImplementation(async () => undefined)
  })

  it('blocks a strict hard delete of a staff subject on retained references and writes nothing', async () => {
    const store = seededStore()
    const subject = { kind: 'auth:user', id: REP }
    const result = await createAssistedSellingPrivacyHandler(store.em).eraseSubject!(request('auth:user', REP), { dryRun: false, mode: 'hard_delete' })

    expect(result.retained).toEqual([
      expect.objectContaining({ table: 'assisted_selling_participants', count: 1, reason: 'other_party', requiresRootRef: subject }),
      expect.objectContaining({ table: 'assisted_selling_threads', count: 1, reason: 'other_party', requiresRootRef: subject }),
      expect.objectContaining({ table: 'assisted_selling_proposals', count: 2, reason: 'other_party', requiresRootRef: subject }),
    ])
    expect(result.blockers).toEqual([
      expect.objectContaining({ table: 'assisted_selling_participants', count: 1, reason: 'referential_integrity', requiresRootRef: subject }),
      expect.objectContaining({ table: 'assisted_selling_threads', count: 1, reason: 'referential_integrity', canFallbackAnonymize: true, requiresRootRef: subject }),
      expect.objectContaining({ table: 'assisted_selling_proposals', count: 2, reason: 'referential_integrity', requiresRootRef: subject }),
    ])
    expect(store.em.nativeUpdate).not.toHaveBeenCalled()
  })

  it.each(['Joined Rep', null])('blocks participant-only strict deletion with name %s', async (displayName) => {
    const store = createConversationStore({
      threads: [thread(T5)],
      participants: [participant('c1000000-0000-4000-8000-000000000099', T5, { actorType: 'rep', actorId: REP, displayName })],
    })
    const result = await createAssistedSellingPrivacyHandler(store.em).eraseSubject!(
      request('auth:user', REP),
      { dryRun: false, mode: 'hard_delete' },
    )
    expect(result.retained).toEqual([
      expect.objectContaining({ table: 'assisted_selling_participants', count: 1, requiresRootRef: { kind: 'auth:user', id: REP } }),
    ])
    expect(result.blockers).toEqual([
      expect.objectContaining({ table: 'assisted_selling_participants', count: 1, reason: 'referential_integrity' }),
    ])
    expect(store.em.nativeUpdate).not.toHaveBeenCalled()
  })

  it('clears the staff names with fallbackToAnonymize, keeps ids and reports no blocker', async () => {
    const store = seededStore()
    const result = await createAssistedSellingPrivacyHandler(store.em).eraseSubject!(
      request('auth:user', REP),
      { dryRun: false, mode: 'hard_delete', fallbackToAnonymize: true },
    )
    expect(result.blockers).toEqual([])
    expect(result.anonymizedRefs).toEqual([
      { entityType: 'assisted_selling:assisted_selling_participant', recordId: 'c1000000-0000-4000-8000-000000000001', organizationId: ORG_A },
    ])
    expect(result.tableBreakdown).toEqual([
      { table: 'assisted_selling_participants', action: 'anonymize', count: 1 },
      { table: 'assisted_selling_participants', action: 'retain', count: 1, reason: 'other_party' },
      { table: 'assisted_selling_threads', action: 'retain', count: 1, reason: 'other_party' },
      { table: 'assisted_selling_proposals', action: 'retain', count: 2, reason: 'other_party' },
    ])
    const names = Object.fromEntries(store.rows(AssistedSellingParticipant).map((row) => [row.id, row.displayName]))
    expect(names['c1000000-0000-4000-8000-000000000001']).toBeNull()
    expect(names['c1000000-0000-4000-8000-000000000005']).toBe('Tenant B Rep')
    expect(store.rows(AssistedSellingParticipant).find((row) => row.id === 'c1000000-0000-4000-8000-000000000001')!.actorId).toBe(REP)
    expect(live(store)).toHaveLength(5)
  })

  it('counts a staff anonymise on a dry run without writing', async () => {
    const store = seededStore()
    const result = await createAssistedSellingPrivacyHandler(store.em).eraseSubject!(request('auth:user', REP), { dryRun: true, mode: 'anonymize' })
    expect(result).toMatchObject({ anonymized: 1, blockers: [] })
    expect(store.em.nativeUpdate).not.toHaveBeenCalled()
  })

  it('erases nothing for an unsupported subject or an invalid id', async () => {
    const store = seededStore()
    const handlerWithStore = createAssistedSellingPrivacyHandler(store.em)
    expect((await handlerWithStore.eraseSubject!(request('sales:order', PERSON), { dryRun: false })).deleted).toBe(0)
    expect((await handlerWithStore.eraseSubject!(request('customers:person', 'not-a-uuid'), { dryRun: false })).deleted).toBe(0)
    expect(live(store)).toHaveLength(5)
  })
})
