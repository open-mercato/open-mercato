import { canonicalJsonStringify } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-definition-hash'
import type { AiAgentPromptResolvedEvent } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-call-contract'
import type { RunObservationSnapshot } from '@open-mercato/shared/lib/ai/run-observation'
import { captureTelemetryTrace } from '@open-mercato/shared/lib/telemetry/runtime'
import type { TraceSpanIngest } from '../../data/validators'
import { DELEGATE_TOOL_ID, type AgentRegistryEntry } from '../sdk/defineAgent'
import { resolveAgentDefinitionSource } from '../sdk/agentDefinitionSource'
import { getSkillEntry } from '../sdk/defineSkill'
import { getAgentSkill } from '../runtime/fileAgentSkills'
import {
  RUN_MANIFEST_SPAN_NAME,
  buildRunManifestAttributes,
  computeManifestSha256,
  runManifestExternalSpanId,
  type RunManifestAgentSource,
  type RunManifestCapture,
  type RunManifestInput,
  type RunManifestInputAttachments,
  type RunManifestRuntime,
  type RunManifestSkill,
  type RunManifestToolAclInput,
} from './runManifest'

export type AgentRunManifestOptions = {
  entry: AgentRegistryEntry
  runtime: RunManifestRuntime
  promptResolved?: Pick<AiAgentPromptResolvedEvent, 'systemPrompt' | 'promptOverride' | 'provider' | 'modelId'> | null
  observation?: Pick<RunObservationSnapshot, 'knowledge'> | null
  traceparent?: string | null
  capture?: RunManifestCapture | null
  toolAcl?: RunManifestToolAclInput | null
  inputAttachments?: RunManifestInputAttachments | null
}

function compareCodePoints(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

export function resolveManifestAgentSource(entry: AgentRegistryEntry): RunManifestAgentSource {
  return resolveAgentDefinitionSource(entry)
}

export function resolveManifestToolNames(entry: AgentRegistryEntry): string[] {
  const names = new Set(entry.tools)
  for (const skillId of entry.skills) {
    for (const toolId of getSkillEntry(skillId)?.tools ?? []) names.add(toolId)
  }
  if (entry.runtime === 'native' && entry.subAgents.length > 0) names.add(DELEGATE_TOOL_ID)
  return Array.from(names).sort(compareCodePoints)
}

export function computeManifestToolsSha256(toolNames: readonly string[]): string {
  return computeManifestSha256(canonicalJsonStringify([...toolNames].sort(compareCodePoints)))
}

export function resolveManifestSkills(entry: AgentRegistryEntry): RunManifestSkill[] {
  const skills: RunManifestSkill[] = []
  for (const skillId of entry.skills) {
    const codeSkill = getSkillEntry(skillId)
    if (codeSkill) {
      skills.push({
        id: skillId,
        sha256: computeManifestSha256(
          canonicalJsonStringify({ instructions: codeSkill.instructions, tools: codeSkill.tools }),
        ),
      })
      continue
    }
    const fileSkill = getAgentSkill(entry.id, skillId)
    if (fileSkill) {
      skills.push({
        id: skillId,
        sha256: computeManifestSha256(
          canonicalJsonStringify({
            instructions: fileSkill.instructions,
            template: fileSkill.template ?? null,
            examples: fileSkill.examples,
            tools: fileSkill.tools,
            scripts: fileSkill.scripts ?? [],
          }),
        ),
      })
    }
  }
  return skills
}

export function captureManifestTraceparent(): string | null {
  return captureTelemetryTrace()?.traceparent ?? null
}

export function buildAgentRunManifestInput(options: AgentRunManifestOptions): RunManifestInput {
  const { entry, promptResolved } = options
  const toolNames = resolveManifestToolNames(entry)
  return {
    runtime: options.runtime,
    agentId: entry.id,
    agentSource: resolveManifestAgentSource(entry),
    promptOverride: promptResolved?.promptOverride ?? null,
    systemPromptSha256: promptResolved ? computeManifestSha256(promptResolved.systemPrompt) : null,
    skills: resolveManifestSkills(entry),
    toolNames,
    toolsSha256: computeManifestToolsSha256(toolNames),
    modelDeclared: entry.defaultModel ?? null,
    modelResolved: promptResolved?.modelId ?? null,
    provider: promptResolved?.provider ?? null,
    observation: options.observation ?? null,
    traceparent: options.traceparent ?? null,
    ...(options.capture ? { capture: options.capture } : {}),
    ...(options.toolAcl ? { toolAcl: options.toolAcl } : {}),
    ...(options.inputAttachments ? { inputAttachments: options.inputAttachments } : {}),
  }
}

export function buildRunManifestSpan(input: {
  runId: string
  manifest: RunManifestInput
  sequence: number
  recordedAtMs: number
}): TraceSpanIngest {
  const recordedAt = new Date(input.recordedAtMs).toISOString()
  return {
    externalSpanId: runManifestExternalSpanId(input.runId),
    sequence: input.sequence,
    name: RUN_MANIFEST_SPAN_NAME,
    kind: 'system',
    startedAt: recordedAt,
    endedAt: recordedAt,
    durationMs: 0,
    status: 'ok',
    attributes: buildRunManifestAttributes(input.manifest),
  }
}
