/**
 * What a tool does with data, as far as web access is concerned. Free of server
 * imports, so the runtime and the agent editor share one classification.
 */
export type ToolDataFlow = 'private_read' | 'web_egress' | 'neutral'

export const WEB_SEARCH_TOOL_ID = 'agent_orchestrator.web_search'
export const WEB_FETCH_TOOL_ID = 'agent_orchestrator.web_fetch'

const WEB_EGRESS_TOOL_IDS: ReadonlySet<string> = new Set([WEB_SEARCH_TOOL_ID, WEB_FETCH_TOOL_ID])

/**
 * Tools known to return no workspace records: they answer from the agent's own
 * definition or from their arguments. Delegation is neutral because a sub-agent
 * run shares its parent's web access state.
 */
const NEUTRAL_TOOL_IDS: ReadonlySet<string> = new Set([
  'agent_orchestrator.delegate_agent',
  'agent_orchestrator.load_skill',
  'agent_orchestrator.run_skill_script',
  'meta.cite_sources',
  'meta.update_task_plan',
])

/** Model providers reject dots in tool names, so the runtime reports `module__tool`. */
function toToolId(toolName: string): string {
  return toolName.replace(/__/g, '.')
}

/** Every tool that is not explicitly listed counts as reading private data. */
export function classifyToolDataFlow(toolName: string): ToolDataFlow {
  const toolId = toToolId(toolName)
  if (WEB_EGRESS_TOOL_IDS.has(toolId)) return 'web_egress'
  if (NEUTRAL_TOOL_IDS.has(toolId)) return 'neutral'
  return 'private_read'
}

/** True when one agent can both read private data and reach the web. */
export function combinesPrivateDataWithWeb(toolNames: Iterable<string>): boolean {
  const flows = new Set(Array.from(toolNames, classifyToolDataFlow))
  return flows.has('private_read') && flows.has('web_egress')
}
