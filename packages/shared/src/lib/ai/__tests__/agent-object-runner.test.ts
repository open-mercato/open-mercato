/** @jest-environment node */
import { asFunction, asValue, createContainer } from 'awilix'
import {
  AI_AGENT_OBJECT_RUNNER,
  mapAgentObjectRunnerError,
  resolveOptionalAgentObjectRunner,
  type AgentObjectRunner,
} from '../agent-object-runner'

function namedError(name: string, code?: unknown): Error {
  const error = new Error('[internal] runner failure')
  error.name = name
  if (code !== undefined) Object.assign(error, { code })
  return error
}

describe('resolveOptionalAgentObjectRunner', () => {
  it('uses the documented DI key', () => {
    expect(AI_AGENT_OBJECT_RUNNER).toBe('aiAgentObjectRunner')
  })

  it('returns null when no runner is registered', () => {
    expect(resolveOptionalAgentObjectRunner(createContainer())).toBeNull()
  })

  it('returns the registered runner', () => {
    const runner: AgentObjectRunner = { runObject: jest.fn() }
    const container = createContainer()
    container.register({ [AI_AGENT_OBJECT_RUNNER]: asValue(runner) })

    expect(resolveOptionalAgentObjectRunner(container)).toBe(runner)
  })

  it('resolves a zero-argument factory from a request scope under CLASSIC injection', () => {
    const runner: AgentObjectRunner = { runObject: jest.fn() }
    const root = createContainer({ injectionMode: 'CLASSIC' })
    root.register({ [AI_AGENT_OBJECT_RUNNER]: asFunction(() => runner).scoped() })

    expect(resolveOptionalAgentObjectRunner(root.createScope())).toBe(runner)
  })

  it('propagates an error thrown while constructing a registered runner', () => {
    const container = createContainer()
    container.register({
      [AI_AGENT_OBJECT_RUNNER]: asFunction(() => {
        throw new Error('[internal] runner construction failed')
      }),
    })

    expect(() => resolveOptionalAgentObjectRunner(container)).toThrow('[internal] runner construction failed')
  })
})

describe('mapAgentObjectRunnerError', () => {
  it.each([
    ['no_provider_configured', 'AiModelFactoryError'],
    ['api_key_missing', 'AiModelFactoryError'],
    ['agent_unknown', 'AgentPolicyError'],
    ['execution_mode_not_supported', 'AgentPolicyError'],
  ])('maps code %s to unavailable', (code, name) => {
    expect(mapAgentObjectRunnerError(namedError(name, code))).toBe('unavailable')
  })

  it('maps agent_features_denied to forbidden', () => {
    expect(mapAgentObjectRunnerError(namedError('AgentPolicyError', 'agent_features_denied'))).toBe('forbidden')
  })

  it('maps by code alone, without relying on the error class or name', () => {
    expect(mapAgentObjectRunnerError({ code: 'no_provider_configured' })).toBe('unavailable')
    expect(mapAgentObjectRunnerError({ code: 'agent_features_denied' })).toBe('forbidden')
  })

  it.each(['AbortError', 'TimeoutError'])('maps a %s to failed', (name) => {
    expect(mapAgentObjectRunnerError(namedError(name))).toBe('failed')
  })

  it('maps the errors AbortSignal produces to failed', () => {
    const aborted = new AbortController()
    aborted.abort()

    expect(mapAgentObjectRunnerError(aborted.signal.reason)).toBe('failed')
    expect(mapAgentObjectRunnerError(new DOMException('timed out', 'TimeoutError'))).toBe('failed')
  })

  it('keeps an interrupted run failed even when it carries a mapped code', () => {
    expect(mapAgentObjectRunnerError(namedError('TimeoutError', 'no_provider_configured'))).toBe('failed')
  })

  it.each([
    ['a schema validation failure', namedError('AI_NoObjectGeneratedError')],
    ['another policy code', namedError('AgentPolicyError', 'tool_not_whitelisted')],
    ['a plain error', new Error('[internal] boom')],
    ['a non-string code', namedError('Error', 500)],
    ['a mapped code used as the error name', namedError('agent_features_denied')],
    ['a string', 'no_provider_configured'],
    ['null', null],
    ['undefined', undefined],
  ])('maps %s to failed', (_label, error) => {
    expect(mapAgentObjectRunnerError(error)).toBe('failed')
  })
})
