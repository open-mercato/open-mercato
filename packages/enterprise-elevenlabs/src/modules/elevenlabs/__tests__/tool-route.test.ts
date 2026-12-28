import { ElevenLabsAgentBinding, ElevenLabsConversation, type ElevenLabsConversationStatus } from '../data/entities'
import { ELEVENLABS_INTEGRATION_ID, ELEVENLABS_RUNTIME_STATE_ID } from '../lib/constants'
import { handleToolCall, verifyToolSecret } from '../lib/tool-route'
import { buildToolIdempotencyKey } from '../lib/tool-call'

const mockFindOne = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const BINDING_ID = '33333333-3333-4333-8333-333333333333'
const RUN_ID = '44444444-4444-4444-8444-444444444444'
const SUBJECT_ID = '66666666-6666-4666-8666-666666666666'
const ROUTE_KEY = 'rk_0123456789abcdefghijklmnop'
const CURRENT = 'omts_current_secret'
const PREVIOUS = 'omts_previous_secret'

function bindingRecord(overrides: Partial<ElevenLabsAgentBinding> = {}): ElevenLabsAgentBinding {
  return Object.assign(new ElevenLabsAgentBinding(), {
    id: BINDING_ID,
    tenantId: TENANT,
    organizationId: ORG,
    routeKey: ROUTE_KEY,
    allowedTools: ['customers.search'],
    isActive: true,
    ...overrides,
  })
}

function conversationRecord(status: ElevenLabsConversationStatus = 'in_progress', overrides: Partial<ElevenLabsConversation> = {}): ElevenLabsConversation {
  return Object.assign(new ElevenLabsConversation(), {
    id: 'conv-row',
    tenantId: TENANT,
    organizationId: ORG,
    bindingId: BINDING_ID,
    agentRunId: RUN_ID,
    remoteConversationId: 'conv_remote',
    status,
    deadlineAt: new Date(Date.now() + 60_000),
    context: {
      variables: {},
      subject: { entityType: 'customers:person', id: SUBJECT_ID, fields: { displayName: 'Ada' } },
      dynamicVariables: {},
    },
    ...overrides,
  })
}

function setup(options: {
  binding?: ElevenLabsAgentBinding | null
  conversation?: ElevenLabsConversation | null
  rotatedAt?: string | null
  enabled?: boolean
  gatewayResult?: unknown
} = {}) {
  const execute = jest.fn(async () => options.gatewayResult ?? { ok: true, result: { found: 1 } })
  mockFindOne.mockReset()
  mockFindOne.mockImplementation(async (_em: unknown, entity: unknown) => {
    if (entity === ElevenLabsAgentBinding) return options.binding === undefined ? bindingRecord() : options.binding
    if (entity === ElevenLabsConversation) return options.conversation === undefined ? conversationRecord() : options.conversation
    return null
  })
  const getRaw = jest.fn(async (id: string) => {
    if (id === ELEVENLABS_INTEGRATION_ID) return { apiKey: 'xi_key', toolSecret: CURRENT }
    if (id === ELEVENLABS_RUNTIME_STATE_ID) {
      return options.rotatedAt === null
        ? {}
        : { toolSecretPrevious: PREVIOUS, toolSecretRotatedAt: options.rotatedAt ?? new Date(Date.now() - 60_000).toISOString() }
    }
    return null
  })
  const em = { fork: () => em }
  const services: Record<string, unknown> = {
    em,
    integrationCredentialsService: { getRaw, save: jest.fn() },
    integrationStateService: { isEnabled: jest.fn(async () => options.enabled ?? true) },
    agentExternalToolGateway: { execute },
  }
  const container = { resolve: <T,>(name: string) => services[name] as T }
  return { container, execute }
}

async function call(container: { resolve: <T>(name: string) => T }, overrides: { secret?: string | null; body?: unknown; routeKey?: string | null; toolName?: string; now?: Date } = {}) {
  return handleToolCall({
    now: overrides.now,
    container,
    routeKey: overrides.routeKey === undefined ? ROUTE_KEY : overrides.routeKey,
    toolName: overrides.toolName ?? 'customers.search',
    presentedSecret: overrides.secret === undefined ? CURRENT : overrides.secret,
    readBody: async () => overrides.body ?? { conversation_id: 'conv_remote', query: 'ada' },
  })
}

describe('verifyToolSecret', () => {
  it('compares against every accepted secret', () => {
    expect(verifyToolSecret('a', ['a', 'b'])).toBe(true)
    expect(verifyToolSecret('b', ['a', 'b'])).toBe(true)
    expect(verifyToolSecret('c', ['a', 'b'])).toBe(false)
    expect(verifyToolSecret(null, ['a'])).toBe(false)
    expect(verifyToolSecret('a', [])).toBe(false)
  })
})

describe('server-tool route', () => {
  it('executes the tool through the AO gateway with the stored scope and subject', async () => {
    const { container, execute } = setup()
    const now = new Date()
    const outcome = await call(container, { now })
    expect(outcome).toEqual({ status: 200, body: { ok: true, result: { found: 1 } } })
    expect(execute).toHaveBeenCalledWith({
      runId: RUN_ID,
      toolName: 'customers.search',
      args: { query: 'ada' },
      allowedTools: ['customers.search'],
      idempotencyKey: buildToolIdempotencyKey('conv_remote', 'customers.search', { query: 'ada' }, now),
      scope: { tenantId: TENANT, organizationId: ORG, subject: { entityType: 'customers:person', id: SUBJECT_ID } },
    })
  })

  it('answers 401 for a wrong secret, a missing secret or an unknown route key', async () => {
    const { container, execute } = setup()
    expect(await call(container, { secret: 'omts_wrong' })).toEqual({ status: 401, body: { ok: false, error: 'unauthorized' } })
    expect(await call(container, { secret: null })).toMatchObject({ status: 401 })
    expect(await call(container, { routeKey: 'bad key!' })).toMatchObject({ status: 401 })
    const unknown = setup({ binding: null })
    expect(await call(unknown.container)).toMatchObject({ status: 401 })
    expect(execute).not.toHaveBeenCalled()
  })

  it('accepts the previous secret during the rotation grace window only', async () => {
    const inGrace = setup()
    expect(await call(inGrace.container, { secret: PREVIOUS })).toMatchObject({ status: 200, body: { ok: true } })
    const expired = setup({ rotatedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() })
    expect(await call(expired.container, { secret: PREVIOUS })).toMatchObject({ status: 401 })
  })

  it('does not read the body before the secret is verified', async () => {
    const { container } = setup()
    const readBody = jest.fn(async () => ({ conversation_id: 'conv_remote' }))
    await handleToolCall({ container, routeKey: ROUTE_KEY, toolName: 'customers.search', presentedSecret: 'omts_wrong', readBody })
    expect(readBody).not.toHaveBeenCalled()
  })

  it('refuses a conversation that belongs to another binding', async () => {
    const { container, execute } = setup({ conversation: null })
    expect(await call(container)).toEqual({ status: 200, body: { ok: false, error: 'not_allowed' } })
    expect(mockFindOne).toHaveBeenCalledWith(
      expect.anything(),
      ElevenLabsConversation,
      expect.objectContaining({ bindingId: BINDING_ID, remoteConversationId: 'conv_remote', tenantId: TENANT }),
      undefined,
      expect.anything(),
    )
    expect(execute).not.toHaveBeenCalled()
  })

  it('refuses an ended or overdue conversation as expired', async () => {
    const ended = setup({ conversation: conversationRecord('ending') })
    expect(await call(ended.container)).toEqual({ status: 200, body: { ok: false, error: 'expired' } })
    const overdue = setup({ conversation: conversationRecord('in_progress', { deadlineAt: new Date(Date.now() - 1000) }) })
    expect(await call(overdue.container)).toEqual({ status: 200, body: { ok: false, error: 'expired' } })
    expect(ended.execute).not.toHaveBeenCalled()
  })

  it('refuses a body without the conversation id as invalid arguments', async () => {
    const { container } = setup()
    expect(await call(container, { body: { query: 'ada' } })).toEqual({ status: 200, body: { ok: false, error: 'invalid_arguments' } })
  })

  it('answers unavailable when the integration is disabled', async () => {
    const { container } = setup({ enabled: false })
    expect(await call(container)).toEqual({ status: 200, body: { ok: false, error: 'unavailable' } })
  })

  it('maps gateway refusals to safe codes and never echoes internals', async () => {
    const limited = setup({ gatewayResult: { ok: false, error: 'RATE_LIMITED' } })
    expect(await call(limited.container)).toEqual({ status: 200, body: { ok: false, error: 'unavailable' } })
    const notAllowed = setup({ gatewayResult: { ok: false, error: 'tool_not_allowed' } })
    expect(await call(notAllowed.container)).toEqual({ status: 200, body: { ok: false, error: 'not_allowed' } })
    const duplicate = setup({ gatewayResult: { ok: false, error: 'duplicate_call' } })
    expect(await call(duplicate.container)).toEqual({ status: 200, body: { ok: false, error: 'conflict' } })
  })

  it('answers unavailable when the gateway throws', async () => {
    const { container, execute } = setup()
    execute.mockRejectedValueOnce(new Error('boom'))
    expect(await call(container)).toEqual({ status: 200, body: { ok: false, error: 'unavailable' } })
  })

  it('maps per-tool MUTATION_REQUIRES_APPROVAL refusal from the gateway to not_allowed', async () => {
    const revoked = setup({ gatewayResult: { ok: false, error: 'MUTATION_REQUIRES_APPROVAL' } })
    expect(await call(revoked.container)).toEqual({ status: 200, body: { ok: false, error: 'not_allowed' } })
  })
})
