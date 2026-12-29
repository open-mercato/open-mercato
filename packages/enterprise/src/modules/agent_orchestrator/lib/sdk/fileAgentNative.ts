import {
  defineAiAgent,
  type AiAgentDefinition,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-agent-definition'
import { sanitizeToolNameForModel } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-tools'
import {
  DELEGATE_TOOL_ID,
  FILE_AGENT_LOAD_SKILL_TOOL_ID,
  FILE_AGENT_RUN_SKILL_SCRIPT_TOOL_ID,
  UNTRUSTED_ATTACHMENT_INSTRUCTION,
  type AgentRegistryEntry,
} from './defineAgent'
import { buildUntrustedInputInstruction } from '../guardrails/integrity/untrustedInput'
import { compileOutcome, type JsonSchemaNode } from './outcomeSchema'
import { stripOptionalNulls, toStrictOutcomeSchema } from './strictOutcomeSchema'
import type { FileAgentFile } from '../tokens/types'

export const FILE_AGENT_DELEGATE_TOOL_ID = DELEGATE_TOOL_ID
export { FILE_AGENT_LOAD_SKILL_TOOL_ID, FILE_AGENT_RUN_SKILL_SCRIPT_TOOL_ID }
const AGENT_TOOLS_SKILL_ID = '__agent_tools__'
const OPENCODE_MCP_SERVER_KEY = 'open-mercato'

export type FileAgentSkillSource = {
  id: string
  instructions: string
  template?: string
  scripts?: Array<{ name: string }>
}

/**
 * Give a native file agent a strict-mode variant of its OUTCOME schema for the
 * model, plus the mapping back onto the authored schema (see
 * `strictOutcomeSchema.ts`). The authored `schema` stays the validation contract.
 * The strict variant is sent to every provider: OpenAI requires it, and Anthropic
 * and Google accept it unchanged (verified live, see the runtime spec changelog).
 */
export function attachStrictModelSchema(entry: AgentRegistryEntry): void {
  const authored = entry.outcomeSchema
  if (!authored || entry.resultKind === 'artifact') return
  const strict = toStrictOutcomeSchema(authored)
  entry.modelSchema = compileOutcome({ kind: entry.resultKind, schema: strict }).resultSchema
  const key = entry.resultKind === 'proposal' ? 'proposal' : 'data'
  entry.normalizeModelOutput = (raw) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || !(key in raw)) return raw
    const record = raw as Record<string, unknown>
    return { ...record, [key]: stripOptionalNulls(record[key], authored) }
  }
}

/**
 * Rewrite OpenCode MCP tool names (`open-mercato_<module>_<tool>`) that an
 * out-of-tree AGENT.md or skill names explicitly into the names the native tool
 * loop exposes to the model. Only tools on the agent's own allowlist are mapped,
 * so the rewrite can never point the model at a tool it cannot call.
 */
export function rewriteOpenCodeToolNames(text: string, allowedTools: readonly string[]): string {
  let rewritten = text
  const byLength = [...allowedTools].sort((left, right) => right.length - left.length)
  for (const toolId of byLength) {
    const openCodeName = `${OPENCODE_MCP_SERVER_KEY}_${toolId.replace(/\./g, '_')}`
    if (!rewritten.includes(openCodeName)) continue
    rewritten = rewritten.split(openCodeName).join(sanitizeToolNameForModel(toolId))
  }
  return rewritten
}

const OUTCOME_FENCE_RE = /```json\s*\n[\s\S]*?\n```/

/**
 * The OUTCOME.md guidance that follows the JSON-Schema fence. Read from the
 * baked source files so the native prompt carries the author's guidance.
 */
export function extractOutcomeProse(sourceFiles: readonly FileAgentFile[] | undefined): string {
  const outcome = sourceFiles?.find((file) => file.path === 'OUTCOME.md')
  if (!outcome) return ''
  const body = outcome.content.replace(/^---\s*\n[\s\S]*?\n---\s*\n?/, '')
  const fence = OUTCOME_FENCE_RE.exec(body)
  if (!fence) return body.trim()
  return body.slice(fence.index + fence[0].length).trim()
}

function renderSkillsSection(skills: readonly FileAgentSkillSource[], loadSkillTool: string, runScriptTool: string): string | null {
  const playbooks = skills.filter((skill) => skill.id !== AGENT_TOOLS_SKILL_ID)
  const localTools = skills.find((skill) => skill.id === AGENT_TOOLS_SKILL_ID)?.scripts ?? []
  const lines: string[] = []
  if (playbooks.length) {
    lines.push(
      '## Skills',
      `Load a skill's full instructions, template and examples by calling \`${loadSkillTool}\` with \`{ skillId }\` before you rely on it. Available skills: ${playbooks.map((skill) => skill.id).join(', ')}.`,
    )
    const scripted = playbooks.flatMap((skill) =>
      (skill.scripts ?? []).map((script) => `${skill.id}/${script.name}`),
    )
    if (scripted.length) {
      lines.push(
        `Run a skill script with \`${runScriptTool}\` and \`{ skillId, scriptName, args }\`. Scripts: ${scripted.join(', ')}.`,
      )
    }
  }
  if (localTools.length) {
    lines.push(
      ...(lines.length ? [''] : []),
      '## Local tools',
      `Call a local tool with \`${runScriptTool}\` and \`{ skillId: "${AGENT_TOOLS_SKILL_ID}", scriptName, args }\`. Local tools: ${localTools.map((script) => script.name).join(', ')}.`,
    )
  }
  return lines.length ? lines.join('\n') : null
}

function renderOutcomeSection(
  kind: AgentRegistryEntry['resultKind'],
  schema: JsonSchemaNode | undefined,
  prose: string,
): string | null {
  if (!schema && !prose) return null
  const target = kind === 'proposal' ? 'the `proposal` object' : 'the `data` object'
  return [
    '## Outcome contract',
    ...(schema
      ? [
          `Return your result as the structured output. ${target[0].toUpperCase()}${target.slice(1)} MUST match this JSON Schema:`,
          '',
          '```json',
          JSON.stringify(schema, null, 2),
          '```',
        ]
      : []),
    ...(prose ? ['', prose] : []),
  ].join('\n')
}

/**
 * Build the ai-assistant definition a file-defined agent runs with on the native
 * runtime.
 *
 * This is the load-bearing propose-only gate for native file agents:
 * `readOnly: true` + `mutationPolicy: 'read-only'` makes the ai-assistant
 * runtime strip every `isMutation: true` tool. The allowlist is the agent's own
 * tools, plus the skill tools when it has skills or local tools, plus the
 * delegation tool when it declares sub-agents.
 *
 * `moduleId` defaults to the entry's own; a sub-agent descriptor carries none, so
 * the loader passes its parent's (it drives `OM_AI_<MODULE>_MODEL` resolution).
 */
export function buildFileAgentAiDefinition(
  entry: AgentRegistryEntry,
  skills: readonly FileAgentSkillSource[],
  moduleId: string = entry.moduleId,
): AiAgentDefinition {
  const skillTools = skills.length ? [FILE_AGENT_LOAD_SKILL_TOOL_ID, FILE_AGENT_RUN_SKILL_SCRIPT_TOOL_ID] : []
  const delegationTools = entry.subAgents.length ? [FILE_AGENT_DELEGATE_TOOL_ID] : []
  const allowedTools = Array.from(new Set([...entry.tools, ...skillTools, ...delegationTools]))
  const delegateTool = sanitizeToolNameForModel(FILE_AGENT_DELEGATE_TOOL_ID)
  const subAgentSection = entry.subAgents.length
    ? `## Sub-agents\nDelegate a sub-task by calling the \`${delegateTool}\` tool with \`{ agentId: "<sub-agent id>", input: <sub-task input object> }\`. Issue multiple \`${delegateTool}\` calls in the SAME step to fan out in parallel, then combine their results before returning your outcome. Available sub-agents: ${entry.subAgents.join(', ')}.`
    : null
  const skillsSection = renderSkillsSection(
    skills,
    sanitizeToolNameForModel(FILE_AGENT_LOAD_SKILL_TOOL_ID),
    sanitizeToolNameForModel(FILE_AGENT_RUN_SKILL_SCRIPT_TOOL_ID),
  )
  const outcomeSection = renderOutcomeSection(
    entry.resultKind,
    entry.outcomeSchema,
    extractOutcomeProse(entry.sourceFiles),
  )
  const untrustedInputSection = buildUntrustedInputInstruction(entry.untrustedInputs)
  const untrustedAttachmentSection =
    entry.acceptedMediaTypes && entry.acceptedMediaTypes.length > 0 ? UNTRUSTED_ATTACHMENT_INSTRUCTION : null
  const systemPrompt = rewriteOpenCodeToolNames(
    [
      entry.instructions.trim(),
      skillsSection,
      subAgentSection,
      untrustedInputSection,
      untrustedAttachmentSection,
      outcomeSection,
    ]
      .filter((section): section is string => Boolean(section))
      .join('\n\n'),
    allowedTools,
  )
  return defineAiAgent({
    id: entry.id,
    moduleId,
    label: entry.label,
    description: entry.description,
    systemPrompt,
    allowedTools,
    executionMode: 'object',
    readOnly: true,
    mutationPolicy: 'read-only',
    defaultProvider: entry.defaultProvider,
    defaultModel: entry.defaultModel,
    ...(entry.modelSettings ? { modelSettings: entry.modelSettings } : {}),
    loop: entry.loop,
    output: { schemaName: entry.id.replace(/\W+/g, '_'), schema: entry.modelSchema ?? entry.schema },
    ...(entry.requiredFeatures ? { requiredFeatures: entry.requiredFeatures } : {}),
    ...(entry.acceptedMediaTypes?.length ? { acceptedMediaTypes: [...entry.acceptedMediaTypes] } : {}),
  })
}
