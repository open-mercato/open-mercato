import type { AgentRegistryEntry } from './defineAgent'

/**
 * Where an agent definition is authored:
 * - `'code'`: declared in TypeScript via `defineAgent`
 * - `'file'`: authored in an `agents/<id>/` repository directory
 * - `'ui'`: authored in the Agent Orchestrator cockpit (`custom.<slug>`)
 */
export type AgentDefinitionSource = 'code' | 'file' | 'ui'

/** Reserved canonical agent ID prefix for UI-defined agents (`custom.<slug>`). */
export const CUSTOM_AGENT_ID_PREFIX = 'custom.'

/**
 * Returns true when an agent ID uses the reserved `custom.` namespace prefix.
 * Static code (`defineAgent`) and file (`registerFileAgent` / `parseAgentMarkdown`)
 * definitions must never claim this prefix so static and UI namespaces cannot collide.
 */
export function isReservedCustomAgentId(id: string): boolean {
  return id.trim().startsWith(CUSTOM_AGENT_ID_PREFIX)
}

export function assertNotReservedCustomAgentId(id: string): void {
  if (isReservedCustomAgentId(id)) {
    throw new Error(
      `[internal] agent id "${id}" uses reserved "${CUSTOM_AGENT_ID_PREFIX}" prefix (reserved for UI-defined agents)`,
    )
  }
}

/**
 * Where an agent is authored. Entries registered before `definitionSource`
 * existed (tests, out-of-tree `registerFileAgent` callers) fall back to the old
 * signal: an OpenCode entry carrying baked source files is a file agent.
 */
export function resolveAgentDefinitionSource(
  entry: Pick<AgentRegistryEntry, 'definitionSource' | 'runtime' | 'sourceFiles'>,
): AgentDefinitionSource {
  if (entry.definitionSource) return entry.definitionSource
  return entry.runtime === 'opencode' && entry.sourceFiles ? 'file' : 'code'
}
