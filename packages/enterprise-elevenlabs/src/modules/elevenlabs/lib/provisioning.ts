import type { ElevenLabsClient, RemoteAgent, RemoteWebhookToolConfig } from './client'
import {
  ELEVENLABS_CONVERSATION_ID_DYNAMIC_VARIABLE,
  ELEVENLABS_CONVERSATION_ID_PARAM,
  ELEVENLABS_MAX_TOOL_TIMEOUT_SECS,
  ELEVENLABS_MIN_TOOL_TIMEOUT_SECS,
  ELEVENLABS_POST_CALL_WEBHOOK_EVENTS,
  ELEVENLABS_TOOL_SECRET_HEADER,
  buildBindingToolUrl,
} from './constants'

/** Subset of `ExternalRuntimeToolDescriptor` (ai-assistant) the planner needs. */
export type ProvisioningToolCandidate = {
  name: string
  description: string
  isMutation: boolean
  mutationAllowed: boolean
  writeActive?: boolean
  timeoutMs: number
  inputJsonSchema: Record<string, unknown>
}

export type ProvisioningWarning =
  | 'write_tools_inactive'
  | 'public_url_not_https'
  | 'post_call_webhook_manual'
  | 'conversation_id_param_shadowed'

export type ProvisioningError = 'tool_secret_missing' | 'public_url_missing' | 'tool_not_available'

export type WebhookPlan = 'reuse' | 'create' | 'manual'

export type ToolPlanEntry = {
  toolName: string
  remoteName: string
  action: 'create' | 'update'
  remoteToolId: string | null
  config: RemoteWebhookToolConfig
}

export type ProvisioningPlan = {
  tools: ToolPlanEntry[]
  removals: Array<{ toolName: string; remoteToolId: string }>
  /** Remote tool ids whose deletion failed in an earlier run; deleted again after the agent patch. */
  retryRemovals: string[]
  foreignToolIds: string[]
  overridesToDisable: string[]
  enableAuth: boolean
  webhook: WebhookPlan
  warnings: ProvisioningWarning[]
  errors: Array<{ code: ProvisioningError; toolName?: string }>
}

export type ProvisioningDiff = {
  create: string[]
  update: string[]
  remove: string[]
  retryRemovals: string[]
  keptForeignToolCount: number
  overridesToDisable: string[]
  enableAuth: boolean
  webhook: WebhookPlan
  warnings: ProvisioningWarning[]
  errors: Array<{ code: ProvisioningError; toolName?: string }>
}

const KNOWN_OVERRIDE_LEAVES: string[][] = [
  ['agent', 'first_message'],
  ['agent', 'language'],
  ['agent', 'prompt', 'prompt'],
  ['tts', 'voice_id'],
  ['conversation', 'text_only'],
]

const SCHEMA_KEYS_KEPT = ['type', 'description', 'enum', 'items', 'properties', 'required'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function remoteToolNameFor(toolName: string): string {
  const sanitized = toolName.replace(/[^a-zA-Z0-9_-]/g, '_')
  return `om_${sanitized}`.slice(0, 64)
}

export function responseTimeoutSecsFor(timeoutMs: number): number {
  const seconds = Math.ceil(Math.max(0, timeoutMs) / 1000) + 1
  return Math.min(ELEVENLABS_MAX_TOOL_TIMEOUT_SECS, Math.max(ELEVENLABS_MIN_TOOL_TIMEOUT_SECS, seconds))
}

/**
 * ElevenLabs accepts a JSON-schema subset for webhook bodies, and every leaf needs a description the
 * LLM can read. Unsupported keywords are dropped instead of being forwarded and rejected remotely.
 */
export function convertJsonSchemaForElevenLabs(schema: unknown, fallbackDescription: string): Record<string, unknown> {
  const source = isRecord(schema) ? schema : {}
  const result: Record<string, unknown> = {}
  for (const key of SCHEMA_KEYS_KEPT) {
    if (source[key] !== undefined) result[key] = source[key]
  }
  if (typeof result.type !== 'string') {
    result.type = isRecord(source.properties) ? 'object' : 'string'
  }
  if (typeof result.description !== 'string' || !result.description.trim()) result.description = fallbackDescription
  if (isRecord(source.properties)) {
    const properties: Record<string, unknown> = {}
    for (const [name, child] of Object.entries(source.properties)) {
      properties[name] = convertJsonSchemaForElevenLabs(child, name)
    }
    result.properties = properties
  }
  if (source.items !== undefined) result.items = convertJsonSchemaForElevenLabs(source.items, `${fallbackDescription} item`)
  if (Array.isArray(source.required)) {
    result.required = source.required.filter((entry): entry is string => typeof entry === 'string')
  }
  return result
}

export function buildRequestBodySchema(tool: ProvisioningToolCandidate): {
  schema: Record<string, unknown>
  shadowed: boolean
} {
  const converted = convertJsonSchemaForElevenLabs(tool.inputJsonSchema, tool.description || tool.name)
  const properties = isRecord(converted.properties) ? { ...converted.properties } : {}
  const shadowed = ELEVENLABS_CONVERSATION_ID_PARAM in properties
  properties[ELEVENLABS_CONVERSATION_ID_PARAM] = {
    type: 'string',
    dynamic_variable: ELEVENLABS_CONVERSATION_ID_DYNAMIC_VARIABLE,
  }
  const required = new Set(Array.isArray(converted.required) ? (converted.required as string[]) : [])
  required.add(ELEVENLABS_CONVERSATION_ID_PARAM)
  return {
    schema: {
      type: 'object',
      description: typeof converted.description === 'string' ? converted.description : tool.name,
      properties,
      required: [...required],
    },
    shadowed,
  }
}

export function buildWebhookToolConfig(params: {
  tool: ProvisioningToolCandidate
  publicBaseUrl: string
  routeKey: string
  toolSecret: string
}): { config: RemoteWebhookToolConfig; shadowed: boolean } {
  const body = buildRequestBodySchema(params.tool)
  return {
    shadowed: body.shadowed,
    config: {
      type: 'webhook',
      name: remoteToolNameFor(params.tool.name),
      description: (params.tool.description || params.tool.name).slice(0, 1000),
      response_timeout_secs: responseTimeoutSecsFor(params.tool.timeoutMs),
      tool_error_handling_mode: 'passthrough',
      api_schema: {
        url: buildBindingToolUrl(params.publicBaseUrl, params.routeKey, params.tool.name),
        method: 'POST',
        request_headers: { [ELEVENLABS_TOOL_SECRET_HEADER]: params.toolSecret },
        request_body_schema: body.schema,
      },
    },
  }
}

function collectBooleanLeaves(value: unknown, path: string[], out: Array<{ path: string[]; value: boolean }>): void {
  if (typeof value === 'boolean') {
    out.push({ path, value })
    return
  }
  if (!isRecord(value)) return
  for (const [key, child] of Object.entries(value)) collectBooleanLeaves(child, [...path, key], out)
}

function setPath(target: Record<string, unknown>, path: string[], value: unknown): void {
  let cursor = target
  for (let index = 0; index < path.length - 1; index += 1) {
    const key = path[index]
    const next = cursor[key]
    if (!isRecord(next)) cursor[key] = {}
    cursor = cursor[key] as Record<string, unknown>
  }
  cursor[path[path.length - 1]] = value
}

/** Every override leaf forced to `false`: callers must never be able to rewrite prompt, voice or language. */
export function buildDisabledOverrides(existing: unknown): { overrides: Record<string, unknown>; previouslyEnabled: string[] } {
  const leaves: Array<{ path: string[]; value: boolean }> = []
  collectBooleanLeaves(existing, [], leaves)
  const overrides: Record<string, unknown> = {}
  const previouslyEnabled: string[] = []
  for (const leaf of leaves) {
    if (leaf.value) previouslyEnabled.push(leaf.path.join('.'))
    setPath(overrides, leaf.path, false)
  }
  for (const path of KNOWN_OVERRIDE_LEAVES) setPath(overrides, path, false)
  return { overrides, previouslyEnabled: previouslyEnabled.sort((left, right) => left.localeCompare(right)) }
}

export function readAgentToolIds(agent: RemoteAgent): string[] {
  const ids = agent.conversation_config?.agent?.prompt?.tool_ids
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []
}

export function planProvisioning(params: {
  allowedTools: string[]
  candidates: ProvisioningToolCandidate[]
  provisionedTools: Record<string, string>
  pendingRemovals?: string[]
  agent: RemoteAgent
  routeKey: string
  publicBaseUrl: string | null
  toolSecret: string | null
  webhook: WebhookPlan
  writesEnabled: boolean
}): ProvisioningPlan {
  const errors: ProvisioningPlan['errors'] = []
  const warnings = new Set<ProvisioningWarning>()
  if (params.webhook === 'manual') warnings.add('post_call_webhook_manual')
  if (!params.toolSecret && params.allowedTools.length > 0) errors.push({ code: 'tool_secret_missing' })
  if (!params.publicBaseUrl && params.allowedTools.length > 0) errors.push({ code: 'public_url_missing' })
  if (params.publicBaseUrl && !params.publicBaseUrl.startsWith('https://')) warnings.add('public_url_not_https')

  const byName = new Map(params.candidates.map((candidate) => [candidate.name, candidate]))
  const tools: ToolPlanEntry[] = []
  for (const toolName of params.allowedTools) {
    const candidate = byName.get(toolName)
    if (!candidate) {
      errors.push({ code: 'tool_not_available', toolName })
      continue
    }
    const toolWriteActive = candidate.writeActive ?? (candidate.mutationAllowed && params.writesEnabled)
    if (candidate.isMutation && !toolWriteActive) warnings.add('write_tools_inactive')
    if (!params.publicBaseUrl || !params.toolSecret) continue
    const built = buildWebhookToolConfig({
      tool: candidate,
      publicBaseUrl: params.publicBaseUrl,
      routeKey: params.routeKey,
      toolSecret: params.toolSecret,
    })
    if (built.shadowed) warnings.add('conversation_id_param_shadowed')
    const remoteToolId = params.provisionedTools[toolName] ?? null
    tools.push({
      toolName,
      remoteName: built.config.name,
      action: remoteToolId ? 'update' : 'create',
      remoteToolId,
      config: built.config,
    })
  }

  const allowed = new Set(params.allowedTools)
  const removals = Object.entries(params.provisionedTools)
    .filter(([toolName]) => !allowed.has(toolName))
    .map(([toolName, remoteToolId]) => ({ toolName, remoteToolId }))

  const provisionedIds = new Set(Object.values(params.provisionedTools))
  const retryRemovals = [...new Set(params.pendingRemovals ?? [])].filter((id) => !provisionedIds.has(id))
  const omIds = new Set([...provisionedIds, ...retryRemovals])
  const foreignToolIds = readAgentToolIds(params.agent).filter((id) => !omIds.has(id))
  const platform = isRecord(params.agent.platform_settings) ? params.agent.platform_settings : {}
  const overrides = isRecord(platform.overrides) ? platform.overrides : {}
  const auth = isRecord(platform.auth) ? platform.auth : {}
  const { previouslyEnabled } = buildDisabledOverrides(overrides.conversation_config_override)

  return {
    tools,
    removals,
    retryRemovals,
    foreignToolIds,
    overridesToDisable: previouslyEnabled,
    enableAuth: auth.enable_auth !== true,
    webhook: params.webhook,
    warnings: [...warnings].sort((left, right) => left.localeCompare(right)),
    errors,
  }
}

export function summarizePlan(plan: ProvisioningPlan): ProvisioningDiff {
  return {
    create: plan.tools.filter((entry) => entry.action === 'create').map((entry) => entry.toolName),
    update: plan.tools.filter((entry) => entry.action === 'update').map((entry) => entry.toolName),
    remove: plan.removals.map((entry) => entry.toolName),
    retryRemovals: plan.retryRemovals,
    keptForeignToolCount: plan.foreignToolIds.length,
    overridesToDisable: plan.overridesToDisable,
    enableAuth: plan.enableAuth,
    webhook: plan.webhook,
    warnings: plan.warnings,
    errors: plan.errors,
  }
}

/**
 * Agent PATCH body. Sends the full current prompt object with only `tool_ids` replaced so a shallow
 * merge on the ElevenLabs side cannot drop the prompt text, and keeps every other auth/webhook field.
 */
export function buildAgentPatch(params: {
  agent: RemoteAgent
  toolIds: string[]
  postCallWebhookId: string | null
}): Record<string, unknown> {
  const prompt = { ...(params.agent.conversation_config?.agent?.prompt ?? {}) } as Record<string, unknown>
  delete prompt.tools
  prompt.tool_ids = params.toolIds
  const platform = isRecord(params.agent.platform_settings) ? params.agent.platform_settings : {}
  const auth = isRecord(platform.auth) ? platform.auth : {}
  const overrides = isRecord(platform.overrides) ? platform.overrides : {}
  const workspaceOverrides = isRecord(platform.workspace_overrides) ? platform.workspace_overrides : {}
  const webhooks = isRecord(workspaceOverrides.webhooks) ? workspaceOverrides.webhooks : {}
  const { overrides: disabledOverrides } = buildDisabledOverrides(overrides.conversation_config_override)
  const platformPatch: Record<string, unknown> = {
    auth: { ...auth, enable_auth: true },
    overrides: { ...overrides, conversation_config_override: disabledOverrides },
  }
  if (params.postCallWebhookId) {
    platformPatch.workspace_overrides = {
      ...workspaceOverrides,
      webhooks: {
        ...webhooks,
        post_call_webhook_id: params.postCallWebhookId,
        events: [...ELEVENLABS_POST_CALL_WEBHOOK_EVENTS],
      },
    }
  }
  return {
    conversation_config: { agent: { prompt } },
    platform_settings: platformPatch,
  }
}

/** Removes OM tools and the OM post-call webhook from the agent; foreign tools and settings stay. */
export function buildDeprovisionPatch(params: {
  agent: RemoteAgent
  provisionedTools: Record<string, string>
  pendingRemovals?: string[]
  postCallWebhookId: string | null
}): Record<string, unknown> {
  const omIds = new Set([...Object.values(params.provisionedTools), ...(params.pendingRemovals ?? [])])
  const prompt = { ...(params.agent.conversation_config?.agent?.prompt ?? {}) } as Record<string, unknown>
  delete prompt.tools
  prompt.tool_ids = readAgentToolIds(params.agent).filter((id) => !omIds.has(id))
  const patch: Record<string, unknown> = { conversation_config: { agent: { prompt } } }
  const platform = isRecord(params.agent.platform_settings) ? params.agent.platform_settings : {}
  const workspaceOverrides = isRecord(platform.workspace_overrides) ? platform.workspace_overrides : {}
  const webhooks = isRecord(workspaceOverrides.webhooks) ? workspaceOverrides.webhooks : {}
  if (params.postCallWebhookId && webhooks.post_call_webhook_id === params.postCallWebhookId) {
    patch.platform_settings = {
      workspace_overrides: { ...workspaceOverrides, webhooks: { ...webhooks, post_call_webhook_id: null } },
    }
  }
  return patch
}

export type ProvisioningResult = {
  provisionedTools: Record<string, string>
  agent: RemoteAgent
  removedToolIds: string[]
  /** Tools no longer referenced by the agent whose deletion failed; persisted and retried on the next run. */
  failedRemovals: string[]
}

/**
 * Applies a plan. Tools are created/updated first, then the agent is patched, then tools that left
 * the allow-list are deleted (after the agent no longer references them; failures are reported, not thrown). If a step fails before the
 * agent patch, tools created in this run are deleted again so no orphan stays in the workspace.
 */
export async function executeProvisioning(params: {
  client: ElevenLabsClient
  plan: ProvisioningPlan
  agentId: string
  branchId: string | null
  agent: RemoteAgent
  postCallWebhookId: string | null
}): Promise<ProvisioningResult> {
  const createdIds: string[] = []
  let agentPatched = false
  const provisioned: Record<string, string> = {}
  try {
    for (const entry of params.plan.tools) {
      if (entry.action === 'update' && entry.remoteToolId) {
        try {
          const updated = await params.client.updateTool(entry.remoteToolId, entry.config)
          provisioned[entry.toolName] = updated.id
          continue
        } catch (error) {
          if (!(error instanceof Error) || (error as { code?: string }).code !== 'not_found') throw error
        }
      }
      const created = await params.client.createTool(entry.config)
      createdIds.push(created.id)
      provisioned[entry.toolName] = created.id
    }
    const toolIds = [...params.plan.foreignToolIds, ...Object.values(provisioned)]
    const agent = await params.client.patchAgent(
      params.agentId,
      buildAgentPatch({ agent: params.agent, toolIds, postCallWebhookId: params.postCallWebhookId }),
      { branchId: params.branchId },
    )
    agentPatched = true
    const removedToolIds: string[] = []
    const failedRemovals: string[] = []
    const toRemove = [...params.plan.removals.map((removal) => removal.remoteToolId), ...params.plan.retryRemovals]
    for (const remoteToolId of [...new Set(toRemove)]) {
      try {
        await params.client.deleteTool(remoteToolId)
        removedToolIds.push(remoteToolId)
      } catch (error) {
        if ((error as { code?: string }).code === 'not_found') removedToolIds.push(remoteToolId)
        else failedRemovals.push(remoteToolId)
      }
    }
    return { provisionedTools: provisioned, agent, removedToolIds, failedRemovals }
  } catch (error) {
    if (agentPatched) throw error
    for (const id of createdIds) {
      await params.client.deleteTool(id).catch(() => undefined)
    }
    throw error
  }
}
