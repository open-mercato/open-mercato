import { z } from 'zod'
import { aiTools } from '../ai-tools'
import { DELEGATE_TOOL_ID, defineAgent } from '../lib/sdk/defineAgent'
import { withRunContext } from '../lib/runtime/runContext'
import { resolveActiveAgentRunContext } from '../lib/runtime/activeAgent'

// On the OpenCode path the delegate_agent tool runs in the separate
// `mcp:serve-http` process, where the in-process run-context AsyncLocalStorage is
// never set (`getCurrentRunId()` is undefined). The handler must then resolve the
// parent run id from the caller's run session via `agentRunSessionStore` so the
// nested sub-agent run still records `parent_run_id`.
describe('delegate_agent parentRunId fallback (OpenCode/MCP path)', () => {
  const schema = z.object({ kind: z.literal('research'), data: z.unknown() })

  it('resolves parentRunId from the caller session when the run context is absent', async () => {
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
    const agentRunSessionStore = {
      resolveActiveRunId: async (token: string) =>
        token === 'sess_test' ? 'run-from-session' : null,
      resolveActiveAgentId: async (token: string) =>
        token === 'sess_test' ? 'test.delegate_parent' : null,
    }
    const container = {
      resolve: (name: string) =>
        name === 'agentRuntime'
          ? agentRuntime
          : name === 'agentRunSessionStore'
            ? agentRunSessionStore
            : undefined,
    }
    const ctx = {
      tenantId: 't1',
      organizationId: 'o1',
      userId: 'u1',
      sessionId: 'sess_test',
      container,
      userFeatures: [],
      isSuperAdmin: false,
    }

    const result = await delegateTool!.handler(
      { agentId: 'test.delegate_target', input: { foo: 1 } },
      ctx as never,
    )
    expect(result).toMatchObject({ ok: true, agentId: 'test.delegate_target' })
    expect(capturedParentRunId).toBe('run-from-session')
  })

  it('refuses the delegation when the caller session resolves no active run', async () => {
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
    const agentRunSessionStore = {
      resolveActiveRunId: async () => null,
      resolveActiveAgentId: async () => null,
    }
    const container = {
      resolve: (name: string) =>
        name === 'agentRuntime'
          ? { run }
          : name === 'agentRunSessionStore'
            ? agentRunSessionStore
            : undefined,
    }
    const ctx = {
      tenantId: 't1',
      organizationId: 'o1',
      userId: 'u1',
      sessionId: 'sess_no_run',
      container,
      userFeatures: [],
      isSuperAdmin: false,
    }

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

  it('propagates source="eval" through delegate_agent on the cross-process session path', async () => {
    defineAgent({
      id: 'test.delegate_session_eval_target',
      moduleId: 'agent_orchestrator',
      label: 'Session Eval Target',
      description: 'Researcher sub-agent.',
      instructions: 'BASE',
      result: { kind: 'research', schema },
    })
    defineAgent({
      id: 'test.delegate_session_eval_parent',
      moduleId: 'agent_orchestrator',
      label: 'Session Eval Parent',
      description: 'Parent running over MCP session.',
      instructions: 'BASE',
      result: { kind: 'research', schema },
      subAgents: ['test.delegate_session_eval_target'],
    })

    const delegateTool = aiTools.find((tool) => tool.name === DELEGATE_TOOL_ID)
    let capturedOpts: { parentRunId?: string; source?: 'runtime' | 'eval' } | undefined
    const agentRuntime = {
      run: async (_agentId: string, _input: unknown, opts: { parentRunId?: string; source?: 'runtime' | 'eval' }) => {
        capturedOpts = opts
        return { kind: 'research' as const, data: { ok: true } }
      },
    }
    const agentRunSessionStore = {
      resolveActiveRunId: async (token: string) => (token === 'sess_eval' ? 'run-eval-session-1' : null),
      resolveActiveAgentId: async (token: string) => (token === 'sess_eval' ? 'test.delegate_session_eval_parent' : null),
    }
    const findOne = jest.fn(async (_entity: unknown, where: Record<string, unknown>) =>
      where.id === 'run-eval-session-1' && where.tenantId === 't1' && where.organizationId === 'o1'
        ? { id: 'run-eval-session-1', source: 'eval' }
        : null,
    )
    const em = { fork: () => ({ findOne }) }
    const container = {
      resolve: (name: string) => {
        if (name === 'agentRuntime') return agentRuntime
        if (name === 'agentRunSessionStore') return agentRunSessionStore
        if (name === 'em') return em
        return undefined
      },
    }
    const ctx = {
      tenantId: 't1',
      organizationId: 'o1',
      userId: 'u1',
      sessionId: 'sess_eval',
      container,
      userFeatures: [],
      isSuperAdmin: false,
    }

    const active = await resolveActiveAgentRunContext(container as never, 'sess_eval', {
      tenantId: 't1',
      organizationId: 'o1',
    })
    expect(active).toEqual({
      agentId: 'test.delegate_session_eval_parent',
      runId: 'run-eval-session-1',
      source: 'eval',
    })

    const result = await delegateTool!.handler(
      { agentId: 'test.delegate_session_eval_target', input: { q: 2 } },
      ctx as never,
    )
    expect(result).toMatchObject({ ok: true, agentId: 'test.delegate_session_eval_target' })
    expect(capturedOpts?.parentRunId).toBe('run-eval-session-1')
    expect(capturedOpts?.source).toBe('eval')
    expect(findOne).toHaveBeenCalledWith(
      expect.anything(),
      { id: 'run-eval-session-1', tenantId: 't1', organizationId: 'o1' },
      { fields: ['id', 'source'] },
    )
  })
})
