import {
  aiTools,
  LOAD_SKILL_TOOL_ID,
  RUN_SKILL_SCRIPT_TOOL_ID,
} from '../ai-tools'
import { DELEGATE_TOOL_ID } from '../lib/sdk/defineAgent'

describe('native-run-only MCP tools fail closed outside withRunContext even with sessionId', () => {
  const baseCtx = {
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userId: 'user-1',
    sessionId: 'external-mcp-session-token',
    container: { resolve: jest.fn() } as never,
  }

  it('load_skill returns { ok: false, code: "no_active_run", error: "no active run for this call" }', async () => {
    const tool = aiTools.find((t) => t.name === LOAD_SKILL_TOOL_ID)!
    expect(tool).toBeDefined()
    const result = await tool.handler({ skillId: 'any-skill' }, baseCtx as never)
    expect(result).toEqual({
      ok: false,
      code: 'no_active_run',
      error: 'no active run for this call',
    })
  })

  it('run_skill_script returns { ok: false, code: "no_active_run", error: "no active run for this call" }', async () => {
    const tool = aiTools.find((t) => t.name === RUN_SKILL_SCRIPT_TOOL_ID)!
    expect(tool).toBeDefined()
    const result = await tool.handler({ skillId: 'any-skill', scriptName: 'calc' }, baseCtx as never)
    expect(result).toEqual({
      ok: false,
      code: 'no_active_run',
      error: 'no active run for this call',
    })
  })

  it('delegate_agent returns { ok: false, agentId, error: "no_active_run" } without a code field', async () => {
    const tool = aiTools.find((t) => t.name === DELEGATE_TOOL_ID)!
    expect(tool).toBeDefined()
    const result = await tool.handler({ agentId: 'deals.activity_scan', input: {} }, baseCtx as never)
    expect(result).toEqual({
      ok: false,
      agentId: 'deals.activity_scan',
      error: 'no_active_run',
    })
    expect('code' in (result as Record<string, unknown>)).toBe(false)
  })
})
