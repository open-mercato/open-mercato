import { checkInvitee, generateLinkToken, hashLinkToken, resolveInvitee } from '../lib/invitee'
import { buildToolIdempotencyKey, canonicalJson, mapGatewayError, parseToolBody, TOOL_IDEMPOTENCY_WINDOW_MS } from '../lib/tool-call'
import { resolveDynamicVariables } from '../lib/variables'

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '99999999-9999-4999-8999-999999999999'
const USER = '66666666-6666-4666-8666-666666666666'
const OTHER_USER = '77777777-7777-4777-8777-777777777777'
const KEY = '88888888-8888-4888-8888-888888888888'

describe('invitee binding', () => {
  it('defaults to the calling user or API key', () => {
    expect(resolveInvitee(undefined, { kind: 'user', userId: USER })).toEqual({ kind: 'user', ref: USER })
    expect(resolveInvitee(undefined, { kind: 'api_key', apiKeyId: KEY, ownerUserId: null })).toEqual({ kind: 'api_key', ref: KEY })
  })

  it('defaults to a link for a workflow and returns the token only once, storing its hash', () => {
    const invitee = resolveInvitee(undefined, { kind: 'workflow', actingUserId: USER })
    expect(invitee.kind).toBe('link')
    if (invitee.kind !== 'link') throw new Error('expected a link invitee')
    expect(invitee.ref).toBe(hashLinkToken(invitee.linkToken))
    expect(invitee.ref).not.toContain(invitee.linkToken)
  })

  it('accepts an explicit invitee and refuses an unresolvable one', () => {
    expect(resolveInvitee({ kind: 'user', userId: OTHER_USER }, { kind: 'user', userId: USER })).toEqual({ kind: 'user', ref: OTHER_USER })
    expect(resolveInvitee({ kind: 'api_key', apiKeyId: KEY }, null)).toEqual({ kind: 'api_key', ref: KEY })
    expect(() => resolveInvitee(undefined, null)).toThrow('invitee_required')
    expect(() => resolveInvitee({ kind: 'user' }, { kind: 'workflow', actingUserId: USER })).toThrow('invitee_required')
  })

  it('lets only the bound user in, within the conversation tenant', () => {
    const conversation = { tenantId: TENANT, inviteeKind: 'user', inviteeRef: USER }
    expect(checkInvitee(conversation, { auth: { sub: USER, tenantId: TENANT }, linkToken: null })).toEqual({ ok: true })
    expect(checkInvitee(conversation, { auth: { sub: OTHER_USER, tenantId: TENANT }, linkToken: null })).toEqual({ ok: false, reason: 'forbidden' })
    expect(checkInvitee(conversation, { auth: { sub: USER, tenantId: OTHER_TENANT }, linkToken: null })).toEqual({ ok: false, reason: 'forbidden' })
    expect(checkInvitee(conversation, { auth: null, linkToken: null })).toEqual({ ok: false, reason: 'unauthenticated' })
    expect(
      checkInvitee(conversation, { auth: { sub: USER, tenantId: TENANT, isApiKey: true, keyId: USER }, linkToken: null }),
    ).toEqual({ ok: false, reason: 'forbidden' })
  })

  it('lets only the bound API key in', () => {
    const conversation = { tenantId: TENANT, inviteeKind: 'api_key', inviteeRef: KEY }
    expect(checkInvitee(conversation, { auth: { sub: `api_key:${KEY}`, tenantId: TENANT, isApiKey: true, keyId: KEY }, linkToken: null })).toEqual({ ok: true })
    expect(
      checkInvitee(conversation, { auth: { sub: 'api_key:other', tenantId: TENANT, isApiKey: true, keyId: OTHER_USER }, linkToken: null }),
    ).toEqual({ ok: false, reason: 'forbidden' })
    expect(checkInvitee(conversation, { auth: { sub: KEY, tenantId: TENANT }, linkToken: null })).toEqual({ ok: false, reason: 'forbidden' })
  })

  it('lets a link invitee in with the token whose hash is stored, and not after the link was reissued', () => {
    const first = generateLinkToken()
    const conversation = { tenantId: TENANT, inviteeKind: 'link', inviteeRef: hashLinkToken(first) }
    expect(checkInvitee(conversation, { auth: null, linkToken: first })).toEqual({ ok: true })
    expect(checkInvitee(conversation, { auth: null, linkToken: generateLinkToken() })).toEqual({ ok: false, reason: 'forbidden' })
    expect(checkInvitee(conversation, { auth: null, linkToken: 'short' })).toEqual({ ok: false, reason: 'forbidden' })
    expect(checkInvitee(conversation, { auth: { sub: USER, tenantId: TENANT }, linkToken: null })).toEqual({ ok: false, reason: 'unauthenticated' })

    const second = generateLinkToken()
    const reissued = { ...conversation, inviteeRef: hashLinkToken(second) }
    expect(checkInvitee(reissued, { auth: null, linkToken: first })).toEqual({ ok: false, reason: 'forbidden' })
    expect(checkInvitee(reissued, { auth: null, linkToken: second })).toEqual({ ok: true })
  })
})

describe('server-tool call helpers', () => {
  it('canonicalises arguments so key order does not change the idempotency key', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: 'x' } })).toBe('{"a":{"c":"x","d":[2,{"y":2,"z":1}]},"b":1}')
    const first = buildToolIdempotencyKey('conv_1', 'bookings.book', { slot: '10:00', customer: { last: 'L', first: 'F' } })
    const reordered = buildToolIdempotencyKey('conv_1', 'bookings.book', { customer: { first: 'F', last: 'L' }, slot: '10:00' })
    expect(first).toBe(reordered)
    expect(first).toMatch(/^[a-f0-9]{64}$/)
    expect(buildToolIdempotencyKey('conv_2', 'bookings.book', { slot: '10:00', customer: { last: 'L', first: 'F' } })).not.toBe(first)
    expect(buildToolIdempotencyKey('conv_1', 'bookings.cancel', { slot: '10:00', customer: { last: 'L', first: 'F' } })).not.toBe(first)
    expect(buildToolIdempotencyKey('conv_1', 'bookings.book', { slot: '11:00', customer: { last: 'L', first: 'F' } })).not.toBe(first)
    expect(buildToolIdempotencyKey('conv_1', 'bookings.book', { slot: '10:00', extra: undefined, customer: { last: 'L', first: 'F' } })).toBe(first)
  })

  it('bounds replays to one 120 s bucket', () => {
    const start = new Date(Math.floor(Date.UTC(2026, 11, 15, 12) / TOOL_IDEMPOTENCY_WINDOW_MS) * TOOL_IDEMPOTENCY_WINDOW_MS)
    const at = (offsetMs: number) => buildToolIdempotencyKey('conv_1', 'bookings.book', { slot: '10:00' }, new Date(start.getTime() + offsetMs))
    expect(TOOL_IDEMPOTENCY_WINDOW_MS).toBe(120_000)
    expect(at(5_000)).toBe(at(0))
    expect(at(119_999)).toBe(at(0))
    expect(at(120_000)).not.toBe(at(0))
    expect(at(10 * 60_000)).not.toBe(at(0))
  })

  it('splits the server-set conversation id from the arguments', () => {
    expect(parseToolBody({ conversation_id: ' conv_1 ', query: 'ada' })).toEqual({ ok: true, remoteConversationId: 'conv_1', args: { query: 'ada' } })
    expect(parseToolBody({ query: 'ada' })).toEqual({ ok: false })
    expect(parseToolBody({ conversation_id: 12 })).toEqual({ ok: false })
    expect(parseToolBody([])).toEqual({ ok: false })
    expect(parseToolBody(null)).toEqual({ ok: false })
  })

  it('maps gateway refusals to safe codes', () => {
    expect(mapGatewayError('tool_not_allowed')).toBe('not_allowed')
    expect(mapGatewayError('NOT_EXPOSED')).toBe('not_allowed')
    expect(mapGatewayError('SUBJECT_MISMATCH')).toBe('not_allowed')
    expect(mapGatewayError('MUTATION_REQUIRES_APPROVAL')).toBe('not_allowed')
    expect(mapGatewayError('agent_principal_missing')).toBe('not_allowed')
    expect(mapGatewayError('run_not_active')).toBe('expired')
    expect(mapGatewayError('run_not_found')).toBe('expired')
    expect(mapGatewayError('VALIDATION_ERROR')).toBe('invalid_arguments')
    expect(mapGatewayError('invalid_request')).toBe('invalid_arguments')
    expect(mapGatewayError('duplicate_call')).toBe('conflict')
    expect(mapGatewayError('RATE_LIMITED')).toBe('unavailable')
    expect(mapGatewayError('RATE_LIMIT_UNAVAILABLE')).toBe('unavailable')
    expect(mapGatewayError('EXECUTION_ERROR')).toBe('unavailable')
    expect(mapGatewayError('something_new')).toBe('unavailable')
  })
})

describe('dynamic variables', () => {
  it('resolves subject, input and literal mappings and drops non-scalar or system values', () => {
    const resolved = resolveDynamicVariables(
      {
        customer_name: { kind: 'subject', field: 'displayName' },
        customer_id: { kind: 'subject', field: 'id' },
        slot: { kind: 'input', path: 'offer.slot' },
        clinic: { kind: 'literal', value: 'Main street' },
        missing: { kind: 'input', path: 'nope' },
        nested: { kind: 'input', path: 'offer' },
        system__conversation_id: { kind: 'literal', value: 'forged' },
      },
      {
        subject: { entityType: 'customers:person', id: USER, fields: { displayName: 'Ada' } },
        variables: { offer: { slot: '10:00' } },
      },
    )
    expect(resolved).toEqual({ customer_name: 'Ada', customer_id: USER, slot: '10:00', clinic: 'Main street' })
  })
})
