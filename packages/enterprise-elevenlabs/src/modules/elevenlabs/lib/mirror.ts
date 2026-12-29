import type { RemoteAgent } from './client'

/**
 * Read-only mirror of the ElevenLabs agent configuration. ElevenLabs owns these values; OM shows
 * them so an operator can see what the voice agent says without leaving the backoffice.
 */
export type AgentMirror = {
  agentId: string
  name: string | null
  firstMessage: string | null
  language: string | null
  prompt: string | null
  llm: string | null
  voiceId: string | null
  maxDurationSeconds: number | null
  toolIds: string[]
  knowledgeBaseCount: number
  versionId: string | null
  branchId: string | null
  updatedAt: string | null
}

export type SecurityPosture = {
  authEnabled: boolean
  enabledOverrides: string[]
}

export type DriftWarning = 'auth_disabled' | 'overrides_enabled' | 'remote_agent_missing'

export type DriftReport = {
  status: 'in_sync' | 'drifted' | 'unknown'
  snapshotVersionId: string | null
  remoteVersionId: string | null
  snapshotUpdatedAt: string | null
  remoteUpdatedAt: string | null
  warnings: DriftWarning[]
  security: SecurityPosture | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function unixSecondsToIso(value: number | null | undefined): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
  return new Date(value * 1000).toISOString()
}

export function remoteUpdatedAt(agent: RemoteAgent): Date | null {
  const iso = unixSecondsToIso(agent.metadata?.updated_at_unix_secs ?? null)
  return iso ? new Date(iso) : null
}

export function buildAgentMirror(agent: RemoteAgent): AgentMirror {
  const agentConfig = agent.conversation_config?.agent ?? null
  const prompt = agentConfig?.prompt ?? null
  const knowledgeBase = prompt && Array.isArray(prompt.knowledge_base) ? prompt.knowledge_base : []
  return {
    agentId: agent.agent_id,
    name: agent.name ?? null,
    firstMessage: agentConfig?.first_message ?? null,
    language: agentConfig?.language ?? null,
    prompt: prompt?.prompt ?? null,
    llm: prompt?.llm ?? null,
    voiceId: agent.conversation_config?.tts?.voice_id ?? null,
    maxDurationSeconds: agent.conversation_config?.conversation?.max_duration_seconds ?? null,
    toolIds: Array.isArray(prompt?.tool_ids) ? prompt.tool_ids.filter((id): id is string => typeof id === 'string') : [],
    knowledgeBaseCount: knowledgeBase.length,
    versionId: agent.version_id ?? null,
    branchId: agent.branch_id ?? null,
    updatedAt: unixSecondsToIso(agent.metadata?.updated_at_unix_secs ?? null),
  }
}

/** Snapshot persisted (encrypted) on the binding: the mirror plus the security posture at fetch time. */
export function buildConfigSnapshot(agent: RemoteAgent): Record<string, unknown> {
  return { mirror: buildAgentMirror(agent), security: readSecurityPosture(agent) }
}

export function readSnapshotMirror(snapshot: Record<string, unknown> | null | undefined): AgentMirror | null {
  if (!isRecord(snapshot) || !isRecord(snapshot.mirror)) return null
  return snapshot.mirror as AgentMirror
}

function collectEnabledLeaves(value: unknown, path: string[], out: string[]): void {
  if (value === true) {
    out.push(path.join('.'))
    return
  }
  if (!isRecord(value)) return
  for (const [key, child] of Object.entries(value)) collectEnabledLeaves(child, [...path, key], out)
}

export function readSecurityPosture(agent: RemoteAgent): SecurityPosture {
  const platform = isRecord(agent.platform_settings) ? agent.platform_settings : {}
  const auth = isRecord(platform.auth) ? platform.auth : {}
  const overrides = isRecord(platform.overrides) ? platform.overrides : {}
  const enabledOverrides: string[] = []
  collectEnabledLeaves(overrides.conversation_config_override, [], enabledOverrides)
  return { authEnabled: auth.enable_auth === true, enabledOverrides: enabledOverrides.sort((left, right) => left.localeCompare(right)) }
}

export function computeDrift(
  binding: { snapshotVersionId?: string | null; remoteUpdatedAt?: Date | null; provisionedTools?: Record<string, string> },
  agent: RemoteAgent | null,
): DriftReport {
  const snapshotUpdatedAt = binding.remoteUpdatedAt ? binding.remoteUpdatedAt.toISOString() : null
  if (!agent) {
    return {
      status: 'unknown',
      snapshotVersionId: binding.snapshotVersionId ?? null,
      remoteVersionId: null,
      snapshotUpdatedAt,
      remoteUpdatedAt: null,
      warnings: ['remote_agent_missing'],
      security: null,
    }
  }
  const remoteVersionId = agent.version_id ?? null
  const remoteUpdated = remoteUpdatedAt(agent)
  const remoteUpdatedIso = remoteUpdated ? remoteUpdated.toISOString() : null
  let drifted = false
  if (remoteVersionId || binding.snapshotVersionId) {
    drifted = remoteVersionId !== (binding.snapshotVersionId ?? null)
  } else if (remoteUpdatedIso || snapshotUpdatedAt) {
    drifted = remoteUpdatedIso !== snapshotUpdatedAt
  }
  const security = readSecurityPosture(agent)
  const warnings: DriftWarning[] = []
  const provisioned = binding.provisionedTools && Object.keys(binding.provisionedTools).length > 0
  if (provisioned && !security.authEnabled) warnings.push('auth_disabled')
  if (security.enabledOverrides.length > 0) warnings.push('overrides_enabled')
  return {
    status: drifted ? 'drifted' : 'in_sync',
    snapshotVersionId: binding.snapshotVersionId ?? null,
    remoteVersionId,
    snapshotUpdatedAt,
    remoteUpdatedAt: remoteUpdatedIso,
    warnings,
    security,
  }
}
