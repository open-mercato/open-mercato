import { z } from 'zod'
import { defineAiTool } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-tool-definition'
import type { AiToolDefinition } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'
import { DELEGATE_TOOL_ID, ensureAgentsLoaded } from './lib/sdk/defineAgent'
import { resolveAgentRegistry } from './lib/sdk/agentRegistry'
import type { AgentRuntimeService } from './lib/runtime/agentRuntime'
import { getAgentSkill, getAgentSkillScript } from './lib/runtime/fileAgentSkills'
import { runSandboxedScript } from './lib/runtime/sandboxedScript'
import { getCurrentRunAbortSignal, getCurrentRunInvoker, getCurrentRunWebAccess } from './lib/runtime/runContext'
import { markPrivateDataRead } from './lib/runtime/runWebAccess'
import { resolveActiveAgentId, resolveActiveAgentRunContext } from './lib/runtime/activeAgent'
import {
  AGENT_INVOKE_DENIED_CODE,
  AGENT_PRINCIPAL_MISSING_CODE,
  isAgentAttachmentError,
  isAgentInvokeDeniedError,
  isAgentPrincipalMissingError,
} from './lib/runtime/errors'
import { agentResultPayload } from './lib/runtime/agentResultPayload'
import { webSearchTool, webFetchTool } from './lib/webSearch/tools'
import {
  authorInspectCatalogTool,
  authorProposeDraftTool,
} from './lib/authoring/authoringTools'

/** Tool id of the skill progressive-disclosure helper. */
export const LOAD_SKILL_TOOL_ID = 'agent_orchestrator.load_skill'

/** Tool id of the sandboxed skill-script / local-tool runner (Phase 5). */
export const RUN_SKILL_SCRIPT_TOOL_ID = 'agent_orchestrator.run_skill_script'

/** `delegate_agent` refusal: the call belongs to no active agent run. */
export const DELEGATE_NO_ACTIVE_RUN_CODE = 'no_active_run'

/** `delegate_agent` refusal: the target is not a declared sub-agent of the calling agent. */
export const DELEGATE_SUB_AGENT_NOT_ALLOWED_CODE = 'sub_agent_not_allowed'

const delegateInput = z.object({
  agentId: z.string().min(1).describe('Id of the sub-agent to run (must be a researcher agent).'),
  input: z.unknown().describe('Input payload passed to the sub-agent (shape is sub-agent specific).'),
})

/** Default wall-clock budget for a delegated sub-agent run (ms) — deliberately far
 * below the top-level `OM_AGENT_RUN_TIMEOUT_MS` so a hung sub-agent tool (e.g. a
 * wedged web_search navigation) fails fast and returns an error to the orchestrator
 * instead of blocking it for the full top-level deadline. */
const DEFAULT_DELEGATE_RUN_TIMEOUT_MS = 3 * 60_000

/** Resolve the delegated-run wall-clock budget from `OM_AGENT_DELEGATE_RUN_TIMEOUT_MS`,
 * falling back to {@link DEFAULT_DELEGATE_RUN_TIMEOUT_MS}. A non-positive/NaN override is ignored. */
function resolveDelegateRunTimeoutMs(): number {
  const raw = process.env.OM_AGENT_DELEGATE_RUN_TIMEOUT_MS
  if (raw != null && raw !== '') {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return DEFAULT_DELEGATE_RUN_TIMEOUT_MS
}

/**
 * Sub-agent-as-tool: lets a parent agent run another agent as a read-only
 * sub-agent and fan several out in parallel (the model emits multiple calls in
 * one step; the SDK runs them concurrently). Propose-only is preserved:
 *
 *  - the tool is `isMutation: false` — never gated, never a write;
 *  - the target MUST be one of the `subAgents` declared by the calling agent,
 *    which is resolved server-side (`resolveActiveAgentId`) and never taken from
 *    the model; a call with no resolvable parent run is refused (fail closed);
 *  - the target MUST be an `researcher` agent (sub-agents inform; only the
 *    parent proposes), so no nested proposals are created;
 *  - the target may NOT itself delegate (no `subAgents`), which caps tree depth
 *    at one and prevents cycles;
 *  - the sub-agent runs under the SAME caller scope/ACL — never escalated.
 *
 * Errors are returned as data (`{ ok: false }`) so one failed sub-task never
 * crashes the parent loop.
 */
const delegateAgentTool: AiToolDefinition = {
  name: DELEGATE_TOOL_ID,
  displayName: 'Delegate to sub-agent',
  description:
    'Run another agent as a read-only sub-agent and return its result. Only the current agent declared sub-agents (researcher, non-delegating) may be targeted. Call multiple times in one step to fan out in parallel.',
  inputSchema: delegateInput,
  requiredFeatures: ['agent_orchestrator.agents.run'],
  isMutation: false,
  tags: ['read', 'agent_orchestrator'],
  async handler(rawInput, ctx) {
    const { agentId, input } = delegateInput.parse(rawInput)
    if (!ctx.tenantId || !ctx.organizationId || !ctx.userId) {
      return { ok: false as const, agentId, error: 'missing tenant/org/user scope' }
    }

    const activeRun = await resolveActiveAgentRunContext(ctx.container, ctx.sessionId, {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
    })
    if (!activeRun) {
      return { ok: false as const, agentId, error: DELEGATE_NO_ACTIVE_RUN_CODE }
    }
    const parentAgentId = activeRun.agentId
    const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
    const agentRegistry = resolveAgentRegistry(ctx.container)
    const parentEntry = await agentRegistry.get(parentAgentId, scope)
    if (!parentEntry || !parentEntry.subAgents.includes(agentId)) {
      return { ok: false as const, agentId, error: DELEGATE_SUB_AGENT_NOT_ALLOWED_CODE }
    }
    const entry = await agentRegistry.get(agentId, scope)
    if (!entry) {
      return { ok: false as const, agentId, error: `unknown sub-agent "${agentId}"` }
    }
    if (entry.resultKind !== 'research') {
      return { ok: false as const, agentId, error: 'only research sub-agents may be delegated to' }
    }
    if (entry.subAgents.length > 0) {
      return { ok: false as const, agentId, error: 'sub-agents may not delegate further (depth capped at 1)' }
    }

    // Only a native sub-agent shares this run's web access record; what another
    // runtime read is unknown, so its result counts as private data.
    if (entry.runtime !== 'native') {
      const webAccess = getCurrentRunWebAccess()
      if (webAccess) markPrivateDataRead(webAccess)
    }

    try {
      const agentRuntime = ctx.container.resolve('agentRuntime') as AgentRuntimeService
      // Forward the parent run's id and origin (`runtime` | `eval`) resolved via
      // `resolveActiveAgentRunContext` (in-process async run context) so nested
      // sub-agent runs link `parent_run_id` and keep eval runs out of production
      // metric rollups.
      const parentRunId = activeRun.runId
      const delegatedSource = activeRun.source
      const parentInvoker = getCurrentRunInvoker()
      const parentAbortSignal = getCurrentRunAbortSignal()
      const result = await agentRuntime.run(agentId, input, {
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
        userId: ctx.userId,
        // Bound the delegated run well below the top-level budget so a hung
        // sub-agent tool (e.g. a wedged web_search navigation) fails fast and
        // returns an error to the orchestrator instead of blocking it for an hour.
        runTimeoutMs: resolveDelegateRunTimeoutMs(),
        ...(parentRunId ? { parentRunId } : {}),
        // Inherit the parent's origin so an eval replay's sub-agent runs are not
        // counted as production traffic in the agent's metric rollups.
        ...(delegatedSource ? { source: delegatedSource } : {}),
        ...(parentInvoker ? { invoker: parentInvoker } : {}),
        ...(parentAbortSignal ? { abortSignal: parentAbortSignal } : {}),
        entryPoint: 'delegate',
      })
      return { ok: true as const, agentId, data: agentResultPayload(result) }
    } catch (err) {
      if (isAgentInvokeDeniedError(err)) {
        return { ok: false as const, agentId, error: AGENT_INVOKE_DENIED_CODE }
      }
      if (isAgentPrincipalMissingError(err)) {
        return { ok: false as const, agentId, error: AGENT_PRINCIPAL_MISSING_CODE }
      }
      if (isAgentAttachmentError(err)) {
        return { ok: false as const, agentId, error: err.code }
      }
      const message = err instanceof Error ? err.message : String(err)
      return { ok: false as const, agentId, error: message }
    }
  },
}

const loadSkillInput = z.object({
  skillId: z
    .string()
    .min(1)
    .describe('Id of the skill to load. Must be one of the active agent allowed skills.'),
})

/**
 * Progressive-disclosure helper for agent-local skills. Returns a skill's full
 * content on demand along with any TEMPLATE.md and examples.
 *
 * The allowed skill set is the ACTIVE agent's skills — resolved server-side from
 * the in-process native run context — NEVER trusted from the model. Outcomes:
 *
 *  - no active in-process run → `{ ok:false, code:'no_active_run' }`.
 *  - skillId not registered for the active agent → `{ ok:false, code:'skill_not_allowed' }`.
 *  - otherwise → `{ ok:true, instructions, template?, examples }`.
 *
 * Propose-only: `isMutation:false` — it only reads skill content.
 */
const loadSkillTool: AiToolDefinition = {
  name: LOAD_SKILL_TOOL_ID,
  displayName: 'Load agent skill',
  description:
    'Load the full instructions (and optional template + examples) of one of the current agent skills, by skill id.',
  inputSchema: loadSkillInput,
  requiredFeatures: ['agent_orchestrator.agents.run'],
  isMutation: false,
  tags: ['read', 'agent_orchestrator'],
  async handler(rawInput, ctx) {
    const { skillId } = loadSkillInput.parse(rawInput)
    const agentId = await resolveActiveAgentId(ctx.container, ctx.sessionId)
    if (!agentId) {
      return { ok: false as const, code: 'no_active_run' as const, error: 'no active run for this call' }
    }
    // Populate the file-agent skill registry before resolving — on a fresh
    // process this tool can be the first agent_orchestrator call, so the
    // registry would otherwise be empty and reject a valid skill.
    await ensureAgentsLoaded()
    const skill = getAgentSkill(agentId, skillId)
    if (!skill) {
      return {
        ok: false as const,
        code: 'skill_not_allowed' as const,
        error: `skill "${skillId}" is not available to the active agent`,
      }
    }
    return {
      ok: true as const,
      instructions: skill.instructions,
      ...(skill.template != null ? { template: skill.template } : {}),
      examples: skill.examples,
    }
  },
}

const runSkillScriptInput = z.object({
  skillId: z
    .string()
    .min(1)
    .describe('Id of the skill the script belongs to (one of the current agent skills).'),
  scriptName: z
    .string()
    .min(1)
    .describe('Script basename without extension (e.g. `scripts/score.ts` → "score").'),
  args: z.unknown().optional().describe('Arguments passed to the script `run(args)` function.'),
})

/**
 * Run one of the active agent's sandboxed helper scripts (Phase 5) — a skill
 * `scripts/<name>.ts` or a local tool file (carried under the synthetic
 * `__agent_tools__` skill id) — and return its value.
 *
 * The active agent + its allowed skill/script set are resolved server-side from
 * the in-process native run context — NEVER trusted from the model.
 * The script source runs in the Code Mode `isolated-vm` sandbox: no fs/net/
 * imports, a hard 30s cap, and per-call ACL via `requiredFeatures` + the session
 * token. A script is a pure function of its `args`, so this stays propose-only —
 * it can compute, not mutate. Errors are returned as data, never thrown.
 */
const runSkillScriptTool: AiToolDefinition = {
  name: RUN_SKILL_SCRIPT_TOOL_ID,
  displayName: 'Run agent skill script',
  description:
    'Run one of the current agent sandboxed helper scripts by skill id + script name and return its result. Scripts are pure functions of their args (no fs/net/side effects) executed in a sandbox.',
  inputSchema: runSkillScriptInput,
  requiredFeatures: ['agent_orchestrator.agents.run'],
  isMutation: false,
  tags: ['read', 'agent_orchestrator'],
  async handler(rawInput, ctx) {
    const { skillId, scriptName, args } = runSkillScriptInput.parse(rawInput)
    const agentId = await resolveActiveAgentId(ctx.container, ctx.sessionId)
    if (!agentId) {
      return { ok: false as const, code: 'no_active_run' as const, error: 'no active run for this call' }
    }
    // Populate the file-agent skill registry before resolving — on a fresh
    // process this tool can be the first agent_orchestrator call, so the
    // registry would otherwise be empty and reject a valid skill/script.
    await ensureAgentsLoaded()
    if (!getAgentSkill(agentId, skillId)) {
      return {
        ok: false as const,
        code: 'skill_not_allowed' as const,
        error: `skill "${skillId}" is not available to the active agent`,
      }
    }
    const script = getAgentSkillScript(agentId, skillId, scriptName)
    if (!script) {
      return {
        ok: false as const,
        code: 'script_not_found' as const,
        error: `script "${scriptName}" not found in skill "${skillId}"`,
      }
    }
    const outcome = await runSandboxedScript({ source: script.source, args })
    if (!outcome.ok) {
      return { ok: false as const, code: outcome.code, error: outcome.error }
    }
    return { ok: true as const, result: outcome.result }
  },
}

export const aiTools: AiToolDefinition[] = [
  delegateAgentTool,
  loadSkillTool,
  runSkillScriptTool,
  webSearchTool,
  webFetchTool,
  authorInspectCatalogTool,
  authorProposeDraftTool,
]

export default aiTools
