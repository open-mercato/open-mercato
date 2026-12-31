import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import * as replayModule from '../lib/eval/evalReplayService'
import { runEvalGate } from '../lib/eval/evalGate'

const SCOPE = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }
const AGENT = 'deals.health_check'

function createContainer() {
  const em = {
    fork: () => em,
    find: jest.fn(async () => [{ id: 'case-1' }]),
    findOne: jest.fn(async () => null),
    flush: jest.fn(async () => undefined),
  } as unknown as EntityManager
  const execute = jest.fn(async (commandId: string) => {
    if (commandId === 'agent_orchestrator.evalRuns.start') return { result: { suiteRunId: 'suite-1', caseRunCount: 1 } }
    return { result: { suiteRunId: 'suite-1', status: 'completed', outcome: 'passed', passScore: 1, errorCount: 0 } }
  })
  const container = {
    resolve: (name: string) => (name === 'em' ? em : { execute }),
  } as unknown as AwilixContainer
  return { container, execute }
}

describe('runEvalGate judge gating policy', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('defaults judgeMayGate to false when allowJudgeGate is omitted or false', async () => {
    jest.spyOn(replayModule, 'replaySuiteRun').mockResolvedValue(undefined)
    const { container, execute } = createContainer()

    await runEvalGate(container, { agentDefinitionId: AGENT, scope: SCOPE, snapshot: 'latest' })
    const defaultStart = execute.mock.calls.find(([id]) => id === 'agent_orchestrator.evalRuns.start')?.[1] as {
      input: Record<string, unknown>
    }
    expect(defaultStart.input.judgeMayGate).toBe(false)

    execute.mockClear()
    await runEvalGate(container, { agentDefinitionId: AGENT, scope: SCOPE, snapshot: 'latest', allowJudgeGate: false })
    const falseStart = execute.mock.calls.find(([id]) => id === 'agent_orchestrator.evalRuns.start')?.[1] as {
      input: Record<string, unknown>
    }
    expect(falseStart.input.judgeMayGate).toBe(false)
  })

  it('passes judgeMayGate: true when allowJudgeGate is true', async () => {
    jest.spyOn(replayModule, 'replaySuiteRun').mockResolvedValue(undefined)
    const { container, execute } = createContainer()

    await runEvalGate(container, { agentDefinitionId: AGENT, scope: SCOPE, snapshot: 'latest', allowJudgeGate: true })
    const startCall = execute.mock.calls.find(([id]) => id === 'agent_orchestrator.evalRuns.start')?.[1] as {
      input: Record<string, unknown>
    }
    expect(startCall.input.judgeMayGate).toBe(true)
  })
})
