import { aiTools, LOAD_SKILL_TOOL_ID } from '../ai-tools'
import { registerAgentSkills, clearAgentSkills } from '../lib/runtime/fileAgentSkills'
import type { AiToolDefinition } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'
import { withRunContext } from '../lib/runtime/runContext'

// The load_skill MCP tool resolves the active agent from the in-process run
// context (never trusted from the model), checks the requested skill is in
// that agent's allowed set, and returns the skill's instructions/template/
// examples. It must fail closed when no active native run is bound, and deny
// any skill not registered for the active agent.
describe('agent_orchestrator.load_skill', () => {
  const tool = aiTools.find((t) => t.name === LOAD_SKILL_TOOL_ID) as AiToolDefinition

  function makeCtx(sessionId?: string) {
    return {
      sessionId,
      container: {
        resolve: (name: string) => {
          throw new Error(`unexpected resolve("${name}")`)
        },
      },
    } as unknown as Parameters<NonNullable<typeof tool.handler>>[1]
  }

  afterEach(() => clearAgentSkills())

  it('is registered with propose-only metadata and the run feature', () => {
    expect(tool).toBeDefined()
    expect(tool.isMutation).toBe(false)
    expect(tool.requiredFeatures).toEqual(['agent_orchestrator.agents.run'])
  })

  it('returns instructions/template/examples for an allowed skill inside a run context', async () => {
    registerAgentSkills('deals.health_check', [
      { id: 'stage_playbook', instructions: 'PLAYBOOK_BODY', template: 'TEMPLATE_BODY', examples: ['EX_ONE', 'EX_TWO'], tools: [] },
    ])
    const result = (await withRunContext(
      'run-native-1',
      () => tool.handler!({ skillId: 'stage_playbook' }, makeCtx(undefined)),
      undefined,
      undefined,
      undefined,
      'deals.health_check',
    )) as {
      ok: boolean
      instructions?: string
      template?: string
      examples?: string[]
    }
    expect(result.ok).toBe(true)
    expect(result.instructions).toBe('PLAYBOOK_BODY')
    expect(result.template).toBe('TEMPLATE_BODY')
    expect(result.examples).toEqual(['EX_ONE', 'EX_TWO'])
  })

  it('denies a skill not in the active agent set', async () => {
    registerAgentSkills('deals.health_check', [{ id: 'stage_playbook', instructions: 'x', examples: [], tools: [] }])
    registerAgentSkills('support.resolution_advisor', [
      { id: 'resolution_playbook', instructions: 'y', examples: [], tools: [] },
    ])
    const result = (await withRunContext(
      'run-native-2',
      () => tool.handler!({ skillId: 'resolution_playbook' }, makeCtx(undefined)),
      undefined,
      undefined,
      undefined,
      'deals.health_check',
    )) as { ok: boolean; code?: string }
    expect(result.ok).toBe(false)
    expect(result.code).toBe('skill_not_allowed')
  })

  it('fails closed outside a run context even when ctx.sessionId is supplied', async () => {
    registerAgentSkills('deals.health_check', [{ id: 'stage_playbook', instructions: 'x', examples: [], tools: [] }])
    const result = (await tool.handler!({ skillId: 'stage_playbook' }, makeCtx('sess_external'))) as {
      ok: boolean
      code?: string
      error?: string
    }
    expect(result).toEqual({
      ok: false,
      code: 'no_active_run',
      error: 'no active run for this call',
    })
  })

  it('fails closed when no run context or session is present', async () => {
    const result = (await tool.handler!({ skillId: 'stage_playbook' }, makeCtx(undefined))) as {
      ok: boolean
      code?: string
    }
    expect(result.ok).toBe(false)
    expect(result.code).toBe('no_active_run')
  })
})
