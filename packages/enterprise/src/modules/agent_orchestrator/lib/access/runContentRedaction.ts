/**
 * The one serializer that blanks run content for a viewer `runContentAccess.ts`
 * turned down. Fields keep their place in the response with the value `null`, and
 * every record carries `contentRedacted`, so a client can tell "hidden from you"
 * from "the run has none".
 */

import { z } from 'zod'
import { defaultEncryptionMaps } from '../../encryption'
import { GEN_AI_ATTRIBUTES, OM_LLM_ATTRIBUTES } from '../trace/genAiAttributes'
import { isRunManifestSpan, runManifestViewSchema } from '../trace/runManifestView'

/** OpenAPI fragment shared by every response that can be redacted. */
export const contentRedactedSchema = z
  .boolean()
  .describe(
    'True when the run content fields of this record are null because the caller neither started the run nor holds agent_orchestrator.trace.view_content.',
  )

/** Columns the encryption map names for an entity: whatever is encrypted as run data is also content here. */
function encryptedColumns(entityId: string): string[] {
  return defaultEncryptionMaps
    .filter((map) => map.entityId === entityId)
    .flatMap((map) => map.fields.map((entry) => entry.field))
}

/** Encrypted subject fields that stay visible: they name the case in every list of executions. */
const VISIBLE_EXECUTION_COLUMNS: readonly string[] = ['subject_title', 'subject_facets']

/**
 * Content columns per record kind (database names). The encrypted columns of every
 * kind are read from the encryption map, so encrypting another column hides it as
 * well, unless it is named above; the extra names are storage keys, references and
 * plain evidence columns.
 */
const CONTENT_COLUMNS = {
  run: [...encryptedColumns('agent_orchestrator:agent_run'), 'output_artifact_key', 'raw_output_key'],
  toolCall: [
    ...encryptedColumns('agent_orchestrator:agent_tool_call'),
    'request_artifact_key',
    'response_artifact_key',
  ],
  evalResult: [...encryptedColumns('agent_orchestrator:agent_eval_result')],
  guardrailCheck: [...encryptedColumns('agent_orchestrator:agent_guardrail_check'), 'evidence'],
  contextBundle: [
    ...encryptedColumns('agent_orchestrator:agent_context_bundle'),
    'routed_sources',
    'pruned_sources',
    'sources',
    'payload_ref',
  ],
  proposal: [...encryptedColumns('agent_orchestrator:agent_proposal'), 'guard_results'],
  artifact: [...encryptedColumns('agent_orchestrator:agent_run_artifact'), 'file_name', 'sha256', 'storage_key'],
  review: [...encryptedColumns('agent_orchestrator:agent_run_review')],
  evalCase: [...encryptedColumns('agent_orchestrator:agent_eval_case'), 'assertions'],
  evalCaseRun: [...encryptedColumns('agent_orchestrator:agent_eval_case_run')],
  execution: encryptedColumns('agent_orchestrator:process_instance').filter(
    (column) => !VISIBLE_EXECUTION_COLUMNS.includes(column),
  ),
} as const satisfies Record<string, readonly string[]>

export type RunContentKind = keyof typeof CONTENT_COLUMNS

export function runContentColumns(kind: RunContentKind): readonly string[] {
  return CONTENT_COLUMNS[kind]
}

function toCamelCase(column: string): string {
  return column.replace(/_([a-z0-9])/g, (_match, letter: string) => letter.toUpperCase())
}

export type WithContentRedacted<T> = T & { contentRedacted: boolean }

/**
 * A copy of `record` with its content fields blanked unless `visible`. Accepts
 * ORM entities (camelCase) and list rows (snake_case); fields the record does not
 * carry are not added.
 */
export function redactRunContent<T extends object>(
  kind: RunContentKind,
  record: T,
  visible: boolean,
): WithContentRedacted<T> {
  const copy: Record<string, unknown> = Object.fromEntries(Object.entries(record))
  if (!visible) {
    for (const column of CONTENT_COLUMNS[kind]) {
      for (const key of [column, toCamelCase(column)]) {
        if (key in copy) copy[key] = null
      }
    }
  }
  copy.contentRedacted = !visible
  return copy as WithContentRedacted<T>
}

/** The same rule applied in place, for list hooks that must mutate the page they are given. */
export function redactRunContentInPlace(kind: RunContentKind, record: Record<string, unknown>, visible: boolean): void {
  Object.assign(record, redactRunContent(kind, record, visible))
}

/**
 * Span attributes that describe HOW a step ran. Anything else, including
 * attributes an external runtime sends, may carry content and is dropped.
 */
const SPAN_METADATA_ATTRIBUTES: ReadonlySet<string> = new Set<string>([
  GEN_AI_ATTRIBUTES.operationName,
  GEN_AI_ATTRIBUTES.providerName,
  GEN_AI_ATTRIBUTES.requestModel,
  GEN_AI_ATTRIBUTES.requestTemperature,
  GEN_AI_ATTRIBUTES.requestTopP,
  GEN_AI_ATTRIBUTES.requestTopK,
  GEN_AI_ATTRIBUTES.requestMaxTokens,
  GEN_AI_ATTRIBUTES.requestSeed,
  GEN_AI_ATTRIBUTES.requestPresencePenalty,
  GEN_AI_ATTRIBUTES.requestFrequencyPenalty,
  GEN_AI_ATTRIBUTES.responseModel,
  GEN_AI_ATTRIBUTES.responseId,
  GEN_AI_ATTRIBUTES.responseFinishReasons,
  GEN_AI_ATTRIBUTES.usageInputTokens,
  GEN_AI_ATTRIBUTES.usageOutputTokens,
  GEN_AI_ATTRIBUTES.usageCacheReadInputTokens,
  GEN_AI_ATTRIBUTES.usageReasoningOutputTokens,
  GEN_AI_ATTRIBUTES.agentId,
  GEN_AI_ATTRIBUTES.agentName,
  GEN_AI_ATTRIBUTES.agentVersion,
  GEN_AI_ATTRIBUTES.toolName,
  GEN_AI_ATTRIBUTES.toolType,
  GEN_AI_ATTRIBUTES.toolCallId,
  GEN_AI_ATTRIBUTES.outputType,
  OM_LLM_ATTRIBUTES.costMicros,
  OM_LLM_ATTRIBUTES.costCurrency,
  OM_LLM_ATTRIBUTES.costPricingSource,
  OM_LLM_ATTRIBUTES.latencyMs,
  OM_LLM_ATTRIBUTES.promptSystemSha256,
  OM_LLM_ATTRIBUTES.toolsSha256,
  OM_LLM_ATTRIBUTES.toolsCount,
  OM_LLM_ATTRIBUTES.messagesCount,
  OM_LLM_ATTRIBUTES.contentRequestBytes,
  OM_LLM_ATTRIBUTES.contentResponseBytes,
  OM_LLM_ATTRIBUTES.contentStatus,
  OM_LLM_ATTRIBUTES.captureFidelity,
  OM_LLM_ATTRIBUTES.paramsDefaults,
  OM_LLM_ATTRIBUTES.paramsIgnored,
  OM_LLM_ATTRIBUTES.stepKind,
  OM_LLM_ATTRIBUTES.inputAttachmentsCount,
  OM_LLM_ATTRIBUTES.inputAttachmentsTotalBytes,
])

const MANIFEST_METADATA_ATTRIBUTES: ReadonlySet<string> = new Set(Object.keys(runManifestViewSchema.shape))

/** Keeps a span's timing, name and metadata attributes; drops the rest unless `visible`. */
export function redactRunSpan<T extends { name: string; kind: string; attributes?: unknown }>(
  span: T,
  visible: boolean,
): WithContentRedacted<T> {
  if (visible) return { ...span, contentRedacted: false }
  const attributes = span.attributes
  if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) {
    return { ...span, attributes: null, contentRedacted: true }
  }
  const isManifest = isRunManifestSpan(span)
  const kept = Object.entries(attributes).filter(
    ([key]) => SPAN_METADATA_ATTRIBUTES.has(key) || (isManifest && MANIFEST_METADATA_ATTRIBUTES.has(key)),
  )
  return { ...span, attributes: kept.length > 0 ? Object.fromEntries(kept) : null, contentRedacted: true }
}
