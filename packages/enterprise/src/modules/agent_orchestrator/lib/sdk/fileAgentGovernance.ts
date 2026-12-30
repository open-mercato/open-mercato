import { mergeCallSettings } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-call-contract'
import { normalizeAgentPrincipalDeclaration } from '../../data/validators'
import { parseAgentIntegrityRules, parseAgentUntrustedInputs } from '../guardrails/integrity/declaration'
import {
  DELEGATE_TOOL_ID,
  FILE_AGENT_LOAD_SKILL_TOOL_ID,
  FILE_AGENT_RUN_SKILL_SCRIPT_TOOL_ID,
  parseAgentModelSettings,
  type AgentRegistryEntry,
} from './defineAgent'

/**
 * Governance declarations of a file-defined agent, read by the generator from
 * `agents/<id>/GOVERNANCE.json` as plain JSON. The keys are the ones
 * `defineAgent` accepts and are validated with the same parsers.
 */
export type FileAgentGovernanceInput = {
  principal?: unknown
  integrity?: unknown
  untrustedInputs?: unknown
  modelSettings?: unknown
  outputRepair?: unknown
}

type GovernedEntry = Pick<
  AgentRegistryEntry,
  'id' | 'schema' | 'tools' | 'subAgents' | 'principal' | 'integrity' | 'untrustedInputs' | 'modelSettings' | 'outputRepair'
>

/**
 * Parse a file agent's governance declarations onto its registry entry, exactly
 * as `defineAgent` does for a code agent. Integrity paths are checked against the
 * authored result schema and `prepare_step` rules against the tools the agent can
 * reach. Throws an `[internal]` error naming the agent when any declaration is
 * invalid; the loader then refuses to register the agent.
 */
export function applyFileAgentGovernance(
  entry: GovernedEntry,
  governance: FileAgentGovernanceInput | undefined,
  options: { hasSkills: boolean },
): void {
  if (!governance) return
  const effectiveTools = Array.from(
    new Set([
      ...entry.tools,
      ...(options.hasSkills ? [FILE_AGENT_LOAD_SKILL_TOOL_ID, FILE_AGENT_RUN_SKILL_SCRIPT_TOOL_ID] : []),
      ...(entry.subAgents.length > 0 ? [DELEGATE_TOOL_ID] : []),
    ]),
  )
  const principal = normalizeAgentPrincipalDeclaration(entry.id, governance.principal)
  const integrity = parseAgentIntegrityRules(entry.id, entry.schema, governance.integrity, { effectiveTools })
  const untrustedInputs = parseAgentUntrustedInputs(entry.id, governance.untrustedInputs)
  const modelSettings = parseAgentModelSettings(entry.id, governance.modelSettings)
  if (governance.outputRepair !== undefined && typeof governance.outputRepair !== 'boolean') {
    throw new Error(`[internal] agent "${entry.id}" declares invalid outputRepair: expected a boolean`)
  }
  if (principal) entry.principal = principal
  if (integrity) entry.integrity = integrity
  if (untrustedInputs) entry.untrustedInputs = untrustedInputs
  if (modelSettings) {
    entry.modelSettings = entry.modelSettings
      ? mergeCallSettings(entry.modelSettings, modelSettings)
      : modelSettings
  }
  if (typeof governance.outputRepair === 'boolean') entry.outputRepair = governance.outputRepair
}
