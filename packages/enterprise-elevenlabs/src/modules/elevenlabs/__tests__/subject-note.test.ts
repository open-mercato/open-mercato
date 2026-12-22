import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import {
  CUSTOMERS_COMMENT_CREATE_COMMAND_ID,
  SUBJECT_NOTE_CLAIM_TTL_MS,
  buildSubjectNoteBody,
  collectedHighlights,
  formatNoteDuration,
  writeConversationSubjectNote,
} from '../lib/postCall/subject-note'
import { customerSubjectKind } from '../lib/customer-subjects'

const mockFindOne = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback: string, params?: Record<string, string | number>) =>
      fallback.replace(/\{(\w+)\}/g, (_match, name: string) => String(params?.[name] ?? '')),
  }),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const CONVERSATION_ID = '33333333-3333-4333-8333-333333333333'
const PERSON_ID = '55555555-5555-4555-8555-555555555555'
const COMMENT_ID = '99999999-9999-4999-8999-999999999999'

const translate = (_key: string, fallback: string, params?: Record<string, string | number>) =>
  fallback.replace(/\{(\w+)\}/g, (_match, name: string) => String(params?.[name] ?? ''))

const completed = {
  kind: 'completed' as const,
  outcome: 'booked',
  summary: 'Customer accepted the offered slot.\nWants a reminder.',
  collected: { outcome: 'booked', offered_slot: '2026-12-22T10:00', accepted: true, notes: null },
}

const conversation = {
  id: CONVERSATION_ID,
  tenantId: TENANT,
  organizationId: ORG,
  subjectEntityType: 'customers:person',
  subjectId: PERSON_ID,
}

function makeDeps(options: { claim?: number; failCreate?: boolean; hasCustomers?: boolean } = {}) {
  const nativeUpdate = jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
    if ('$or' in where) return options.claim ?? 1
    return 1
  })
  const execute = jest.fn(async (id: string) => {
    if (id !== CUSTOMERS_COMMENT_CREATE_COMMAND_ID) throw new Error(`unexpected ${id}`)
    if (options.failCreate) throw new Error('customers down')
    return { result: { commentId: COMMENT_ID } }
  })
  const deps = {
    em: { nativeUpdate } as unknown as EntityManager,
    commandBus: { execute } as unknown as CommandBus,
    hasCommand: (id: string) => (options.hasCustomers ?? true) && id === CUSTOMERS_COMMENT_CREATE_COMMAND_ID,
    now: () => new Date('2026-12-21T12:00:00.000Z'),
  }
  return { deps, nativeUpdate, execute }
}

const ctx = {} as CommandRuntimeContext
const facts = { agentName: 'Booker', resolution: completed, endingReason: 'end_call tool was called.', durationSec: 133 }

beforeEach(() => {
  mockFindOne.mockReset()
})

describe('subject note body', () => {
  it('contains outcome, duration, ending reason, summary, collected highlights and the conversation link', () => {
    const body = buildSubjectNoteBody({ ...facts, conversationId: CONVERSATION_ID }, translate)
    expect(body).toContain('**Voice call with Booker**')
    expect(body).toContain('- Outcome: booked')
    expect(body).toContain('- Duration: 2:13')
    expect(body).toContain('- Ending reason: end\\_call tool was called.')
    expect(body).toContain('> Customer accepted the offered slot.')
    expect(body).toContain('> Wants a reminder.')
    expect(body).toContain('- offered\\_slot: 2026-12-22T10:00')
    expect(body).toContain('- accepted: true')
    expect(body).not.toContain('- outcome:')
    expect(body).not.toContain('notes')
    expect(body.endsWith(`[Open conversation and transcript](/backend/elevenlabs/conversations/${CONVERSATION_ID})`)).toBe(true)
  })

  it('escapes markdown from the call so a summary cannot inject links or html', () => {
    const body = buildSubjectNoteBody({
      ...facts,
      conversationId: CONVERSATION_ID,
      resolution: { ...completed, summary: 'See [here](https://evil.example) <script>' },
    }, translate)
    expect(body).toContain('See \\[here\\](https://evil.example) \\<script\\>')
  })

  it('writes a short note for missed calls and stays under the comment body limit', () => {
    const missed = buildSubjectNoteBody({
      conversationId: CONVERSATION_ID,
      agentName: null,
      resolution: { kind: 'missed', outcome: 'missed', reason: 'no-answer' },
      endingReason: 'no-answer',
      durationSec: null,
    }, translate)
    expect(missed).toContain('**Voice call**')
    expect(missed).toContain('- Outcome: missed')
    expect(missed).not.toContain('Duration')
    const long = buildSubjectNoteBody({
      ...facts,
      conversationId: CONVERSATION_ID,
      resolution: { ...completed, summary: 'x'.repeat(4000), collected: Object.fromEntries(Array.from({ length: 40 }, (_v, i) => [`k${i}`, 'y'.repeat(500)])) },
    }, translate)
    expect(long.length).toBeLessThanOrEqual(8000)
    expect(long).toContain('/backend/elevenlabs/conversations/')
  })

  it('formats helpers', () => {
    expect(formatNoteDuration(null)).toBeNull()
    expect(formatNoteDuration(59)).toBe('0:59')
    expect(collectedHighlights({ outcome: 'x', nested: { a: 1 } })).toEqual([{ key: 'nested', value: '{"a":1}' }])
    expect(customerSubjectKind('customers:company')).toBe('company')
    expect(customerSubjectKind('sales:order')).toBeNull()
  })
})

describe('writeConversationSubjectNote', () => {
  it('claims the conversation, creates the customer note and records its id', async () => {
    const { deps, nativeUpdate, execute } = makeDeps()
    const result = await writeConversationSubjectNote(deps, ctx, { conversation, writeSubjectNote: true, facts })
    expect(result).toEqual({ status: 'written', commentId: COMMENT_ID })
    const claimWhere = nativeUpdate.mock.calls[0][1] as Record<string, unknown>
    expect(claimWhere).toEqual(expect.objectContaining({ id: CONVERSATION_ID, tenantId: TENANT, organizationId: ORG, subjectNoteId: null }))
    expect(claimWhere.$or).toEqual([
      { subjectNoteClaimedAt: null },
      { subjectNoteClaimedAt: { $lt: new Date(Date.parse('2026-12-21T12:00:00.000Z') - SUBJECT_NOTE_CLAIM_TTL_MS) } },
    ])
    expect(execute).toHaveBeenCalledWith(CUSTOMERS_COMMENT_CREATE_COMMAND_ID, expect.objectContaining({
      input: expect.objectContaining({ tenantId: TENANT, organizationId: ORG, entityId: PERSON_ID, body: expect.stringContaining('booked') }),
    }))
    expect(nativeUpdate.mock.calls[1][2]).toEqual({ subjectNoteId: COMMENT_ID })
  })

  it('does not write twice: a lost claim reports already_written or claimed', async () => {
    const { deps, execute } = makeDeps({ claim: 0 })
    mockFindOne.mockResolvedValueOnce({ id: CONVERSATION_ID, subjectNoteId: COMMENT_ID })
    expect(await writeConversationSubjectNote(deps, ctx, { conversation, writeSubjectNote: true, facts })).toEqual({ status: 'skipped', reason: 'already_written' })
    mockFindOne.mockResolvedValueOnce({ id: CONVERSATION_ID, subjectNoteId: null })
    expect(await writeConversationSubjectNote(deps, ctx, { conversation, writeSubjectNote: true, facts })).toEqual({ status: 'skipped', reason: 'claimed' })
    expect(execute).not.toHaveBeenCalled()
  })

  it('releases the claim when the customers command fails', async () => {
    const { deps, nativeUpdate } = makeDeps({ failCreate: true })
    expect(await writeConversationSubjectNote(deps, ctx, { conversation, writeSubjectNote: true, facts })).toEqual({ status: 'failed' })
    expect(nativeUpdate.mock.calls[1][2]).toEqual({ subjectNoteClaimedAt: null })
  })

  it('skips when disabled on the binding, without a customer subject, or without the customers module', async () => {
    const disabled = makeDeps()
    expect(await writeConversationSubjectNote(disabled.deps, ctx, { conversation, writeSubjectNote: false, facts })).toEqual({ status: 'skipped', reason: 'disabled' })
    const other = makeDeps()
    expect(await writeConversationSubjectNote(other.deps, ctx, {
      conversation: { ...conversation, subjectEntityType: 'sales:order' },
      writeSubjectNote: true,
      facts,
    })).toEqual({ status: 'skipped', reason: 'no_customer_subject' })
    const absent = makeDeps({ hasCustomers: false })
    expect(await writeConversationSubjectNote(absent.deps, ctx, { conversation, writeSubjectNote: true, facts })).toEqual({ status: 'skipped', reason: 'customers_unavailable' })
    for (const deps of [disabled, other, absent]) expect(deps.nativeUpdate).not.toHaveBeenCalled()
  })
})
