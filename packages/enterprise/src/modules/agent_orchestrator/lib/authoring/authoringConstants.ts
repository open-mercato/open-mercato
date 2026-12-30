/**
 * Zero-dependency leaf constants for the AI-assisted UI-defined agent authoring
 * assistant. Kept in a standalone leaf file so `compileAgentDefinition.ts` can
 * include the internal authoring meta-tool IDs in `INTERNAL_AO_TOOL_IDS`
 * without introducing a circular module-load dependency with `authoringTools.ts`.
 */
export const AGENT_AUTHOR_ID = 'agent_orchestrator.author' as const
export const AUTHOR_INSPECT_CATALOG_TOOL_ID = 'agent_orchestrator.author_inspect_catalog' as const
export const AUTHOR_PROPOSE_DRAFT_TOOL_ID = 'agent_orchestrator.author_propose_draft' as const
export const AGENT_DRAFT_CARD_COMPONENT_ID = 'agent_orchestrator:draft-card' as const
export const AGENT_AUTHOR_PAGE_ENTITY_TYPE = 'agent_orchestrator:agent_definition' as const
export const AGENT_AUTHOR_NEW_RECORD_ID = '__new__' as const

export const AGENTS_AUTHOR_FEATURE = 'agent_orchestrator.agents.author' as const
