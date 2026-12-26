import { parseBooleanFromUnknown, parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { parseCommaSeparatedList } from '@open-mercato/shared/lib/string'
import { hasRequiredFeatures } from './auth'
import type { AiToolAgentRef, AiToolMcpOptions } from './types'

import type { McpMutationMode } from '@open-mercato/shared/lib/ai/tool-types'

export type { McpMutationMode } from '@open-mercato/shared/lib/ai/tool-types'

export type McpMutationModeSource = 'cli' | 'env' | 'default'
export type McpMaxMutationModeSource = 'cli' | 'env' | 'env_deny_implicit' | null
export type McpToolMutationModeSource = 'tool_override' | 'tenant_override' | 'cli' | 'env' | 'default'

export type McpExposureConfig = {
  allow: string[] | null
  deny: string[]
  mutationMode: McpMutationMode
  includeAgentTools: boolean
  explicitDirectMode?: boolean
  maxMutationMode?: McpMutationMode | null
  mutationModeSource?: McpMutationModeSource
  maxMutationModeSource?: McpMaxMutationModeSource
  maxMutationModeInvalid?: boolean
}

export type McpToolPolicyOverridesMap = Record<string, McpMutationMode>

export type McpEffectivePolicyContext = {
  envConfig: McpExposureConfig
  orgOverrides?: McpToolPolicyOverridesMap
  tenantOverrides?: McpToolPolicyOverridesMap
}

export type ResolvedToolMutationMode = {
  effective: McpMutationMode
  candidate: McpMutationMode
  storedOverride: McpMutationMode | null
  source: McpToolMutationModeSource
  cappedByCeiling: boolean
  explicitDirect: boolean
}

export type McpExposableTool = {
  name: string
  requiredFeatures?: string[]
  isMutation?: boolean
  mcp?: AiToolMcpOptions
  agentRef?: AiToolAgentRef
}

export type McpExposureCaller = {
  features: string[]
  isSuperAdmin: boolean
}

type McpExposureEnv = Record<string, string | undefined>

export const MCP_MUTATION_MODES: readonly McpMutationMode[] = ['direct', 'deny', 'approval']

const MCP_MUTATION_MODE_RANK: Record<McpMutationMode, number> = {
  deny: 0,
  approval: 1,
  direct: 2,
}

export function mutationModeRank(mode: McpMutationMode): number {
  return MCP_MUTATION_MODE_RANK[mode]
}

export function isMutationModeWithinCeiling(
  mode: McpMutationMode,
  ceiling: McpMutationMode | null | undefined,
): boolean {
  if (ceiling == null) return true
  return mutationModeRank(mode) <= mutationModeRank(ceiling)
}

export function isMcpMutationMode(value: unknown): value is McpMutationMode {
  return typeof value === 'string' && MCP_MUTATION_MODES.some((mode) => mode === value)
}

export const DEFAULT_MCP_EXPOSURE_CONFIG: Readonly<McpExposureConfig> = Object.freeze({
  allow: null,
  deny: [],
  mutationMode: 'approval',
  includeAgentTools: true,
})

function readCliValue(cliArgs: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (cliArgs[key] !== undefined) return cliArgs[key]
  }
  return undefined
}

function readCliList(cliArgs: Record<string, unknown>, keys: string[]): string[] | undefined {
  const raw = readCliValue(cliArgs, keys)
  if (typeof raw !== 'string') return undefined
  return parseCommaSeparatedList(raw)
}

function readEnvList(env: McpExposureEnv, key: string): string[] | undefined {
  const raw = env[key]
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  return parseCommaSeparatedList(raw)
}

type ParsedModeValue =
  | { status: 'unset' }
  | { status: 'valid'; mode: McpMutationMode }
  | { status: 'invalid'; raw: unknown }

function parseCliModeStrict(raw: unknown): ParsedModeValue {
  if (raw === undefined) return { status: 'unset' }
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (isMcpMutationMode(normalized)) return { status: 'valid', mode: normalized }
  return { status: 'invalid', raw }
}

function parseEnvModeStrict(raw: string | undefined): ParsedModeValue {
  if (typeof raw !== 'string') return { status: 'unset' }
  const normalized = raw.trim().toLowerCase()
  if (!normalized) return { status: 'unset' }
  if (isMcpMutationMode(normalized)) return { status: 'valid', mode: normalized }
  return { status: 'invalid', raw }
}

export type BroadMcpListCallerCheck = {
  isBroad: boolean
  isSuperAdmin: boolean
  hasWildcard: boolean
}

export function inspectMcpListCallerBreadth(caller: McpExposureCaller): BroadMcpListCallerCheck {
  const isSuperAdmin = caller.isSuperAdmin === true
  const hasWildcard = caller.features.some((feature) => feature.trim() === '*')
  return { isBroad: isSuperAdmin || hasWildcard, isSuperAdmin, hasWildcard }
}

export function findMcpExposureConfigError(
  env: McpExposureEnv,
  cliArgs: Record<string, unknown> = {},
): string | null {
  // 1. Mode pair: valid CLI --mutation-mode overrides an invalid OM_MCP_MUTATION_MODE.
  const cliMode = parseCliModeStrict(readCliValue(cliArgs, ['mutation-mode', 'mutationMode']))
  if (cliMode.status === 'invalid') {
    const shown = typeof cliMode.raw === 'string' ? `"${cliMode.raw}"` : '(missing value)'
    return `Invalid --mutation-mode ${shown}. Allowed values: ${MCP_MUTATION_MODES.join(', ')}.`
  }
  if (cliMode.status === 'unset') {
    const envMode = parseEnvModeStrict(env.OM_MCP_MUTATION_MODE)
    if (envMode.status === 'invalid') {
      return `Invalid OM_MCP_MUTATION_MODE "${String(envMode.raw)}"; refusing to start. Allowed values: ${MCP_MUTATION_MODES.join(', ')}.`
    }
  }

  // 2. Ceiling pair: either unrecognized non-blank value is an error (fail-closed regardless of the other).
  const cliCeiling = parseCliModeStrict(readCliValue(cliArgs, ['max-mutation-mode', 'maxMutationMode']))
  if (cliCeiling.status === 'invalid') {
    const shown = typeof cliCeiling.raw === 'string' ? `"${cliCeiling.raw}"` : '(missing value)'
    return `Invalid --max-mutation-mode ${shown}. Allowed values: ${MCP_MUTATION_MODES.join(', ')}.`
  }
  const envCeiling = parseEnvModeStrict(env.OM_MCP_MAX_MUTATION_MODE)
  if (envCeiling.status === 'invalid') {
    return `Invalid OM_MCP_MAX_MUTATION_MODE "${String(envCeiling.raw)}"; refusing to start. Allowed values: ${MCP_MUTATION_MODES.join(', ')}.`
  }

  return null
}

export function assertValidMcpExposureConfig(
  env: McpExposureEnv,
  cliArgs: Record<string, unknown> = {},
): void {
  const error = findMcpExposureConfigError(env, cliArgs)
  if (error) throw new Error(`[internal] ${error}`)
}

/**
 * @deprecated An invalid `OM_MCP_MUTATION_MODE` is now a startup error; use
 * `findMcpExposureConfigError` / `assertValidMcpExposureConfig` (earliest-removal=0.14.0).
 */
export function collectMcpExposureWarnings(env: McpExposureEnv): string[] {
  const raw = env.OM_MCP_MUTATION_MODE
  if (typeof raw !== 'string') return []
  const normalized = raw.trim().toLowerCase()
  if (!normalized || isMcpMutationMode(normalized)) return []
  return [
    `Invalid OM_MCP_MUTATION_MODE "${raw}"; treated as "deny". Allowed values: ${MCP_MUTATION_MODES.join(', ')}.`,
  ]
}

function resolveIncludeAgentTools(env: McpExposureEnv, cliArgs: Record<string, unknown>): boolean {
  const noAgentTools = parseBooleanFromUnknown(readCliValue(cliArgs, ['no-agent-tools', 'noAgentTools']))
  if (noAgentTools !== null) return !noAgentTools
  return parseBooleanWithDefault(env.OM_MCP_AGENT_TOOLS, DEFAULT_MCP_EXPOSURE_CONFIG.includeAgentTools)
}

export function resolveMcpExposureConfig(
  env: McpExposureEnv,
  cliArgs: Record<string, unknown> = {},
): McpExposureConfig {
  const allow =
    readCliList(cliArgs, ['tools']) ??
    readEnvList(env, 'OM_MCP_TOOL_ALLOWLIST') ??
    DEFAULT_MCP_EXPOSURE_CONFIG.allow
  const deny =
    readCliList(cliArgs, ['exclude-tools', 'excludeTools']) ??
    readEnvList(env, 'OM_MCP_TOOL_DENYLIST') ??
    [...DEFAULT_MCP_EXPOSURE_CONFIG.deny]

  const cliMode = parseCliModeStrict(readCliValue(cliArgs, ['mutation-mode', 'mutationMode']))
  const envMode = parseEnvModeStrict(env.OM_MCP_MUTATION_MODE)
  const cliCeiling = parseCliModeStrict(readCliValue(cliArgs, ['max-mutation-mode', 'maxMutationMode']))
  const envCeiling = parseEnvModeStrict(env.OM_MCP_MAX_MUTATION_MODE)

  let mutationMode: McpMutationMode
  let mutationModeSource: McpMutationModeSource
  let modeInvalid = false

  if (cliMode.status === 'valid') {
    mutationMode = cliMode.mode
    mutationModeSource = 'cli'
  } else if (cliMode.status === 'invalid') {
    mutationMode = 'deny'
    mutationModeSource = 'cli'
    modeInvalid = true
  } else if (envMode.status === 'valid') {
    mutationMode = envMode.mode
    mutationModeSource = 'env'
  } else if (envMode.status === 'invalid') {
    mutationMode = 'deny'
    mutationModeSource = 'env'
    modeInvalid = true
  } else {
    mutationMode = DEFAULT_MCP_EXPOSURE_CONFIG.mutationMode
    mutationModeSource = 'default'
  }

  const ceilingInvalid = cliCeiling.status === 'invalid' || envCeiling.status === 'invalid'
  const anyInvalid = modeInvalid || ceilingInvalid

  let maxMutationMode: McpMutationMode | null = null
  let maxMutationModeSource: McpMaxMutationModeSource = null

  if (anyInvalid) {
    // Rule 1: Any invalid mode or ceiling value fails closed to ceiling 'deny' with invalid flag.
    maxMutationMode = 'deny'
    maxMutationModeSource = null
  } else if (cliMode.status === 'valid' && cliMode.mode === 'deny') {
    // Rule 2: Unconditional CLI --mutation-mode deny lock on dedicated read-only sidecars.
    maxMutationMode = 'deny'
    maxMutationModeSource = 'cli'
  } else if (cliCeiling.status === 'valid' || envCeiling.status === 'valid') {
    // Rule 3: Explicit server ceiling — strictest (min rank) of configured explicit ceilings.
    if (cliCeiling.status === 'valid' && envCeiling.status === 'valid') {
      if (mutationModeRank(cliCeiling.mode) <= mutationModeRank(envCeiling.mode)) {
        maxMutationMode = cliCeiling.mode
        maxMutationModeSource = 'cli'
      } else {
        maxMutationMode = envCeiling.mode
        maxMutationModeSource = 'env'
      }
    } else if (cliCeiling.status === 'valid') {
      maxMutationMode = cliCeiling.mode
      maxMutationModeSource = 'cli'
    } else if (envCeiling.status === 'valid') {
      maxMutationMode = envCeiling.mode
      maxMutationModeSource = 'env'
    }
  } else if (mutationModeSource === 'env' && mutationMode === 'deny') {
    // Rule 4: Backward-compatible implicit env deny ceiling when no explicit ceiling is configured.
    maxMutationMode = 'deny'
    maxMutationModeSource = 'env_deny_implicit'
  }

  const configuredDirect =
    !anyInvalid &&
    mutationMode === 'direct' &&
    (mutationModeSource === 'cli' || mutationModeSource === 'env') &&
    isMutationModeWithinCeiling('direct', maxMutationMode)

  return {
    allow,
    deny,
    mutationMode,
    includeAgentTools: resolveIncludeAgentTools(env, cliArgs),
    ...(configuredDirect ? { explicitDirectMode: true } : {}),
    maxMutationMode,
    mutationModeSource,
    maxMutationModeSource,
    ...(anyInvalid ? { maxMutationModeInvalid: true } : {}),
  }
}

export function resolveClampedDeploymentMutationMode(config: McpExposureConfig): {
  mode: McpMutationMode
  explicitDirect: boolean
  cappedByCeiling: boolean
} {
  const ceiling = config.maxMutationModeInvalid ? 'deny' : (config.maxMutationMode ?? null)
  if (ceiling !== null && mutationModeRank(config.mutationMode) > mutationModeRank(ceiling)) {
    return {
      mode: ceiling,
      explicitDirect: false,
      cappedByCeiling: true,
    }
  }
  return {
    mode: config.mutationMode,
    explicitDirect: config.explicitDirectMode === true && config.mutationMode === 'direct',
    cappedByCeiling: false,
  }
}

export function resolveToolMutationMode(
  tool: McpExposableTool,
  policy: McpEffectivePolicyContext,
): ResolvedToolMutationMode | null {
  if (tool.isMutation !== true) return null

  const { envConfig, orgOverrides, tenantOverrides } = policy
  const orgCandidate = orgOverrides && Object.prototype.hasOwnProperty.call(orgOverrides, tool.name)
    ? orgOverrides[tool.name]
    : undefined
  const tenantCandidate = tenantOverrides && Object.prototype.hasOwnProperty.call(tenantOverrides, tool.name)
    ? tenantOverrides[tool.name]
    : undefined

  let candidate: McpMutationMode
  let storedOverride: McpMutationMode | null
  let source: McpToolMutationModeSource
  let explicitDirect: boolean

  if (isMcpMutationMode(orgCandidate)) {
    candidate = orgCandidate
    storedOverride = orgCandidate
    source = 'tool_override'
    explicitDirect = orgCandidate === 'direct'
  } else if (isMcpMutationMode(tenantCandidate)) {
    candidate = tenantCandidate
    storedOverride = tenantCandidate
    source = 'tenant_override'
    explicitDirect = tenantCandidate === 'direct'
  } else {
    candidate = envConfig.mutationMode
    storedOverride = null
    source = envConfig.mutationModeSource ?? 'default'
    explicitDirect = envConfig.explicitDirectMode === true
  }

  const ceiling = envConfig.maxMutationModeInvalid ? 'deny' : (envConfig.maxMutationMode ?? null)
  let effective = candidate
  let cappedByCeiling = false
  if (ceiling !== null && mutationModeRank(candidate) > mutationModeRank(ceiling)) {
    effective = ceiling
    cappedByCeiling = true
    explicitDirect = false
  }

  if (effective === 'approval' && tool.mcp?.approvalMode === 'refuse') {
    effective = 'deny'
    explicitDirect = false
  }

  if (tool.mcp?.explicitDirectOnly === true && (effective !== 'direct' || !explicitDirect)) {
    explicitDirect = false
  }

  return {
    effective,
    candidate,
    storedOverride,
    source,
    cappedByCeiling,
    explicitDirect,
  }
}

export function matchesToolPattern(toolName: string, pattern: string): boolean {
  if (pattern.endsWith('*')) return toolName.startsWith(pattern.slice(0, -1))
  return toolName === pattern
}

function matchesAnyPattern(toolName: string, patterns: string[]): boolean {
  return patterns.some((pattern) => matchesToolPattern(toolName, pattern))
}

export function isRefusedInApprovalMode(tool: McpExposableTool, mutationMode: McpMutationMode): boolean {
  return mutationMode === 'approval' && tool.isMutation === true && tool.mcp?.approvalMode === 'refuse'
}

export type McpToolHiddenReason =
  | 'expose_false'
  | 'not_allowlisted'
  | 'denylist'
  | 'mutation_mode'
  | 'agent_tools_off'

export function resolveToolHiddenReason(
  tool: McpExposableTool,
  config: McpExposureConfig,
  policy?: McpEffectivePolicyContext,
): McpToolHiddenReason | null {
  if (tool.mcp?.expose === false) return 'expose_false'
  if (config.allow !== null && !matchesAnyPattern(tool.name, config.allow)) return 'not_allowlisted'
  if (matchesAnyPattern(tool.name, config.deny)) return 'denylist'

  if (tool.isMutation === true) {
    const resolved = resolveToolMutationMode(tool, policy ?? { envConfig: config })!
    if (resolved.effective === 'deny') return 'mutation_mode'
    if (isRefusedInApprovalMode(tool, resolved.effective)) return 'mutation_mode'
    if (tool.mcp?.explicitDirectOnly && (resolved.effective !== 'direct' || !resolved.explicitDirect)) {
      return 'mutation_mode'
    }
  } else if (tool.mcp?.explicitDirectOnly) {
    const clamped = resolveClampedDeploymentMutationMode(config)
    if (clamped.mode !== 'direct' || !clamped.explicitDirect) {
      return 'mutation_mode'
    }
  }

  if (!config.includeAgentTools && tool.agentRef) return 'agent_tools_off'
  return null
}

export function isToolExposed(
  tool: McpExposableTool,
  config: McpExposureConfig,
  policy?: McpEffectivePolicyContext,
): boolean {
  return resolveToolHiddenReason(tool, config, policy) === null
}

export function filterToolsForCaller<TTool extends McpExposableTool>(
  tools: TTool[],
  config: McpExposureConfig,
  caller: McpExposureCaller,
  policy?: McpEffectivePolicyContext,
): TTool[] {
  return tools.filter(
    (tool) =>
      isToolExposed(tool, config, policy) &&
      hasRequiredFeatures(tool.requiredFeatures, caller.features, caller.isSuperAdmin),
  )
}

export type McpExposureDescription = {
  allowlist: string | null
  denylist: string
  mutationMode: McpMutationMode
  includeAgentTools: boolean
  exposedToolCount: number
  maxMutationMode: McpMutationMode | null
  maxMutationModeSource: McpMaxMutationModeSource
}

export function describeMcpExposureConfig(
  config: McpExposureConfig,
  tools: McpExposableTool[],
): McpExposureDescription {
  return {
    allowlist: config.allow ? config.allow.join(',') : null,
    denylist: config.deny.join(','),
    mutationMode: config.mutationMode,
    includeAgentTools: config.includeAgentTools,
    exposedToolCount: tools.filter((tool) => isToolExposed(tool, config)).length,
    maxMutationMode: config.maxMutationModeInvalid ? 'deny' : (config.maxMutationMode ?? null),
    maxMutationModeSource: config.maxMutationModeSource ?? null,
  }
}

export function listExposedMutationToolNames(
  config: McpExposureConfig,
  tools: McpExposableTool[],
): string[] {
  return tools
    .filter((tool) => tool.isMutation === true && isToolExposed(tool, config))
    .map((tool) => tool.name)
    .sort((left, right) => left.localeCompare(right))
}

export function buildDirectMutationModeWarning(
  config: McpExposureConfig,
  tools: McpExposableTool[],
): string | null {
  const clamped = resolveClampedDeploymentMutationMode(config)
  if (clamped.mode !== 'direct') return null
  const mutationToolNames = listExposedMutationToolNames(config, tools)
  if (mutationToolNames.length === 0) return null
  const ceilingNote = config.maxMutationMode
    ? ` Active server ceiling: "${config.maxMutationMode}" (source: ${config.maxMutationModeSource ?? 'env'}).`
    : ' No server ceiling is set, so per-tenant DB overrides may also enable direct execution.'
  return `OM_MCP_MUTATION_MODE is "direct": ${mutationToolNames.length} mutation tool(s) run without approval over MCP: ${mutationToolNames.join(', ')}. POST /api/ai_assistant/tools/execute refuses mutation tools in every mode.${ceilingNote} Set OM_MCP_MUTATION_MODE=approval or OM_MCP_MAX_MUTATION_MODE=approval to require human approval.`
}

export function buildMcpPerToolOverrideStartupNotice(config: McpExposureConfig): string | null {
  const ceiling = config.maxMutationModeInvalid ? 'deny' : (config.maxMutationMode ?? null)
  if (ceiling !== null && ceiling !== 'direct') return null
  const clamped = resolveClampedDeploymentMutationMode(config)
  if (clamped.mode === 'direct') return null
  const ceilingLabel = ceiling ?? 'none'
  return `MCP deployment default is "${config.mutationMode}" (ceiling: ${ceilingLabel}): per-tenant/org DB policies in ai_mcp_tool_policies may permit specific mutation tools to run directly up to the ceiling.`
}
