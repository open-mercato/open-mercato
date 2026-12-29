/// <reference path="./ai-agents-generated.d.ts" />
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportAiAssistantError } from './report-ai-assistant-error'
import { llmProviderRegistry } from './llm-registry'
import type { AiAgentDefinition, AiAgentExtension, AiAgentSuggestion } from './ai-agent-definition'
import {
  applyAgentOverrideMap,
  composeAgentExtensionEntries,
  composeAgentOverrideMap,
  type AiAgentExtensionConfigEntry,
  type AiAgentOverrideConfigEntry,
} from './ai-overrides'
import { TASK_PLAN_TOOL_NAME } from './task-plan-labels'
import { AI_RAW_TOOL_AGENT_ID } from './pending-action-types'
import { findGeneratedFile, compileAndImportGenerated } from './generated-registry-loader'
import { computeAgentDefinitionHash } from './agent-definition-hash'

const logger = createLogger('ai_assistant')

const agentsById = new Map<string, AiAgentDefinition>()
const definitionHashesById = new Map<string, string>()
const overrideDisabledAgentIds = new Set<string>()
let loaded = false
let agentRegistryLoad: Promise<void> | null = null

function setRegisteredAgent(agent: AiAgentDefinition): void {
  agentsById.set(agent.id, agent)
  definitionHashesById.set(agent.id, computeAgentDefinitionHash(agent))
}

function clearRegisteredAgents(): void {
  agentsById.clear()
  definitionHashesById.clear()
}

/**
 * Import the generated `ai-agents.generated.ts` registry.
 *
 * Dual-strategy, mirroring `tool-loader`'s `importGeneratedAiToolsModule`:
 *  1. Prefer the `@/` path-alias import — the Next.js bundler resolves it at
 *     build time, so the in-app agent runtime is unchanged.
 *  2. Fall back to locating + compiling the file from disk when the alias
 *     import throws. That only happens in a standalone Node process (the
 *     `mcp:dev` / `mcp:serve` MCP servers), where `@/` is not a real package
 *     specifier and Node throws `ERR_MODULE_NOT_FOUND`. Without this the
 *     `meta.list_agents` / `meta.describe_agent` tools return an empty agent
 *     registry over MCP.
 *
 * Returns `null` when no generated file exists (pre-generate builds, tests).
 */
async function importGeneratedAiAgentsModule(): Promise<Record<string, unknown> | null> {
  try {
    return (await import(
      '@/.mercato/generated/ai-agents.generated'
    )) as Record<string, unknown>
  } catch {
    const tsPath = findGeneratedFile('ai-agents.generated.ts')
    if (!tsPath) return null
    // App-source modules (apps/<app>/src/modules/*/ai-agents.ts) are .ts that
    // node cannot import directly — bundle their sources so one app-source agent
    // does not abort the whole registry.
    return compileAndImportGenerated(tsPath, { bundleLocalModules: true })
  }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isAiAgentSuggestion(value: unknown): value is AiAgentSuggestion {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.label === 'string' && typeof candidate.prompt === 'string'
}

function isAiAgentExtension(value: unknown): value is AiAgentExtension {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.targetAgentId === 'string' &&
    (!('replaceAllowedTools' in candidate) || isStringArray(candidate.replaceAllowedTools)) &&
    (!('deleteAllowedTools' in candidate) || isStringArray(candidate.deleteAllowedTools)) &&
    (!('appendAllowedTools' in candidate) || isStringArray(candidate.appendAllowedTools)) &&
    (!('taskPlan' in candidate) ||
      (candidate.taskPlan != null &&
        typeof candidate.taskPlan === 'object' &&
        (!('enabled' in candidate.taskPlan) ||
          typeof (candidate.taskPlan as { enabled?: unknown }).enabled === 'boolean'))) &&
    (!('replaceSystemPrompt' in candidate) || typeof candidate.replaceSystemPrompt === 'string') &&
    (!('appendSystemPrompt' in candidate) || typeof candidate.appendSystemPrompt === 'string') &&
    (!('replaceSuggestions' in candidate) ||
      (Array.isArray(candidate.replaceSuggestions) && candidate.replaceSuggestions.every(isAiAgentSuggestion))) &&
    (!('deleteSuggestions' in candidate) || isStringArray(candidate.deleteSuggestions)) &&
    (!('appendSuggestions' in candidate) ||
      (Array.isArray(candidate.appendSuggestions) && candidate.appendSuggestions.every(isAiAgentSuggestion))) &&
    (!('suggestions' in candidate) ||
      (Array.isArray(candidate.suggestions) && candidate.suggestions.every(isAiAgentSuggestion)))
  )
}

function isAiAgentDefinition(value: unknown): value is AiAgentDefinition {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.id === 'string' &&
    typeof candidate.moduleId === 'string' &&
    typeof candidate.label === 'string' &&
    typeof candidate.description === 'string' &&
    typeof candidate.systemPrompt === 'string' &&
    isStringArray(candidate.allowedTools)
  )
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.filter((value) => typeof value === 'string' && value.length > 0)))
}

export function isAgentTaskPlanEnabled(agent: Pick<AiAgentDefinition, 'taskPlan'>): boolean {
  return agent.taskPlan?.enabled === true
}

function normalizeTaskPlanTool(agent: AiAgentDefinition): AiAgentDefinition {
  const enabled = isAgentTaskPlanEnabled(agent)
  const withoutInternalTool = agent.allowedTools.filter((toolName) => toolName !== TASK_PLAN_TOOL_NAME)
  const allowedTools = enabled
    ? uniqueStrings([...withoutInternalTool, TASK_PLAN_TOOL_NAME])
    : uniqueStrings(withoutInternalTool)
  if (
    allowedTools.length === agent.allowedTools.length &&
    allowedTools.every((toolName, index) => toolName === agent.allowedTools[index])
  ) {
    return agent
  }
  return {
    ...agent,
    allowedTools,
  }
}

function applyStringListPatch(
  current: readonly string[],
  patch: {
    replace?: readonly string[]
    delete?: readonly string[]
    append?: readonly string[]
  },
): string[] {
  const deleted = new Set(patch.delete ?? [])
  return uniqueStrings([
    ...(patch.replace ?? current).filter((value) => !deleted.has(value)),
    ...(patch.append ?? []),
  ])
}

function suggestionDeleteKey(suggestion: AiAgentSuggestion): string[] {
  return [suggestion.label, suggestion.prompt].filter((value) => value.length > 0)
}

function applySuggestionPatch(
  current: readonly AiAgentSuggestion[],
  patch: {
    replace?: readonly AiAgentSuggestion[]
    delete?: readonly string[]
    append?: readonly AiAgentSuggestion[]
  },
): AiAgentSuggestion[] {
  const deleted = new Set(patch.delete ?? [])
  const base = patch.replace ?? current
  const out: AiAgentSuggestion[] = []
  const seen = new Set<string>()
  for (const suggestion of base) {
    if (suggestionDeleteKey(suggestion).some((key) => deleted.has(key))) continue
    const key = `${suggestion.label}\n${suggestion.prompt}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(suggestion)
  }
  for (const suggestion of patch.append ?? []) {
    const key = `${suggestion.label}\n${suggestion.prompt}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(suggestion)
  }
  return out
}

function validateAndNormalizeAgent(candidate: AiAgentDefinition): AiAgentDefinition {
  const taskPlanNormalized = normalizeTaskPlanTool(candidate)
  const rawProvider = candidate.defaultProvider
  if (typeof rawProvider !== 'string' || rawProvider.trim().length === 0) {
    return taskPlanNormalized
  }
  const providerHint = rawProvider.trim()
  const registered = llmProviderRegistry.get(providerHint)
  if (!registered) {
    logger.warn('Agent declares a defaultProvider not registered in llmProviderRegistry; registering with defaultProvider undefined', {
      agentId: candidate.id,
      defaultProvider: providerHint,
    })
    return { ...taskPlanNormalized, defaultProvider: undefined }
  }
  return taskPlanNormalized
}

function populateFromAgents(agents: unknown[]): void {
  for (const candidate of agents) {
    if (!isAiAgentDefinition(candidate)) {
      logger.warn('AI Agents — Skipping malformed agent entry in ai-agents.generated.ts')
      continue
    }
    if (candidate.id === AI_RAW_TOOL_AGENT_ID) {
      logger.error('AI Agents — Skipping agent using the reserved raw-tool agent id', {
        agentId: candidate.id,
        moduleId: candidate.moduleId,
      })
      continue
    }
    const existing = agentsById.get(candidate.id)
    if (existing) {
      throw new Error(
        `[AI Agents] Duplicate agent id "${candidate.id}" — already registered by module "${existing.moduleId}", conflicts with module "${candidate.moduleId}". Export \`aiAgentOverrides\` from your module's \`ai-agents.ts\` (or set it on the modules.ts entry) to replace an agent across modules.`
      )
    }
    setRegisteredAgent(validateAndNormalizeAgent(candidate))
  }
}

function loadOverrideEntries(mod: Record<string, unknown> | null): AiAgentOverrideConfigEntry[] {
  return mod && Array.isArray(mod.aiAgentOverrideEntries)
    ? (mod.aiAgentOverrideEntries as AiAgentOverrideConfigEntry[])
    : []
}

function applyOverridesToRegistry(entries: readonly AiAgentOverrideConfigEntry[]): void {
  const overrideMap = composeAgentOverrideMap(entries)
  overrideDisabledAgentIds.clear()
  for (const [id, value] of Object.entries(overrideMap)) {
    if (value === null) overrideDisabledAgentIds.add(id)
  }
  if (Object.keys(overrideMap).length === 0) return
  const overridden = applyAgentOverrideMap(Array.from(agentsById.values()), overrideMap)
  clearRegisteredAgents()
  for (const agent of overridden) {
    if (agent.id === AI_RAW_TOOL_AGENT_ID) {
      logger.error('AI Agents — Skipping overridden agent using the reserved raw-tool agent id', {
        agentId: agent.id,
        moduleId: agent.moduleId,
      })
      continue
    }
    setRegisteredAgent(validateAndNormalizeAgent(agent))
  }
  for (const [id, value] of Object.entries(overrideMap)) {
    const verb = value === null ? 'disabled' : 'replaced'
    logger.info('Agent changed by override', { agentId: id, change: verb })
  }
}

function loadExtensionEntries(mod: Record<string, unknown> | null): AiAgentExtension[] {
  const entries =
    mod && Array.isArray(mod.aiAgentExtensionEntries)
      ? (mod.aiAgentExtensionEntries as AiAgentExtensionConfigEntry[])
      : []
  return composeAgentExtensionEntries(entries).filter(isAiAgentExtension)
}

function applyExtensionsToRegistry(extensions: readonly AiAgentExtension[]): void {
  if (extensions.length === 0) return
  for (const extension of extensions) {
    const agent = agentsById.get(extension.targetAgentId)
    if (!agent) {
      logger.warn('Skipping extension for unknown agent', { agentId: extension.targetAgentId })
      continue
    }

    const replacementSystemPrompt = extension.replaceSystemPrompt?.trim()
    const appendSystemPrompt = extension.appendSystemPrompt?.trim()
    const systemPrompt = replacementSystemPrompt ?? agent.systemPrompt.trim()
    const patchedAgent: AiAgentDefinition = {
      ...agent,
      allowedTools: applyStringListPatch(agent.allowedTools, {
        replace: extension.replaceAllowedTools,
        delete: extension.deleteAllowedTools,
        append: extension.appendAllowedTools,
      }),
      taskPlan: extension.taskPlan !== undefined ? extension.taskPlan : agent.taskPlan,
      systemPrompt: appendSystemPrompt
        ? `${systemPrompt}\n\n${appendSystemPrompt}`
        : systemPrompt,
      suggestions: applySuggestionPatch(agent.suggestions ?? [], {
        replace: extension.replaceSuggestions,
        delete: extension.deleteSuggestions,
        append: [
          ...(extension.appendSuggestions ?? []),
          ...(extension.suggestions ?? []),
        ],
      }),
    }
    setRegisteredAgent(validateAndNormalizeAgent(patchedAgent))
  }
}

export async function loadAgentRegistry(): Promise<void> {
  if (loaded) return
  if (!agentRegistryLoad) agentRegistryLoad = initializeAgentRegistry()
  await agentRegistryLoad
}

async function initializeAgentRegistry(): Promise<void> {
  let mod: Record<string, unknown> | null = null
  try {
    mod = await importGeneratedAiAgentsModule()
    const agents = mod && Array.isArray(mod.allAiAgents) ? mod.allAiAgents : []
    populateFromAgents(agents)
  } catch (error) {
    logger.error('AI Agents — Could not load ai-agents.generated.ts (agent registry empty)', { err: error })
    reportAiAssistantError(error, 'ai_assistant.agent_registry_load_failed')
  } finally {
    try {
      const overrideEntries = loadOverrideEntries(mod)
      applyOverridesToRegistry(overrideEntries)
      const extensionEntries = loadExtensionEntries(mod)
      applyExtensionsToRegistry(extensionEntries)
    } catch (error) {
      logger.error('AI Agents — Failed to apply agent overrides/extensions', { err: error })
      reportAiAssistantError(error, 'ai_assistant.agent_registry_overrides_failed')
    }
    loaded = true
  }
}

/**
 * Register agent definitions that only become known at runtime — for example
 * agent_orchestrator's file-defined agents, whose manifest is loaded
 * asynchronously and so cannot appear in `ai-agents.generated.ts`.
 *
 * Additive and non-destructive: the generated registry (with its overrides and
 * extensions) is loaded first, every candidate goes through the same shape check
 * and normalization as a generated agent, and an id that is already registered is
 * skipped rather than replaced, so a runtime agent can never shadow or alter a
 * code-defined one. An id disabled through an override (`null` value) is refused
 * as well, so a runtime agent cannot silently undo the disable. Returns the ids
 * that were registered.
 */
export async function registerRuntimeAiAgents(agents: readonly unknown[]): Promise<string[]> {
  await loadAgentRegistry()
  const registered: string[] = []
  for (const candidate of agents) {
    if (!isAiAgentDefinition(candidate)) {
      logger.warn('AI Agents — Skipping malformed runtime agent definition')
      continue
    }
    if (candidate.id === AI_RAW_TOOL_AGENT_ID) {
      logger.error('AI Agents — Skipping runtime agent using the reserved raw-tool agent id', {
        agentId: candidate.id,
        moduleId: candidate.moduleId,
      })
      continue
    }
    if (overrideDisabledAgentIds.has(candidate.id)) {
      logger.warn('AI Agents — Skipping runtime agent whose id is disabled by an override', {
        agentId: candidate.id,
        moduleId: candidate.moduleId,
      })
      continue
    }
    if (agentsById.has(candidate.id)) {
      logger.warn('AI Agents — Skipping runtime agent whose id is already registered', {
        agentId: candidate.id,
        moduleId: candidate.moduleId,
      })
      continue
    }
    setRegisteredAgent(validateAndNormalizeAgent(candidate))
    registered.push(candidate.id)
  }
  return registered
}

export function getAgent(id: string): AiAgentDefinition | undefined {
  return agentsById.get(id)
}

export function getAgentDefinitionHash(id: string): string | undefined {
  return definitionHashesById.get(id)
}

export function listAgents(): AiAgentDefinition[] {
  return Array.from(agentsById.values()).sort((a, b) => a.id.localeCompare(b.id))
}

export function listAgentsByModule(moduleId: string): AiAgentDefinition[] {
  return listAgents().filter((agent) => agent.moduleId === moduleId)
}

/**
 * @__internal
 * Test-only hook — clears the cached registry so `loadAgentRegistry` re-evaluates its source.
 */
export function resetAgentRegistryForTests(): void {
  clearRegisteredAgents()
  overrideDisabledAgentIds.clear()
  loaded = false
  agentRegistryLoad = null
}

/**
 * @__internal
 * Test-only hook — seeds the registry directly from a fixture array without going through
 * the dynamic generated-file import. Used by the registry's own unit tests.
 */
export function seedAgentRegistryForTests(agents: unknown[]): void {
  clearRegisteredAgents()
  overrideDisabledAgentIds.clear()
  populateFromAgents(agents)
  loaded = true
}

/**
 * @__internal
 * Test-only hook — apply override entries against the seeded registry to
 * exercise the override pipeline without round-tripping through the
 * generated file.
 */
export function applyAgentOverrideEntriesForTests(
  entries: readonly AiAgentOverrideConfigEntry[],
): void {
  applyOverridesToRegistry(entries)
}

/**
 * @__internal Test-only hook — apply additive extension entries against the
 * seeded registry without round-tripping through the generated file.
 */
export function applyAgentExtensionEntriesForTests(
  entries: readonly AiAgentExtension[],
): void {
  applyExtensionsToRegistry(entries)
}
