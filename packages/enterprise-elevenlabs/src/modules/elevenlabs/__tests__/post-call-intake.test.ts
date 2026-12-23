import { UniqueConstraintViolationException } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { ElevenLabsConversation, ElevenLabsWebhookReceipt } from '../data/entities'
import { ELEVENLABS_INTEGRATION_ID, ELEVENLABS_RUNTIME_STATE_ID } from '../lib/constants'
import { computeCredentialRouteKey } from '../lib/route-keys'
import { receivePostCallWebhook, type PostCallIntakeDeps, type PostCallJobPayload } from '../lib/postCall/intake'
import { signPostCallPayload } from '../lib/postCall/signature'

type Row = Record<string, unknown>
const store: { conversations: Row[]; receipts: Row[] } = { conversations: [], receipts: [] }

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => row[key] === value)
}

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async (_em: unknown, entity: { name: string }, where: Record<string, unknown>) => {
    const rows = entity.name === 'ElevenLabsConversation' ? store.conversations : store.receipts
    return rows.find((row) => matches(row, where)) ?? null
  },
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const OTHER_TENANT = '99999999-9999-4999-8999-999999999999'
const CONVERSATION_ID = '33333333-3333-4333-8333-333333333333'
const API_KEY = 'xi_test_key'
const SECRET = 'whsec_current'
const ROUTE_KEY = computeCredentialRouteKey(API_KEY)
const NOW = new Date('2026-12-14T12:00:00.000Z')
const SCOPE = { tenantId: TENANT, organizationId: ORG }
const OTHER_ORG = '88888888-8888-4888-8888-888888888888'

type FakeEm = {
  create: jest.Mock
  persist: (row: Row) => FakeEm
  remove: (row: Row) => FakeEm
  flush: jest.Mock
  clear: jest.Mock
}

function makeEm(options: { failFlushWith?: Error } = {}): FakeEm {
  let pending: Row | null = null
  const em: FakeEm = {
    create: jest.fn((_entity: unknown, data: Row) => ({ id: '44444444-4444-4444-8444-444444444444', ...data })),
    persist: jest.fn((row: Row): FakeEm => {
      pending = row
      return em
    }),
    remove: jest.fn((row: Row): FakeEm => {
      store.receipts = store.receipts.filter((candidate) => candidate !== row)
      pending = null
      return em
    }),
    flush: jest.fn(async () => {
      if (options.failFlushWith) throw options.failFlushWith
      if (pending) store.receipts.push(pending)
      pending = null
    }),
    clear: jest.fn(),
  }
  return em
}

function makeDeps(overrides: Partial<PostCallIntakeDeps> = {}, em = makeEm()) {
  const jobs: PostCallJobPayload[] = []
  const credentials = new Map<string, Record<string, unknown>>([
    [`${ELEVENLABS_INTEGRATION_ID}:${TENANT}`, { apiKey: API_KEY, postCallWebhookSecret: SECRET }],
    [`${ELEVENLABS_RUNTIME_STATE_ID}:${TENANT}`, {}],
  ])
  const credentialsService = {
    getRaw: jest.fn(async (id: string, scope: { tenantId: string }) => credentials.get(`${id}:${scope.tenantId}`) ?? null),
  }
  const deps: PostCallIntakeDeps = {
    em: em as unknown as EntityManager,
    credentialsService,
    isIntegrationEnabled: jest.fn(async () => true),
    enqueue: jest.fn(async (job: PostCallJobPayload) => {
      jobs.push(job)
    }),
    now: () => NOW,
    ...overrides,
  }
  return { deps, jobs, credentials, credentialsService, em }
}

function body(type: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type, event_timestamp: 1, data: { conversation_id: 'conv_remote_1', agent_id: 'agent_1', tenant_id: OTHER_TENANT, ...extra } })
}

function signed(raw: string, secret = SECRET) {
  return signPostCallPayload(secret, raw, Math.floor(NOW.getTime() / 1000))
}

beforeEach(() => {
  store.conversations = [
    { id: CONVERSATION_ID, tenantId: TENANT, organizationId: ORG, remoteConversationId: 'conv_remote_1' },
  ]
  store.receipts = []
  expect(ElevenLabsConversation.name).toBe('ElevenLabsConversation')
  expect(ElevenLabsWebhookReceipt.name).toBe('ElevenLabsWebhookReceipt')
})

describe('receivePostCallWebhook', () => {
  it('resolves the tenant from the stored conversation, never from the payload, and enqueues ids only', async () => {
    const { deps, jobs, credentialsService } = makeDeps()
    const raw = body('post_call_transcription', { transcript: [{ role: 'user', message: 'secret words' }] })
    const outcome = await receivePostCallWebhook(deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: raw, signatureHeader: signed(raw) })
    expect(outcome.kind).toBe('accepted')
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toEqual(expect.objectContaining({
      tenantId: TENANT,
      organizationId: ORG,
      conversationId: CONVERSATION_ID,
      remoteConversationId: 'conv_remote_1',
      eventType: 'post_call_transcription',
      failureReason: null,
    }))
    expect(JSON.stringify(jobs[0])).not.toContain('secret words')
    for (const call of credentialsService.getRaw.mock.calls) expect(call[1]).toEqual(SCOPE)
    expect(store.receipts[0]).toEqual(expect.objectContaining({ tenantId: TENANT, eventType: 'post_call_transcription', status: 'received' }))
  })

  it('rejects a wrong signature, a missing header and a route key of another credential set', async () => {
    const { deps, jobs } = makeDeps()
    const raw = body('post_call_transcription')
    expect(await receivePostCallWebhook(deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: raw, signatureHeader: signed(raw, 'wrong') }))
      .toEqual({ kind: 'unverified', reason: 'mismatch' })
    expect(await receivePostCallWebhook(deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: raw, signatureHeader: null }))
      .toEqual({ kind: 'unverified', reason: 'missing' })
    expect(await receivePostCallWebhook(deps, { routeKey: computeCredentialRouteKey('another_key'), routeScope: SCOPE, rawBody: raw, signatureHeader: signed(raw) }))
      .toEqual({ kind: 'unverified', reason: 'route_key_mismatch' })
    expect(jobs).toHaveLength(0)
    expect(store.receipts).toHaveLength(0)
  })

  it('accepts the route key stored at webhook registration after an API key rotation', async () => {
    const { deps, credentials } = makeDeps()
    credentials.set(`${ELEVENLABS_INTEGRATION_ID}:${TENANT}`, { apiKey: 'xi_rotated', postCallWebhookSecret: SECRET })
    credentials.set(`${ELEVENLABS_RUNTIME_STATE_ID}:${TENANT}`, { postCallWebhookRouteKey: ROUTE_KEY })
    const raw = body('post_call_transcription')
    expect((await receivePostCallWebhook(deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: raw, signatureHeader: signed(raw) })).kind).toBe('accepted')
  })

  it('verifies with the previous secret during rotation', async () => {
    const { deps, credentials } = makeDeps()
    credentials.set(`${ELEVENLABS_INTEGRATION_ID}:${TENANT}`, { apiKey: API_KEY, postCallWebhookSecret: 'whsec_new' })
    credentials.set(`${ELEVENLABS_RUNTIME_STATE_ID}:${TENANT}`, {
      postCallWebhookSecretPrevious: SECRET,
      postCallWebhookSecretRotatedAt: new Date(NOW.getTime() - 60_000).toISOString(),
    })
    const raw = body('post_call_transcription')
    expect((await receivePostCallWebhook(deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: raw, signatureHeader: signed(raw) })).kind).toBe('accepted')
  })

  it('rejects a stale timestamp', async () => {
    const { deps } = makeDeps()
    const raw = body('post_call_transcription')
    const stale = signPostCallPayload(SECRET, raw, Math.floor(NOW.getTime() / 1000) - 3600)
    expect(await receivePostCallWebhook(deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: raw, signatureHeader: stale }))
      .toEqual({ kind: 'unverified', reason: 'stale' })
  })

  it('dedupes on (conversation, event type): a replay after processing is a no-op', async () => {
    const { deps, jobs } = makeDeps()
    const raw = body('post_call_transcription')
    const header = signed(raw)
    expect((await receivePostCallWebhook(deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: raw, signatureHeader: header })).kind).toBe('accepted')
    store.receipts[0].status = 'processed'
    expect((await receivePostCallWebhook(deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: raw, signatureHeader: header })).kind).toBe('duplicate')
    expect(jobs).toHaveLength(1)
    expect(store.receipts).toHaveLength(1)
  })

  it('re-enqueues a delivery whose receipt was never processed', async () => {
    const { deps, jobs } = makeDeps()
    const raw = body('post_call_transcription')
    await receivePostCallWebhook(deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: raw, signatureHeader: signed(raw) })
    const second = await receivePostCallWebhook(deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: raw, signatureHeader: signed(raw) })
    expect(second).toEqual(expect.objectContaining({ kind: 'accepted', requeued: true }))
    expect(jobs).toHaveLength(2)
    expect(store.receipts).toHaveLength(1)
  })

  it('treats a concurrent insert of the same receipt as a duplicate', async () => {
    const em = makeEm({ failFlushWith: new UniqueConstraintViolationException(new Error('duplicate key')) })
    const { deps, jobs } = makeDeps({}, em)
    const raw = body('post_call_transcription')
    expect((await receivePostCallWebhook(deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: raw, signatureHeader: signed(raw) })).kind).toBe('duplicate')
    expect(jobs).toHaveLength(0)
  })

  it('removes the receipt when enqueueing fails so ElevenLabs can retry', async () => {
    const { deps } = makeDeps({ enqueue: jest.fn(async () => { throw new Error('queue down') }) })
    const raw = body('post_call_transcription')
    await expect(receivePostCallWebhook(deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: raw, signatureHeader: signed(raw) })).rejects.toThrow('queue down')
    expect(store.receipts).toHaveLength(0)
  })

  it('ignores unknown conversations, unsupported events and disabled integrations', async () => {
    const { deps, jobs } = makeDeps()
    const unknown = JSON.stringify({ type: 'post_call_transcription', data: { conversation_id: 'conv_unknown' } })
    expect(await receivePostCallWebhook(deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: unknown, signatureHeader: signed(unknown) }))
      .toEqual({ kind: 'ignored', reason: 'unknown_conversation' })
    const audio = body('post_call_audio')
    expect(await receivePostCallWebhook(deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: audio, signatureHeader: signed(audio) }))
      .toEqual({ kind: 'ignored', reason: 'unsupported_event' })
    const disabled = makeDeps({ isIntegrationEnabled: jest.fn(async () => false) })
    const raw = body('post_call_transcription')
    expect(await receivePostCallWebhook(disabled.deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: raw, signatureHeader: signed(raw) }))
      .toEqual({ kind: 'ignored', reason: 'integration_disabled' })
    expect(jobs).toHaveLength(0)
  })

  it('rejects a body that is not a post-call event: 400 only once signed, otherwise unverified', async () => {
    const { deps } = makeDeps()
    expect(await receivePostCallWebhook(deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: 'not json', signatureHeader: signed('not json') }))
      .toEqual({ kind: 'invalid_payload' })
    expect((await receivePostCallWebhook(deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: 'not json', signatureHeader: signed('not json', 'wrong') })).kind)
      .toBe('unverified')
  })

  it('answers an unsigned probe for an unknown and a known conversation identically', async () => {
    const { deps, jobs } = makeDeps()
    const unknown = JSON.stringify({ type: 'post_call_transcription', data: { conversation_id: 'conv_unknown' } })
    const known = body('post_call_transcription')
    const unknownOutcome = await receivePostCallWebhook(deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: unknown, signatureHeader: signed(unknown, 'wrong') })
    const knownOutcome = await receivePostCallWebhook(deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: known, signatureHeader: signed(known, 'wrong') })
    expect(unknownOutcome).toEqual({ kind: 'unverified', reason: 'mismatch' })
    expect(knownOutcome).toEqual(unknownOutcome)
    const audio = body('post_call_audio')
    expect(await receivePostCallWebhook(deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: audio, signatureHeader: signed(audio, 'wrong') }))
      .toEqual({ kind: 'unverified', reason: 'mismatch' })
    expect(jobs).toHaveLength(0)
  })

  it('verifies a conversation of another credential set sharing the route key against that set too', async () => {
    const { deps, credentials, jobs } = makeDeps()
    store.conversations.push({ id: '66666666-6666-4666-8666-666666666666', tenantId: OTHER_TENANT, organizationId: OTHER_ORG, remoteConversationId: 'conv_other' })
    credentials.set(`${ELEVENLABS_INTEGRATION_ID}:${OTHER_TENANT}`, { apiKey: API_KEY, postCallWebhookSecret: 'whsec_other' })
    credentials.set(`${ELEVENLABS_RUNTIME_STATE_ID}:${OTHER_TENANT}`, {})
    const raw = JSON.stringify({ type: 'post_call_transcription', data: { conversation_id: 'conv_other' } })
    expect(await receivePostCallWebhook(deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: raw, signatureHeader: signed(raw) }))
      .toEqual({ kind: 'unverified', reason: 'mismatch' })
    const accepted = await receivePostCallWebhook(deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: raw, signatureHeader: signed(raw, 'whsec_other') })
    expect(accepted.kind).toBe('accepted')
    expect(jobs[0]).toEqual(expect.objectContaining({ tenantId: OTHER_TENANT, organizationId: OTHER_ORG }))
  })

  it('passes a sanitized failure reason for call_initiation_failure', async () => {
    const { deps, jobs } = makeDeps()
    const raw = body('call_initiation_failure', { failure_reason: 'no-answer' })
    expect((await receivePostCallWebhook(deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: raw, signatureHeader: signed(raw) })).kind).toBe('accepted')
    expect(jobs[0]).toEqual(expect.objectContaining({ eventType: 'call_initiation_failure', failureReason: 'no-answer' }))
    const weird = body('call_initiation_failure', { failure_reason: '<script>' })
    store.receipts = []
    await receivePostCallWebhook(deps, { routeKey: ROUTE_KEY, routeScope: SCOPE, rawBody: weird, signatureHeader: signed(weird) })
    expect(jobs[1].failureReason).toBeNull()
  })
})
