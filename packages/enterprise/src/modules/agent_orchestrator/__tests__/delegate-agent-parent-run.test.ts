import { z } from 'zod'
import { aiTools } from '../ai-tools'
import { DELEGATE_TOOL_ID, defineAgent } from '../lib/sdk/defineAgent'
import { withRunContext } from '../lib/runtime/runContext'
import { resolveActiveAgentRunContext } from '../lib/runtime/activeAgent'

// `delegate_agent` resolves the active parent run exclusively from the
// in-process run-context AsyncLocalStorage (`withRunContext`). Calls outside an
// active native run — including external MCP calls carrying a sessionId — fail
// closed with `no_active_run`.
describe('delegate_agent parentRunId resolution (in-process run context)', () => {
  const schema = z.object({ kind: z.literal('research'), data: z.unknown() })

  it('resolves parentRunId from the active in-process run context', async () => {
    defineAgent({
      id: 'test.delegate_target',
      moduleId: 'agent_orchestrator',
      label: 'Target',
      description: 'Researcher sub-agent.',
      instructions: 'BASE',
      result: { kind: 'research', schema },
    })
    defineAgent({
      id: 'test.delegate_parent',
      moduleId: 'agent_orchestrator',
      label: 'Parent',
      description: 'Parent that declares the target.',
      instructions: 'BASE',
      result: { kind: 'research', schema },
      subAgents: ['test.delegate_target'],
    })

    const delegateTool = aiTools.find((tool) => tool.name === DELEGATE_TOOL_ID)
    expect(delegateTool).toBeDefined()

    let capturedParentRunId: string | undefined
    const agentRuntime = {
      run: async (_agentId: string, _input: unknown, opts: { parentRunId?: string }) => {
        capturedParentRunId = opts.parentRunId
        return { kind: 'research' as const, data: { ok: true } }
      },
    }
    const container = {
      resolve: (name: string) => (name === 'agentRuntime' ? agentRuntime : undefined),
    }
    const ctx = {
      tenantId: 't1',
      organizationId: 'o1',
      userId: 'u1',
      container,
      userFeatures: [],
      isSuperAdmin: false,
    }

    const result = await withRunContext(
      'run-from-context',
      () => delegateTool!.handler({ agentId: 'test.delegate_target', input: { foo: 1 } }, ctx as never),
      undefined,
      undefined,
      undefined,
      'test.delegate_parent',
    )
    expect(result).toMatchObject({ ok: true, agentId: 'test.delegate_target' })
    expect(capturedParentRunId).toBe('run-from-context')
  })

  it('refuses delegation outside an active run context even when sessionId is supplied', async () => {
    defineAgent({
      id: 'test.delegate_target_2',
      moduleId: 'agent_orchestrator',
      label: 'Target 2',
      description: 'Researcher sub-agent.',
      instructions: 'BASE',
      result: { kind: 'research', schema },
    })

    const delegateTool = aiTools.find((tool) => tool.name === DELEGATE_TOOL_ID)
    const run = jest.fn()
    const container = {
      resolve: (name: string) => (name === 'agentRuntime' ? { run } : undefined),
    }
    const ctx = {
      tenantId: 't1',
      organizationId: 'o1',
      userId: 'u1',
      sessionId: 'sess_external',
      container,
      userFeatures: [],
      isSuperAdmin: false,
    }

    const active = await resolveActiveAgentRunContext(container as never, 'sess_external', {
      tenantId: 't1',
      organizationId: 'o1',
    })
    expect(active).toBeNull()

    const result = await delegateTool!.handler(
      { agentId: 'test.delegate_target_2', input: {} },
      ctx as never,
    )
    expect(result).toEqual({ ok: false, agentId: 'test.delegate_target_2', error: 'no_active_run' })
    expect(run).not.toHaveBeenCalled()
  })

  it('propagates source="eval" through delegate_agent on the in-process path', async () => {
    defineAgent({
      id: 'test.delegate_eval_target',
      moduleId: 'agent_orchestrator',
      label: 'Eval Target',
      description: 'Researcher sub-agent.',
      instructions: 'BASE',
      result: { kind: 'research', schema },
    })
    defineAgent({
      id: 'test.delegate_eval_parent',
      moduleId: 'agent_orchestrator',
      label: 'Eval Parent',
      description: 'Parent that delegates under eval.',
      instructions: 'BASE',
      result: { kind: 'research', schema },
      subAgents: ['test.delegate_eval_target'],
    })

    const delegateTool = aiTools.find((tool) => tool.name === DELEGATE_TOOL_ID)
    let capturedOpts: { parentRunId?: string; source?: 'runtime' | 'eval' } | undefined
    const agentRuntime = {
      run: async (_agentId: string, _input: unknown, opts: { parentRunId?: string; source?: 'runtime' | 'eval' }) => {
        capturedOpts = opts
        return { kind: 'research' as const, data: { ok: true } }
      },
    }
    const container = {
      resolve: (name: string) => (name === 'agentRuntime' ? agentRuntime : undefined),
    }
    const ctx = {
      tenantId: 't1',
      organizationId: 'o1',
      userId: 'u1',
      container,
      userFeatures: [],
      isSuperAdmin: false,
    }

    const result = await withRunContext(
      'eval-parent-run-1',
      () => delegateTool!.handler({ agentId: 'test.delegate_eval_target', input: { q: 1 } }, ctx as never),
      'eval',
      undefined,
      undefined,
      'test.delegate_eval_parent',
    )
    expect(result).toMatchObject({ ok: true, agentId: 'test.delegate_eval_target' })
    expect(capturedOpts?.parentRunId).toBe('eval-parent-run-1')
    expect(capturedOpts?.source).toBe('eval')
  })
})
