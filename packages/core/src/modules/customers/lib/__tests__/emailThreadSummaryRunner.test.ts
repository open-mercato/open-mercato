import { inspect } from 'node:util'
import { asValue, createContainer, InjectionMode, type AwilixContainer } from 'awilix'

const mockLoggerInstance = {
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  child: jest.fn(),
}
mockLoggerInstance.child.mockImplementation(() => mockLoggerInstance)

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: jest.fn(() => mockLoggerInstance),
}))

const mockReportError = jest.fn()
const mockGetTelemetryRuntime = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => mockGetTelemetryRuntime(),
}))

import {
  AI_AGENT_OBJECT_RUNNER,
  type AgentObjectRunnerAuthContext,
} from '@open-mercato/shared/lib/ai/agent-object-runner'
import { emailThreadSummaryOutputSchema } from '../../data/validators'
import { runEmailThreadSummary } from '../emailThreadSummaryRunner'

const PROMPT_SECRET = 'PROMPT-SECRET: Alice asks for a 40% discount on order 7781'
const OUTPUT_SECRET = 'OUTPUT-SECRET: the client is furious about the delayed delivery'

const authContext: AgentObjectRunnerAuthContext = {
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  userId: 'user-ada',
  features: ['customers.interactions.view', 'customers.email.summarize'],
  isSuperAdmin: false,
}

const validOutput = { summary: 'Alice wants an offer by Friday.', sentiment: 'positive' as const }

function buildContainer(runObject?: jest.Mock): AwilixContainer {
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  if (runObject) container.register({ [AI_AGENT_OBJECT_RUNNER]: asValue({ runObject }) })
  return container
}

function run(container: AwilixContainer) {
  return runEmailThreadSummary({
    container,
    prompt: PROMPT_SECRET,
    authContext,
    interactionId: 'interaction-1',
    entityId: 'entity-1',
    messageCount: 3,
  })
}

function codedError(name: string, code: string, message = 'refused'): Error {
  return Object.assign(new Error(message), { name, code })
}

function serializeEverythingObserved(): string {
  const observed = [
    mockLoggerInstance.debug.mock.calls,
    mockLoggerInstance.info.mock.calls,
    mockLoggerInstance.warn.mock.calls,
    mockLoggerInstance.error.mock.calls,
    mockReportError.mock.calls,
  ]
  return inspect(observed, {
    depth: Infinity,
    showHidden: true,
    maxStringLength: Infinity,
    maxArrayLength: Infinity,
    breakLength: Infinity,
  })
}

const shape = { interactionId: 'interaction-1', entityId: 'entity-1', messageCount: 3 }

describe('runEmailThreadSummary', () => {
  beforeEach(() => {
    for (const method of [
      mockLoggerInstance.debug,
      mockLoggerInstance.info,
      mockLoggerInstance.warn,
      mockLoggerInstance.error,
    ]) {
      method.mockClear()
    }
    mockReportError.mockReset()
    mockGetTelemetryRuntime.mockReset()
    mockGetTelemetryRuntime.mockReturnValue({ reportError: mockReportError })
  })

  it('answers unavailable without logging when the AI runtime port is not registered', async () => {
    await expect(run(buildContainer())).resolves.toEqual({ ok: false, reason: 'unavailable' })
    expect(mockLoggerInstance.info).not.toHaveBeenCalled()
    expect(mockLoggerInstance.warn).not.toHaveBeenCalled()
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('lets a broken registered runner surface instead of reporting it as missing', async () => {
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      [AI_AGENT_OBJECT_RUNNER]: {
        resolve: () => {
          throw new Error('[internal] runner construction failed')
        },
      },
    })
    await expect(run(container)).rejects.toThrow('[internal] runner construction failed')
  })

  it('returns the validated model output', async () => {
    const runObject = jest.fn().mockResolvedValue({ object: { summary: `  ${validOutput.summary}  `, sentiment: 'positive' } })
    await expect(run(buildContainer(runObject))).resolves.toEqual({ ok: true, output: validOutput })
    expect(mockLoggerInstance.warn).not.toHaveBeenCalled()
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('passes the request container, the exact auth context and the object-mode options to the port', async () => {
    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout')
    const runObject = jest.fn().mockResolvedValue({ object: validOutput })
    const container = buildContainer(runObject)

    try {
      await run(container)

      expect(runObject).toHaveBeenCalledTimes(1)
      const portInput = runObject.mock.calls[0][0]
      expect(Object.keys(portInput).sort()).toEqual([
        'abortSignal',
        'agentId',
        'authContext',
        'container',
        'input',
        'outputSchema',
        'schemaName',
      ])
      expect(portInput.container).toBe(container)
      expect(portInput.authContext).toBe(authContext)
      expect(portInput.authContext).toEqual({
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        userId: 'user-ada',
        features: ['customers.interactions.view', 'customers.email.summarize'],
        isSuperAdmin: false,
      })
      expect(portInput.agentId).toBe('customers.email_thread_summarizer')
      expect(portInput.schemaName).toBe('CustomersEmailThreadSummary')
      expect(portInput.outputSchema).toBe(emailThreadSummaryOutputSchema)
      expect(portInput.input).toBe(PROMPT_SECRET)
      expect(portInput.abortSignal).toBeInstanceOf(AbortSignal)
      expect(portInput.abortSignal.aborted).toBe(false)
      expect(timeoutSpy).toHaveBeenCalledTimes(1)
      expect(timeoutSpy).toHaveBeenCalledWith(30_000)
      expect(portInput.abortSignal).toBe(timeoutSpy.mock.results[0].value)
    } finally {
      timeoutSpy.mockRestore()
    }
  })

  it('logs who started a model call by ids only, never the prompt', async () => {
    const runObject = jest.fn().mockResolvedValue({ object: validOutput })
    await run(buildContainer(runObject))
    expect(mockLoggerInstance.info).toHaveBeenCalledTimes(1)
    expect(mockLoggerInstance.info.mock.calls[0][1]).toEqual({ ...shape, actorUserId: 'user-ada' })
    expect(serializeEverythingObserved()).not.toContain('PROMPT-SECRET')
  })

  it.each([
    ['no_provider_configured', 'AiModelFactoryError'],
    ['api_key_missing', 'AiModelFactoryError'],
    ['agent_unknown', 'AgentPolicyError'],
    ['execution_mode_not_supported', 'AgentPolicyError'],
  ])('maps %s to unavailable and does not report it as an error', async (code, errorName) => {
    const runObject = jest.fn().mockRejectedValue(codedError(errorName, code))
    await expect(run(buildContainer(runObject))).resolves.toEqual({ ok: false, reason: 'unavailable' })
    expect(mockLoggerInstance.warn).toHaveBeenCalledTimes(1)
    expect(mockLoggerInstance.warn.mock.calls[0][1]).toEqual({ ...shape, reason: 'unavailable', errorName, code })
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('maps agent_features_denied to forbidden and does not report it as an error', async () => {
    const runObject = jest.fn().mockRejectedValue(codedError('AgentPolicyError', 'agent_features_denied'))
    await expect(run(buildContainer(runObject))).resolves.toEqual({ ok: false, reason: 'forbidden' })
    expect(mockLoggerInstance.warn.mock.calls[0][1]).toEqual({
      ...shape,
      reason: 'forbidden',
      errorName: 'AgentPolicyError',
      code: 'agent_features_denied',
    })
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('maps the TimeoutError of the 30 s abort signal to failed and reports its shape', async () => {
    const runObject = jest.fn().mockRejectedValue(new DOMException('The operation timed out.', 'TimeoutError'))
    await expect(run(buildContainer(runObject))).resolves.toEqual({ ok: false, reason: 'failed' })
    expect(mockLoggerInstance.warn.mock.calls[0][1]).toEqual({
      ...shape,
      reason: 'failed',
      errorName: 'TimeoutError',
      code: null,
    })
    expect(mockReportError).toHaveBeenCalledTimes(1)
    const [reported, context] = mockReportError.mock.calls[0]
    expect(reported).toBeInstanceOf(Error)
    expect(reported.message).toBe('[internal] email_thread_summary_failed')
    expect(context).toEqual({
      module: 'customers',
      code: 'customers.email_thread_summary_failed',
      attributes: { code: undefined, errorName: 'TimeoutError' },
    })
  })

  it('maps an AbortError and an unrecognised error to failed', async () => {
    const aborted = jest.fn().mockRejectedValue(new DOMException('This operation was aborted', 'AbortError'))
    await expect(run(buildContainer(aborted))).resolves.toEqual({ ok: false, reason: 'failed' })

    const unknownCode = jest.fn().mockRejectedValue(codedError('SomeProviderError', 'rate_limited'))
    await expect(run(buildContainer(unknownCode))).resolves.toEqual({ ok: false, reason: 'failed' })
    expect(mockReportError).toHaveBeenCalledTimes(2)
    expect(mockReportError.mock.calls[1][1].attributes).toEqual({ code: 'rate_limited', errorName: 'SomeProviderError' })
  })

  it('maps a thrown non-error value to failed with an unknown shape', async () => {
    const runObject = jest.fn().mockRejectedValue(OUTPUT_SECRET)
    await expect(run(buildContainer(runObject))).resolves.toEqual({ ok: false, reason: 'failed' })
    expect(mockLoggerInstance.warn.mock.calls[0][1]).toEqual({ ...shape, reason: 'failed', errorName: 'unknown', code: null })
    expect(serializeEverythingObserved()).not.toContain('OUTPUT-SECRET')
  })

  it.each([
    ['an unknown sentiment', { summary: OUTPUT_SECRET, sentiment: 'furious' }],
    ['an empty summary', { summary: '   ', sentiment: 'neutral' }],
    ['a summary over 2,000 characters', { summary: `${OUTPUT_SECRET} ${'x'.repeat(2000)}`, sentiment: 'neutral' }],
    ['a missing object', null],
  ])('rejects a model object with %s as failed, without echoing it', async (_label, object) => {
    const runObject = jest.fn().mockResolvedValue({ object })
    await expect(run(buildContainer(runObject))).resolves.toEqual({ ok: false, reason: 'failed' })
    expect(mockLoggerInstance.warn).toHaveBeenCalledTimes(1)
    expect(mockLoggerInstance.warn.mock.calls[0][1]).toEqual({ ...shape, errorName: 'ZodError', code: 'schema_rejected' })
    expect(mockReportError).toHaveBeenCalledTimes(1)
    const [reported, context] = mockReportError.mock.calls[0]
    expect(reported.message).toBe('[internal] email_thread_summary_failed')
    expect(context).toEqual({
      module: 'customers',
      code: 'customers.email_thread_summary_failed',
      attributes: { code: 'schema_rejected', errorName: 'ZodError' },
    })
    const observed = serializeEverythingObserved()
    expect(observed).not.toContain('OUTPUT-SECRET')
    expect(observed).not.toContain('PROMPT-SECRET')
  })

  it('keeps model output out of logs and error reports when a schema failure embeds it in its message', async () => {
    const schemaFailure = Object.assign(
      new Error(`Type validation failed: Value: {"summary":"${OUTPUT_SECRET}","sentiment":"furious"}.`),
      {
        name: 'AI_TypeValidationError',
        value: { summary: OUTPUT_SECRET, sentiment: 'furious' },
        cause: new Error(`Invalid enum value in ${OUTPUT_SECRET}`),
      },
    )
    const runObject = jest.fn().mockRejectedValue(schemaFailure)

    await expect(run(buildContainer(runObject))).resolves.toEqual({ ok: false, reason: 'failed' })

    expect(mockLoggerInstance.warn).toHaveBeenCalledTimes(1)
    expect(mockLoggerInstance.warn.mock.calls[0][1]).toEqual({
      ...shape,
      reason: 'failed',
      errorName: 'AI_TypeValidationError',
      code: null,
    })
    expect(mockReportError).toHaveBeenCalledTimes(1)
    expect(mockReportError.mock.calls[0][0]).not.toBe(schemaFailure)
    expect(mockReportError.mock.calls[0][0].cause).toBeUndefined()
    const observed = serializeEverythingObserved()
    expect(observed).not.toContain('OUTPUT-SECRET')
    expect(observed).not.toContain('PROMPT-SECRET')
  })

  it('keeps the prompt out of logs and error reports when an API error carries the request body', async () => {
    const apiCallError = Object.assign(new Error('Bad Request'), {
      name: 'AI_APICallError',
      code: 'invalid_request_error',
      statusCode: 400,
      url: 'https://llm.example/v1/messages',
      requestBodyValues: { messages: [{ role: 'user', content: PROMPT_SECRET }] },
      responseBody: `{"error":{"message":"cannot process: ${PROMPT_SECRET}"}}`,
      cause: new Error(`upstream rejected ${PROMPT_SECRET}`),
    })
    const runObject = jest.fn().mockRejectedValue(apiCallError)

    await expect(run(buildContainer(runObject))).resolves.toEqual({ ok: false, reason: 'failed' })

    expect(mockLoggerInstance.warn.mock.calls[0][1]).toEqual({
      ...shape,
      reason: 'failed',
      errorName: 'AI_APICallError',
      code: 'invalid_request_error',
    })
    expect(mockReportError).toHaveBeenCalledTimes(1)
    const [reported, context] = mockReportError.mock.calls[0]
    expect(reported).not.toBe(apiCallError)
    expect(reported.message).toBe('[internal] email_thread_summary_failed')
    expect(context.attributes).toEqual({ code: 'invalid_request_error', errorName: 'AI_APICallError' })
    const observed = serializeEverythingObserved()
    expect(observed).not.toContain('PROMPT-SECRET')
    expect(observed).not.toContain('llm.example')
    expect(observed).toContain('[internal] email_thread_summary_failed')
  })

  it('would catch a leak: the observation helper sees through error objects, causes and request bodies', () => {
    const leaking = Object.assign(new Error('Bad Request'), {
      requestBodyValues: { messages: [{ role: 'user', content: PROMPT_SECRET }] },
      cause: new Error(`model said ${OUTPUT_SECRET}`),
    })
    mockReportError(leaking)
    const observed = serializeEverythingObserved()
    expect(observed).toContain('PROMPT-SECRET')
    expect(observed).toContain('OUTPUT-SECRET')
  })

  it('still answers failed when no telemetry runtime is registered', async () => {
    mockGetTelemetryRuntime.mockReturnValue(undefined)
    const runObject = jest.fn().mockRejectedValue(new DOMException('The operation timed out.', 'TimeoutError'))
    await expect(run(buildContainer(runObject))).resolves.toEqual({ ok: false, reason: 'failed' })

    const invalid = jest.fn().mockResolvedValue({ object: { summary: '', sentiment: 'neutral' } })
    await expect(run(buildContainer(invalid))).resolves.toEqual({ ok: false, reason: 'failed' })
    expect(mockReportError).not.toHaveBeenCalled()
  })
})
