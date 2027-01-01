const emit = jest.fn(async (_event: string, _payload: Record<string, unknown>) => undefined)
jest.mock('../events', () => ({ emitAgentOrchestratorEvent: emit }))

import { createNativeRunProgressReporter } from '../lib/runtime/nativeRunProgress'
import type { AgentRunCtx } from '../lib/runtime/persistence'
import { agentRunRequestSchema } from '../data/validators'

const ctx: AgentRunCtx = { tenantId: 't-1', organizationId: 'o-1', userId: 'u-1', progressClientRunId: 'client-1' }
const options = { agentId: 'custom.demo', runId: 'run-1', maxSteps: 5, toolIds: ['sales.get_order'] }

describe('createNativeRunProgressReporter', () => {
  beforeEach(() => emit.mockClear())

  it('stays silent when the caller did not ask for progress', () => {
    expect(createNativeRunProgressReporter({ ...options, ctx: { ...ctx, progressClientRunId: undefined } })).toBeNull()
  })

  it('addresses the calling user and carries no tool arguments, output or invented tool names', () => {
    const reporter = createNativeRunProgressReporter({ ...options, ctx })!
    reporter.modelCallStarted({ stepNumber: 1 })
    reporter.modelCallEnded({
      content: [
        { type: 'text', text: 'secret answer' },
        { type: 'tool-call', toolName: 'sales__get_order', input: { email: 'secret@example.com' } },
        { type: 'tool-call', toolName: 'made_up_by_the_model' },
      ],
    })
    expect(emit).toHaveBeenLastCalledWith('agent_orchestrator.run.progress', {
      id: 'run-1',
      runId: 'run-1',
      agentId: 'custom.demo',
      tenantId: 't-1',
      organizationId: 'o-1',
      recipientUserId: 'u-1',
      clientRunId: 'client-1',
      sequence: 2,
      stage: 'tools_started',
      stepIndex: 1,
      maxSteps: 5,
      toolNames: ['sales.get_order'],
    })
  })

  it('never throws when the event bus fails', () => {
    emit.mockImplementationOnce(() => { throw new Error('bus down') })
    const reporter = createNativeRunProgressReporter({ ...options, ctx })!
    expect(() => reporter.report('started')).not.toThrow()
  })

  it('accepts only a UUID correlation id on the run request', () => {
    expect(agentRunRequestSchema.safeParse({ input: {}, clientRunId: 'nope' }).success).toBe(false)
  })
})
