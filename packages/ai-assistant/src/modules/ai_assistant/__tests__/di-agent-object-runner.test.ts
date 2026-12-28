import { asValue, createContainer, InjectionMode, type AwilixContainer } from 'awilix'
import { z } from 'zod'
import { getProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import {
  AI_AGENT_OBJECT_RUNNER,
  resolveOptionalAgentObjectRunner,
  type AgentObjectRunner,
  type AgentObjectRunnerInput,
} from '@open-mercato/shared/lib/ai/agent-object-runner'
import { register } from '../di'

const mockRuntimeLoaded = jest.fn()
const mockRunAiAgentObject = jest.fn()

jest.mock('../lib/agent-runtime', () => {
  mockRuntimeLoaded()
  return { runAiAgentObject: (...args: unknown[]) => mockRunAiAgentObject(...args) }
})
jest.mock('../lib/tool-registry', () => ({ toolRegistry: {} }))
jest.mock('../lib/moderation', () => ({ createModerationService: jest.fn() }))
jest.mock('../lib/decision-model-service', () => ({ createDecisionModelService: jest.fn() }))
jest.mock('../lib/opencode-client', () => ({ createOpenCodeClient: jest.fn() }))
jest.mock('../data/entities', () => ({ AiAgentRun: class {}, AiAgentRunStep: class {}, AiAgentRunToolCall: class {} }))
jest.mock('../lib/report-ai-assistant-error', () => ({ reportAiAssistantError: jest.fn() }))
jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

const testLogger = jest
  .requireMock('@open-mercato/shared/lib/logger')
  .createLogger('test') as Record<'debug' | 'info' | 'warn' | 'error', jest.Mock>
const reportAiAssistantErrorMock = jest.requireMock('../lib/report-ai-assistant-error')
  .reportAiAssistantError as jest.Mock

const outputSchema = z.object({ summary: z.string() })
type Output = z.infer<typeof outputSchema>

const authContext = {
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  userId: 'user-1',
  features: ['customers.email.summarize'],
  isSuperAdmin: false,
}

function buildRequestScope(): { root: AwilixContainer; scope: AwilixContainer } {
  const root = createContainer({ injectionMode: InjectionMode.CLASSIC })
  getProcessDiRegistrar(register)!(root)
  const scope = root.createScope().register({ em: asValue({ fork: () => ({}) }) })
  return { root, scope }
}

function buildInput(container: AwilixContainer, abortSignal?: AbortSignal): AgentObjectRunnerInput<Output> {
  return {
    agentId: 'customers.email_thread_summarizer',
    input: 'Subject: renewal',
    schemaName: 'CustomersEmailThreadSummary',
    outputSchema,
    container,
    authContext,
    abortSignal,
  }
}

function resolveRunner(scope: AwilixContainer): AgentObjectRunner {
  const runner = resolveOptionalAgentObjectRunner(scope)
  if (!runner) throw new Error('[internal] agent object runner is not registered')
  return runner
}

function expectNothingRecorded(): void {
  expect(testLogger.debug).not.toHaveBeenCalled()
  expect(testLogger.info).not.toHaveBeenCalled()
  expect(testLogger.warn).not.toHaveBeenCalled()
  expect(testLogger.error).not.toHaveBeenCalled()
  expect(reportAiAssistantErrorMock).not.toHaveBeenCalled()
}

describe('ai_assistant DI agent object runner', () => {
  let containers: AwilixContainer[] = []

  beforeEach(() => {
    jest.clearAllMocks()
    mockRunAiAgentObject.mockResolvedValue({ mode: 'generate', object: { summary: 'ok' } })
  })

  afterEach(async () => {
    await Promise.all(containers.map((container) => container.dispose()))
    containers = []
  })

  function openRequestScope(): AwilixContainer {
    const { root, scope } = buildRequestScope()
    containers = [scope, root]
    return scope
  }

  it('resolves from a request scope under CLASSIC injection without loading the agent runtime', async () => {
    const scope = openRequestScope()

    expect(scope.hasRegistration(AI_AGENT_OBJECT_RUNNER)).toBe(true)
    const runner = resolveRunner(scope)
    expect(typeof runner.runObject).toBe('function')
    expect(scope.resolve(AI_AGENT_OBJECT_RUNNER)).toBe(runner)
    expect(mockRuntimeLoaded).not.toHaveBeenCalled()

    await runner.runObject(buildInput(scope))
    expect(mockRuntimeLoaded).toHaveBeenCalledTimes(1)
  })

  it('runs a toolless generate call with an unpersisted trace on the caller container', async () => {
    const scope = openRequestScope()
    const abortController = new AbortController()

    const result = await resolveRunner(scope).runObject(buildInput(scope, abortController.signal))

    expect(result).toEqual({ object: { summary: 'ok' } })
    expect(mockRunAiAgentObject).toHaveBeenCalledTimes(1)
    const runtimeInput = mockRunAiAgentObject.mock.calls[0][0] as Record<string, unknown>
    expect(Object.keys(runtimeInput).sort()).toEqual(
      ['abortSignal', 'agentId', 'authContext', 'container', 'input', 'output', 'trace'],
    )
    expect(runtimeInput.agentId).toBe('customers.email_thread_summarizer')
    expect(runtimeInput.input).toBe('Subject: renewal')
    expect(runtimeInput.container).toBe(scope)
    expect(runtimeInput.authContext).toBe(authContext)
    expect(runtimeInput.abortSignal).toBe(abortController.signal)
    expect(runtimeInput.trace).toEqual({ persist: false })
    const output = runtimeInput.output as Record<string, unknown>
    expect(output).toEqual({ schemaName: 'CustomersEmailThreadSummary', schema: outputSchema, mode: 'generate' })
    expect(output.schema).toBe(outputSchema)
    expect('enableTools' in runtimeInput).toBe(false)
  })

  it('does not forward tool, trace or model options a caller adds to the port input', async () => {
    const scope = openRequestScope()
    const widened = {
      ...buildInput(scope),
      enableTools: true,
      trace: { persist: true },
      modelOverride: 'other-model',
      providerOverride: 'other-provider',
      generateObject: jest.fn(),
      loop: { maxSteps: 9 },
    }

    await resolveRunner(scope).runObject(widened)

    const runtimeInput = mockRunAiAgentObject.mock.calls[0][0] as Record<string, unknown>
    expect(Object.keys(runtimeInput).sort()).toEqual(
      ['abortSignal', 'agentId', 'authContext', 'container', 'input', 'output', 'trace'],
    )
    expect(runtimeInput.trace).toEqual({ persist: false })
  })

  it('returns only the object of a generate result', async () => {
    const scope = openRequestScope()
    mockRunAiAgentObject.mockResolvedValue({
      mode: 'generate',
      object: { summary: 'ok' },
      finishReason: 'stop',
      usage: { inputTokens: 10, outputTokens: 2 },
      warnings: [{ type: 'unsupported' }],
      steps: [],
      runId: 'run-1',
    })

    const result = await resolveRunner(scope).runObject(buildInput(scope))

    expect(Object.keys(result)).toEqual(['object'])
    expect(result.object).toEqual({ summary: 'ok' })
  })

  it('rejects a stream-shaped result instead of returning it', async () => {
    const scope = openRequestScope()
    mockRunAiAgentObject.mockResolvedValue({
      mode: 'stream',
      object: Promise.resolve({ summary: 'leaked' }),
      partialObjectStream: (async function* partials() {})(),
      textStream: (async function* deltas() {})(),
      runId: 'run-1',
    })

    await expect(resolveRunner(scope).runObject(buildInput(scope))).rejects.toThrow(
      '[internal] Agent object runner received a non-generate result',
    )
  })

  it('rethrows the same runtime error without logging or reporting it', async () => {
    const scope = openRequestScope()
    const failure = Object.assign(new Error('provider rejected: Subject: renewal'), {
      requestBodyValues: { prompt: 'Subject: renewal' },
    })
    mockRunAiAgentObject.mockRejectedValue(failure)

    await expect(resolveRunner(scope).runObject(buildInput(scope))).rejects.toBe(failure)

    expectNothingRecorded()
  })
})
