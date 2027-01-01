/** @jest-environment node */
/**
 * A deployment that cannot resolve a model answers 503, not 500.
 *
 * The run executes behind the admission queue, so a model-factory failure has
 * usually lost its prototype by the time this route catches it — CI caught a
 * pinned-provider failure ("the model is pinned to openai, but that provider is
 * not configured") sailing past the `instanceof` branch into the unclassified
 * 500, which reads as a product defect rather than a mis-provisioned
 * environment. The route matches the error's name and code instead, and those
 * survive the crossing.
 */
import { POST } from '../api/agents/[id]/run/route'
import { AttachmentStorageConfigurationError } from '@open-mercato/core/modules/attachments'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ resolveTranslations: async () => ({
  t: (key: string, fallback?: string) => key === 'attachments.errors.storageConfigurationInvalid' ? 'Localized storage unavailable' : fallback ?? key,
}) }))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/crud/mutation-guard-service', () => ({
  resolveCrudMutationGuardService: () => null,
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const USER = '44444444-4444-4444-8444-444444444444'
const AGENT_ID = 'deals.health_check'

const params = Promise.resolve({ id: AGENT_ID })

function makeRequest() {
  return new Request(`http://localhost/api/agent_orchestrator/agents/${AGENT_ID}/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input: { deal: { id: 'deal-1' } } }),
  })
}

async function mockAuthAndScope() {
  const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
  const { resolveOrganizationScopeForRequest } = await import(
    '@open-mercato/core/modules/directory/utils/organizationScope'
  )
  ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: USER, tenantId: TENANT, orgId: ORG })
  ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
    selectedId: ORG,
    filterIds: [ORG],
    allowedIds: [ORG],
    tenantId: TENANT,
  })
}

async function setupContainerThrowing(error: unknown) {
  const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
  ;(createRequestContainer as jest.Mock).mockResolvedValue({
    resolve: (token: string) => {
      if (token === 'agentRuntime') {
        return {
          run: async () => {
            throw error
          },
        }
      }
      if (token === 'em') return { fork: () => ({ find: async () => [] }) }
      return null
    },
  })
}

/** The shape that reaches the route: the name and code, without the prototype. */
function prototypeLessFactoryError(code: string, message: string) {
  const error = new Error(message)
  error.name = 'AiModelFactoryError'
  ;(error as Error & { code?: string }).code = code
  return error
}

describe('POST /api/agent_orchestrator/agents/:id/run — a deployment that cannot resolve a model', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('answers 503 for a pinned provider that is not configured, prototype or not', async () => {
    await mockAuthAndScope()
    await setupContainerThrowing(
      prototypeLessFactoryError(
        'no_provider_configured',
        'The resolved model is pinned to provider "openai", but that provider is not configured.',
      ),
    )

    const res = await POST(makeRequest(), { params, auth: { sub: USER, tenantId: TENANT, orgId: ORG } })
    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({ code: 'no_provider_configured' })
  })

  it('keeps the factory error code when it names a known one', async () => {
    await mockAuthAndScope()
    await setupContainerThrowing(
      prototypeLessFactoryError('api_key_missing', 'resolveApiKey() returned empty.'),
    )

    const res = await POST(makeRequest(), { params, auth: { sub: USER, tenantId: TENANT, orgId: ORG } })
    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({ code: 'api_key_missing' })
  })

  it.each(['partition_missing', 'invalid_config', 'validator_rejected'] as const)('maps typed storage %s to a redacted localized 503', async (reason) => {
    await mockAuthAndScope()
    await setupContainerThrowing(new AttachmentStorageConfigurationError(reason))
    const response = await POST(makeRequest(), { params, auth: { sub: USER, tenantId: TENANT, orgId: ORG } })
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: 'Localized storage unavailable', code: 'ATTACHMENT_STORAGE_CONFIGURATION_INVALID', reason,
    })
  })

  it('keeps the detail of a non-provider failure off the unclassified 500', async () => {
    await mockAuthAndScope()
    await setupContainerThrowing(new TypeError('column "nope" does not exist'))

    const res = await POST(makeRequest(), { params, auth: { sub: USER, tenantId: TENANT, orgId: ORG } })
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.code).toBe('agent_run_failed')
    expect(body).toEqual({ error: 'The agent run failed unexpectedly', code: 'agent_run_failed' })
  })
})

/** An `AI_APICallError` as it reaches the route: name, status, message, body. */
function apiCallError(statusCode: number, message: string, responseBody = '{"error":{"message":"echo of the request"}}') {
  const error = new Error(message)
  error.name = 'AI_APICallError'
  Object.assign(error, { statusCode, responseBody })
  return error
}

function retryError(lastError: unknown) {
  const error = new Error('Failed after 3 attempts. Last error: quota exceeded')
  error.name = 'AI_RetryError'
  Object.assign(error, { lastError, errors: [lastError, lastError, lastError] })
  return error
}

describe('POST /api/agent_orchestrator/agents/:id/run — structured output and retries (A-2)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('answers 503 provider_rejected when the SDK exhausted its retries on a quota refusal', async () => {
    await mockAuthAndScope()
    await setupContainerThrowing(retryError(apiCallError(429, 'You exceeded your current quota')))

    const res = await POST(makeRequest(), { params, auth: { sub: USER, tenantId: TENANT, orgId: ORG } })
    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({ code: 'provider_rejected' })
  })

  it('names a provider that rejected the output schema, without echoing its response body', async () => {
    await mockAuthAndScope()
    await setupContainerThrowing(
      apiCallError(
        400,
        "Invalid schema for response_format 'support_resolution_advisor': In context=('properties', 'payload'), 'required' is required",
        '{"secret":"request echo"}',
      ),
    )

    const res = await POST(makeRequest(), { params, auth: { sub: USER, tenantId: TENANT, orgId: ORG } })
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.code).toBe('outcome_schema_rejected')
    expect(body.reason).toContain('Invalid schema for response_format')
    expect(JSON.stringify(body)).not.toContain('request echo')
  })

  it.each([
    [404, "The model 'gpt-x' does not exist or you do not have access to it.", '{}'],
    [400, "The model 'gpt-x' has been deprecated, learn more here", '{}'],
    [404, 'Not Found', '{"error":{"code":"model_not_found"}}'],
    [404, 'model: claude-x', '{"type":"error","error":{"type":"not_found_error","message":"model: claude-x"}}'],
    [404, 'models/gemini-x is not found for API version v1beta', '{}'],
  ])('answers 503 provider_model_unavailable for a %s "%s"', async (status, message, responseBody) => {
    await mockAuthAndScope()
    await setupContainerThrowing(retryError(apiCallError(status, message, responseBody)))

    const res = await POST(makeRequest(), { params, auth: { sub: USER, tenantId: TENANT, orgId: ORG } })
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({
      error: 'The configured model is not available from the LLM provider',
      code: 'provider_model_unavailable',
      reason: `AI_APICallError: ${message}`,
    })
  })

  it('does not read a wrong endpoint as a missing model', async () => {
    await mockAuthAndScope()
    await setupContainerThrowing(apiCallError(404, 'Not Found'))

    const res = await POST(makeRequest(), { params, auth: { sub: USER, tenantId: TENANT, orgId: ORG } })
    expect(res.status).toBe(500)
    expect(await res.json()).toMatchObject({ code: 'agent_run_failed', reason: 'AI_APICallError: Not Found' })
  })

  it('keeps an ordinary provider 400 unclassified', async () => {
    await mockAuthAndScope()
    await setupContainerThrowing(apiCallError(400, 'messages: text content blocks must be non-empty'))

    const res = await POST(makeRequest(), { params, auth: { sub: USER, tenantId: TENANT, orgId: ORG } })
    expect(res.status).toBe(500)
    expect((await res.json()).code).toBe('agent_run_failed')
  })
})

/** `AgentPolicyError('runtime_override_disabled')` as it reaches the route: name and code, no prototype. */
function prototypeLessRuntimeOverrideDisabledError() {
  const error = new Error('Agent "deals.health_check" has runtime override disabled (allowRuntimeOverride: false).')
  error.name = 'AgentPolicyError'
  ;(error as Error & { code?: string }).code = 'runtime_override_disabled'
  return error
}

describe('POST /api/agent_orchestrator/agents/:id/run — agent declares allowRuntimeOverride: false', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('answers 400 runtime_override_disabled instead of an unclassified 500', async () => {
    await mockAuthAndScope()
    await setupContainerThrowing(prototypeLessRuntimeOverrideDisabledError())

    const res = await POST(makeRequest(), { params, auth: { sub: USER, tenantId: TENANT, orgId: ORG } })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ code: 'runtime_override_disabled' })
  })

  it('leaves other AgentPolicyError codes to the unclassified 500', async () => {
    await mockAuthAndScope()
    const error = new Error('policy denied')
    error.name = 'AgentPolicyError'
    ;(error as Error & { code?: string }).code = 'agent_features_denied'
    await setupContainerThrowing(error)

    const res = await POST(makeRequest(), { params, auth: { sub: USER, tenantId: TENANT, orgId: ORG } })
    expect(res.status).toBe(500)
    expect((await res.json()).code).toBe('agent_run_failed')
  })
})

describe('POST /api/agent_orchestrator/agents/:id/run — client abort', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('passes the request signal to the run as ctx.abortSignal', async () => {
    await mockAuthAndScope()
    let receivedSignal: AbortSignal | undefined
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    ;(createRequestContainer as jest.Mock).mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'agentRuntime') {
          return {
            run: async (_id: string, _input: unknown, ctx: { abortSignal?: AbortSignal }) => {
              receivedSignal = ctx.abortSignal
              throw new Error('stop after capture')
            },
          }
        }
        if (token === 'em') return { fork: () => ({ find: async () => [] }) }
        return null
      },
    })

    const request = makeRequest()
    await POST(request, { params, auth: { sub: USER, tenantId: TENANT, orgId: ORG } })
    expect(receivedSignal).toBe(request.signal)
  })

  it('answers 499 agent_run_cancelled for a cancelled run, prototype or not', async () => {
    await mockAuthAndScope()
    const error = new Error('[internal] agent "deals.health_check" run cancelled')
    error.name = 'AgentRunCancelledError'
    ;(error as Error & { code?: string }).code = 'agent_run_cancelled'
    await setupContainerThrowing(error)

    const res = await POST(makeRequest(), { params, auth: { sub: USER, tenantId: TENANT, orgId: ORG } })
    expect(res.status).toBe(499)
    expect(await res.json()).toMatchObject({ code: 'agent_run_cancelled' })
  })
})
