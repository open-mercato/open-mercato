import { createHash } from 'node:crypto'
import type { RunObservationSnapshot } from '@open-mercato/shared/lib/ai/run-observation'
import { DEFINITION_HASH_PREFIX } from './definitionHash'

export const RUN_MANIFEST_SPAN_NAME = 'run.manifest'
export const RUN_MANIFEST_VERSION = 1
export const RUN_MANIFEST_MAX_CHARS = 4000
export const RUN_MANIFEST_TOOL_ACL_DENIED_MAX = 25

export type RunManifestRuntime = 'native' | 'external'
export type RunManifestAgentSource = 'code' | 'file' | 'ui'
export type RunManifestEntryPoint =
  | 'run_api'
  | 'rerun'
  | 'delegate'
  | 'workflow'
  | 'eval'
  | 'ai_assistant'
  | 'tool'
  | 'agent_api'
export type RunManifestChannel = 'chat' | 'playground' | 'run-object' | 'mcp' | 'tools-api' | 'internal'
export type RunManifestCaptureLevel = 'off' | 'metadata' | 'full'
export type RunManifestCaptureSource = 'agent' | 'tenant' | 'deployment'

export type RunManifestCapture = {
  level: RunManifestCaptureLevel
  source: RunManifestCaptureSource
  retentionDays: number
  redactPii: boolean
}

/** The capture policy snapshot kept on the manifest; the level itself lives on `agent_runs.capture_level`. */
export type RunManifestCapturePolicy = Omit<RunManifestCapture, 'level'>

export type RunManifestToolAclInput = {
  mode: 'intersect'
  effectiveMode?: 'caller' | 'intersect'
  fallbackReason?: 'no_principal'
  deniedByPrincipal: readonly string[]
}

export type RunManifestToolAcl = {
  mode: 'intersect'
  effective_mode?: 'caller' | 'intersect'
  fallback_reason?: 'no_principal'
  denied_by_principal: string[]
  denied_count: number
}

export type RunManifestSkill = {
  id: string
  sha256: string
}

export type RunManifestInputAttachments = {
  count: number
  totalBytes: number
  mediaTypes: readonly string[]
}

export type RunManifestInput = {
  runtime: RunManifestRuntime
  agentId: string
  agentSource: RunManifestAgentSource
  promptOverride?: { id: string; version: number } | null
  systemPromptSha256?: string | null
  skills?: readonly RunManifestSkill[]
  toolsSha256?: string | null
  toolNames?: readonly string[]
  modelDeclared?: string | null
  modelResolved?: string | null
  provider?: string | null
  observation?: Pick<RunObservationSnapshot, 'knowledge'> | null
  capture?: Partial<RunManifestCapture> | null
  traceparent?: string | null
  toolAcl?: RunManifestToolAclInput | null
  inputAttachments?: RunManifestInputAttachments | null
}

export type RunManifestAttributes = {
  'om.manifest.version': number
  'om.runtime': RunManifestRuntime
  'om.agent.id': string
  'om.agent.source': RunManifestAgentSource
  'om.prompt.override'?: { id: string; version: number }
  'om.prompt.system.sha256'?: string
  'om.skills': RunManifestSkill[]
  'om.tools.sha256'?: string
  'om.tools.names': string[]
  'om.model.declared'?: string
  'om.model.resolved'?: string
  'om.provider'?: string
  'om.knowledge': Record<string, string>
  'om.capture'?: RunManifestCapturePolicy
  'om.platform_trace'?: { traceparent: string }
  'om.tool_acl'?: RunManifestToolAcl
  'om.input.attachments.count'?: number
  'om.input.attachments.total_bytes'?: number
  'om.input.attachments.media_types'?: string[]
  'om.manifest.truncated'?: true
}

const DEFAULT_CAPTURE: RunManifestCapture = {
  level: 'metadata',
  source: 'deployment',
  retentionDays: 30,
  redactPii: false,
}

function compareCodePoints(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

export function runManifestExternalSpanId(runId: string): string {
  return `${runId}:manifest`
}

export function normalizeManifestSha256(value: string): string {
  return value.startsWith(DEFINITION_HASH_PREFIX) ? value : `${DEFINITION_HASH_PREFIX}${value}`
}

export function computeManifestSha256(value: string): string {
  return `${DEFINITION_HASH_PREFIX}${createHash('sha256').update(value).digest('hex')}`
}

export function measureRunManifest(attributes: RunManifestAttributes): number {
  return JSON.stringify(attributes).length
}

function resolveKnowledge(input: RunManifestInput): Record<string, string> {
  const knowledge = input.observation?.knowledge ?? {}
  const sortedKeys = Object.keys(knowledge).sort(compareCodePoints)
  const result: Record<string, string> = {}
  for (const key of sortedKeys) result[key] = knowledge[key].version
  return result
}

function resolveSkills(input: RunManifestInput): RunManifestSkill[] {
  return (input.skills ?? [])
    .map((skill) => ({ id: skill.id, sha256: normalizeManifestSha256(skill.sha256) }))
    .sort((left, right) => compareCodePoints(left.id, right.id))
}

function resolveToolNames(input: RunManifestInput): string[] {
  return Array.from(new Set(input.toolNames ?? [])).sort(compareCodePoints)
}

function resolveToolAcl(toolAcl: RunManifestToolAclInput): RunManifestToolAcl {
  const denied = Array.from(new Set(toolAcl.deniedByPrincipal)).sort(compareCodePoints)
  const effectiveMode = toolAcl.effectiveMode ?? (toolAcl.fallbackReason ? 'caller' : 'intersect')
  return {
    mode: toolAcl.mode,
    effective_mode: effectiveMode,
    ...(toolAcl.fallbackReason ? { fallback_reason: toolAcl.fallbackReason } : {}),
    denied_by_principal: denied.slice(0, RUN_MANIFEST_TOOL_ACL_DENIED_MAX),
    denied_count: denied.length,
  }
}

function buildUntrimmed(input: RunManifestInput): RunManifestAttributes {
  const attributes: RunManifestAttributes = {
    'om.manifest.version': RUN_MANIFEST_VERSION,
    'om.runtime': input.runtime,
    'om.agent.id': input.agentId,
    'om.agent.source': input.agentSource,
    'om.skills': resolveSkills(input),
    'om.tools.names': resolveToolNames(input),
    'om.knowledge': resolveKnowledge(input),
  }
  if (input.capture) {
    const { source, retentionDays, redactPii } = { ...DEFAULT_CAPTURE, ...input.capture }
    attributes['om.capture'] = { source, retentionDays, redactPii }
  }
  if (input.promptOverride) {
    attributes['om.prompt.override'] = { id: input.promptOverride.id, version: input.promptOverride.version }
  }
  if (input.systemPromptSha256) {
    attributes['om.prompt.system.sha256'] = normalizeManifestSha256(input.systemPromptSha256)
  }
  if (input.toolsSha256) attributes['om.tools.sha256'] = normalizeManifestSha256(input.toolsSha256)
  if (input.modelDeclared) attributes['om.model.declared'] = input.modelDeclared
  if (input.modelResolved) attributes['om.model.resolved'] = input.modelResolved
  if (input.provider) attributes['om.provider'] = input.provider
  if (input.traceparent) attributes['om.platform_trace'] = { traceparent: input.traceparent }
  if (input.toolAcl?.mode === 'intersect') attributes['om.tool_acl'] = resolveToolAcl(input.toolAcl)
  if (input.inputAttachments && input.inputAttachments.count > 0) {
    attributes['om.input.attachments.count'] = input.inputAttachments.count
    attributes['om.input.attachments.total_bytes'] = input.inputAttachments.totalBytes
    attributes['om.input.attachments.media_types'] = Array.from(new Set(input.inputAttachments.mediaTypes)).sort(
      compareCodePoints,
    )
  }
  return attributes
}

function fits(attributes: RunManifestAttributes): boolean {
  return measureRunManifest(attributes) <= RUN_MANIFEST_MAX_CHARS
}

export function buildRunManifestAttributes(input: RunManifestInput): RunManifestAttributes {
  const attributes = buildUntrimmed(input)
  if (fits(attributes)) return attributes
  attributes['om.manifest.truncated'] = true
  const toolNames = attributes['om.tools.names']
  while (toolNames.length > 0 && !fits(attributes)) toolNames.pop()
  const knowledge = attributes['om.knowledge']
  const knowledgeKeysDescending = Object.keys(knowledge).sort((left, right) => compareCodePoints(right, left))
  for (const key of knowledgeKeysDescending) {
    if (fits(attributes)) break
    delete knowledge[key]
  }
  const skills = attributes['om.skills']
  while (skills.length > 0 && !fits(attributes)) skills.pop()
  const deniedByPrincipal = attributes['om.tool_acl']?.denied_by_principal ?? []
  while (deniedByPrincipal.length > 0 && !fits(attributes)) deniedByPrincipal.pop()
  const attachmentMediaTypes = attributes['om.input.attachments.media_types']
  while (attachmentMediaTypes && attachmentMediaTypes.length > 0 && !fits(attributes)) {
    attachmentMediaTypes.pop()
  }
  return attributes
}
