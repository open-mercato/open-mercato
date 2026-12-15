import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type {
  PrivacyEraseTableBreakdown,
  PrivacyRetainedEntry,
  PrivacyScope,
  PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import {
  AgentContextBundle,
  AgentGuardrailCheck,
  AgentRun,
  AgentRunArtifact,
  AgentSpan,
  AgentToolCall,
} from '../data/entities'
import { readRawOutputKey } from './guardrails/integrity/summary'
import { AGENT_ARTIFACT_FILE_NAMESPACE } from './runtime/artifactFileStore'
import {
  AGENT_TRACE_ARTIFACT_NAMESPACE,
  AGENT_TRACE_CONTENT_NAMESPACE,
} from './trace/artifactStore'
import { OM_LLM_ATTRIBUTES } from './trace/genAiAttributes'

const logger = createLogger('agent_orchestrator').child({ component: 'privacy-storage' })

const DATA_EXIT_PARTITION_CODE = 'data_exit'
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/
const ORG_SEGMENT_PREFIX = 'org_'
const TENANT_SEGMENT_PREFIX = 'tenant_'
const SHARED_ORG_SEGMENT = 'org_shared'
const SHARED_TENANT_SEGMENT = 'tenant_shared'
const KEY_QUERY_CHUNK_SIZE = 500

export const MANIFEST_RAW_OUTPUT_KEY_ATTRIBUTE = 'om.integrity.raw_output_key' as const

export const AGENT_OWNED_STORAGE_NAMESPACES = [
  AGENT_ARTIFACT_FILE_NAMESPACE,
  AGENT_TRACE_ARTIFACT_NAMESPACE,
  AGENT_TRACE_CONTENT_NAMESPACE,
] as const

export type AgentStorageNamespace = (typeof AGENT_OWNED_STORAGE_NAMESPACES)[number]
export type AgentStorageChannel = 'run_artifact' | 'trace_artifact'
export type AgentStorageObjectSourceTable =
  | 'agent_run_artifacts'
  | 'agent_runs'
  | 'agent_tool_calls'
  | 'agent_guardrail_checks'
  | 'agent_spans'
  | 'agent_context_bundles'

export type AgentStorageObjectSourceRef = {
  table: AgentStorageObjectSourceTable
  recordId: string
  field: string
}

export type AgentStorageObjectTarget = {
  channel: AgentStorageChannel
  namespace: AgentStorageNamespace
  tenantId: string
  organizationId: string | null
  storageKey: string
  sources: AgentStorageObjectSourceRef[]
}

export type AgentStorageKeyClassification = 'owned' | 'shared_key' | 'out_of_scope'
export type PreservedAgentStorageReason = 'shared_key' | 'shared_reference' | 'out_of_scope'

export type PreservedAgentStorageObject = {
  target: AgentStorageObjectTarget
  reason: PreservedAgentStorageReason
}

export type AgentStorageCleanupPlan = {
  eligible: AgentStorageObjectTarget[]
  preserved: PreservedAgentStorageObject[]
}

export type ArtifactStorageRemover = {
  remove?(scope: { tenantId: string; organizationId: string | null }, storageKey: string): Promise<void>
}

export type TraceArtifactStorageRemover = {
  remove?(
    scope: { tenantId: string; organizationId: string | null },
    storageKey: string,
  ): Promise<'deleted' | 'unavailable'>
}

export type AgentStorageEraseDeps = {
  artifactStorage?: ArtifactStorageRemover | null
  traceArtifactStorage?: TraceArtifactStorageRemover | null
}

export type AgentStorageEraseSummary = {
  acknowledged: number
  eligible: number
  preserved: PreservedAgentStorageObject[]
}

export type ProcessTreeStorageInput = {
  runs: AgentRun[]
  spans: AgentSpan[]
  toolCalls: AgentToolCall[]
  contextBundles: AgentContextBundle[]
  guardrailChecks: AgentGuardrailCheck[]
  artifacts: AgentRunArtifact[]
}

type KyselyStorageLookupDb = {
  agent_guardrail_checks: {
    id: string
    tenant_id: string
    evidence: unknown
  }
  agent_spans: {
    id: string
    tenant_id: string
    kind: string
    attributes: unknown
  }
}

function normalizeNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function parseJsonRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try {
      return parseJsonRecord(JSON.parse(value))
    } catch {
      return null
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function readStringAttribute(attributes: unknown, name: string): string | null {
  const record = parseJsonRecord(attributes)
  return record ? normalizeNonEmptyString(record[name]) : null
}

function chunkValues<T>(values: readonly T[], size: number): T[][] {
  if (values.length === 0) return []
  const chunks: T[][] = []
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size))
  }
  return chunks
}

/**
 * Classifies one storage key referenced by an `agent_orchestrator` row before any
 * delete call is issued. Only keys strictly scoped to the expected module namespace
 * and the row's own `(organizationId, tenantId)` are eligible (`'owned'`). Shared
 * (`org_shared/tenant_shared`) and foreign/malformed keys are preserved explicitly.
 */
export function classifyAgentStorageKey(
  storageKey: unknown,
  expectedNamespace: AgentStorageNamespace,
  tenantId: string | null | undefined,
  organizationId: string | null | undefined,
): AgentStorageKeyClassification {
  const normalized = normalizeNonEmptyString(storageKey)
  if (!normalized) return 'out_of_scope'
  if (CONTROL_CHARS_RE.test(normalized)) return 'out_of_scope'
  if (normalized.startsWith('/') || normalized.endsWith('/') || normalized.includes('\\')) return 'out_of_scope'
  if (WINDOWS_DRIVE_RE.test(normalized) || normalized.includes('://')) return 'out_of_scope'

  const segments = normalized.split('/')
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) return 'out_of_scope'
  if (segments[0]?.toLowerCase() === DATA_EXIT_PARTITION_CODE) return 'out_of_scope'

  for (let index = 0; index < segments.length - 1; index += 1) {
    if (
      segments[index]?.toLowerCase() === SHARED_ORG_SEGMENT
      && segments[index + 1]?.toLowerCase() === SHARED_TENANT_SEGMENT
    ) {
      return 'shared_key'
    }
  }

  const normalizedTenantId = normalizeNonEmptyString(tenantId)
  const normalizedOrgId = normalizeNonEmptyString(organizationId)
  if (!normalizedTenantId || !normalizedOrgId) return 'out_of_scope'
  if (segments.length < 4) return 'out_of_scope'

  const expectedOrgSegment = `${ORG_SEGMENT_PREFIX}${normalizedOrgId}`.toLowerCase()
  const expectedTenantSegment = `${TENANT_SEGMENT_PREFIX}${normalizedTenantId}`.toLowerCase()

  for (const segment of segments) {
    const lower = segment.toLowerCase()
    if (lower.startsWith(ORG_SEGMENT_PREFIX) && lower !== expectedOrgSegment) return 'out_of_scope'
    if (lower.startsWith(TENANT_SEGMENT_PREFIX) && lower !== expectedTenantSegment) return 'out_of_scope'
  }

  const namespaceIndex = segments.indexOf(expectedNamespace)
  if (namespaceIndex < 0) return 'out_of_scope'
  if (segments.length !== namespaceIndex + 4) return 'out_of_scope'

  const orgSegment = segments[namespaceIndex + 1]?.toLowerCase()
  const tenantSegment = segments[namespaceIndex + 2]?.toLowerCase()
  const fileSegment = segments[namespaceIndex + 3]
  if (orgSegment !== expectedOrgSegment || tenantSegment !== expectedTenantSegment || !fileSegment) {
    return 'out_of_scope'
  }
  return 'owned'
}

export function extractProcessTreeStorageTargets(
  tree: ProcessTreeStorageInput,
  fallbackScope: PrivacyScope,
): AgentStorageObjectTarget[] {
  const byIdentity = new Map<string, AgentStorageObjectTarget>()

  const add = (input: {
    channel: AgentStorageChannel
    namespace: AgentStorageNamespace
    tenantId?: string | null
    organizationId?: string | null
    storageKey: unknown
    source: AgentStorageObjectSourceRef
  }) => {
    const storageKey = normalizeNonEmptyString(input.storageKey)
    if (!storageKey) return
    const tenantId = normalizeNonEmptyString(input.tenantId) ?? fallbackScope.tenantId
    const organizationId = normalizeNonEmptyString(input.organizationId) ?? fallbackScope.organizationId ?? null
    const identity = `${input.channel}\0${input.namespace}\0${tenantId}\0${organizationId ?? ''}\0${storageKey}`
    const existing = byIdentity.get(identity)
    if (existing) {
      existing.sources.push(input.source)
      return
    }
    byIdentity.set(identity, {
      channel: input.channel,
      namespace: input.namespace,
      tenantId,
      organizationId,
      storageKey,
      sources: [input.source],
    })
  }

  for (const artifact of tree.artifacts) {
    add({
      channel: 'run_artifact',
      namespace: AGENT_ARTIFACT_FILE_NAMESPACE,
      tenantId: artifact.tenantId,
      organizationId: artifact.organizationId,
      storageKey: artifact.storageKey,
      source: { table: 'agent_run_artifacts', recordId: artifact.id, field: 'storageKey' },
    })
  }

  for (const run of tree.runs) {
    add({
      channel: 'trace_artifact',
      namespace: AGENT_TRACE_ARTIFACT_NAMESPACE,
      tenantId: run.tenantId,
      organizationId: run.organizationId,
      storageKey: run.outputArtifactKey,
      source: { table: 'agent_runs', recordId: run.id, field: 'outputArtifactKey' },
    })
  }

  for (const toolCall of tree.toolCalls) {
    add({
      channel: 'trace_artifact',
      namespace: AGENT_TRACE_ARTIFACT_NAMESPACE,
      tenantId: toolCall.tenantId,
      organizationId: toolCall.organizationId,
      storageKey: toolCall.requestArtifactKey,
      source: { table: 'agent_tool_calls', recordId: toolCall.id, field: 'requestArtifactKey' },
    })
    add({
      channel: 'trace_artifact',
      namespace: AGENT_TRACE_ARTIFACT_NAMESPACE,
      tenantId: toolCall.tenantId,
      organizationId: toolCall.organizationId,
      storageKey: toolCall.responseArtifactKey,
      source: { table: 'agent_tool_calls', recordId: toolCall.id, field: 'responseArtifactKey' },
    })
  }

  for (const check of tree.guardrailChecks) {
    add({
      channel: 'trace_artifact',
      namespace: AGENT_TRACE_ARTIFACT_NAMESPACE,
      tenantId: check.tenantId,
      organizationId: check.organizationId,
      storageKey: readRawOutputKey(check.evidence),
      source: { table: 'agent_guardrail_checks', recordId: check.id, field: 'evidence.rawOutput.key' },
    })
  }

  for (const span of tree.spans) {
    add({
      channel: 'trace_artifact',
      namespace: AGENT_TRACE_ARTIFACT_NAMESPACE,
      tenantId: span.tenantId,
      organizationId: span.organizationId,
      storageKey: readStringAttribute(span.attributes, MANIFEST_RAW_OUTPUT_KEY_ATTRIBUTE),
      source: { table: 'agent_spans', recordId: span.id, field: MANIFEST_RAW_OUTPUT_KEY_ATTRIBUTE },
    })
    add({
      channel: 'trace_artifact',
      namespace: AGENT_TRACE_CONTENT_NAMESPACE,
      tenantId: span.tenantId,
      organizationId: span.organizationId,
      storageKey: readStringAttribute(span.attributes, OM_LLM_ATTRIBUTES.contentRequestKey),
      source: { table: 'agent_spans', recordId: span.id, field: OM_LLM_ATTRIBUTES.contentRequestKey },
    })
    add({
      channel: 'trace_artifact',
      namespace: AGENT_TRACE_CONTENT_NAMESPACE,
      tenantId: span.tenantId,
      organizationId: span.organizationId,
      storageKey: readStringAttribute(span.attributes, OM_LLM_ATTRIBUTES.contentResponseKey),
      source: { table: 'agent_spans', recordId: span.id, field: OM_LLM_ATTRIBUTES.contentResponseKey },
    })
  }

  for (const bundle of tree.contextBundles) {
    add({
      channel: 'trace_artifact',
      namespace: AGENT_TRACE_CONTENT_NAMESPACE,
      tenantId: bundle.tenantId,
      organizationId: bundle.organizationId,
      storageKey: bundle.payloadRef,
      source: { table: 'agent_context_bundles', recordId: bundle.id, field: 'payloadRef' },
    })
  }

  return Array.from(byIdentity.values()).sort((left, right) => {
    const leftKey = `${left.namespace}\0${left.tenantId}\0${left.organizationId ?? ''}\0${left.storageKey}`
    const rightKey = `${right.namespace}\0${right.tenantId}\0${right.organizationId ?? ''}\0${right.storageKey}`
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0
  })
}

async function safeFindWithDecryption<T extends object>(
  em: EntityManager,
  entity: new () => T,
  where: FilterQuery<T>,
  options: Record<string, unknown> | undefined,
  scope: { tenantId: string; organizationId?: string | null },
): Promise<T[]> {
  const rows = await findWithDecryption(em, entity, where, options as never, scope)
  return Array.isArray(rows) ? rows : []
}

async function findSurvivingReferencedKeys(
  em: EntityManager,
  scope: PrivacyScope,
  tree: ProcessTreeStorageInput,
  ownedTargets: readonly AgentStorageObjectTarget[],
): Promise<Set<string>> {
  const sharedKeys = new Set<string>()
  if (ownedTargets.length === 0) return sharedKeys

  const runArtifactKeys = Array.from(
    new Set(
      ownedTargets
        .filter((target) => target.namespace === AGENT_ARTIFACT_FILE_NAMESPACE)
        .map((target) => target.storageKey),
    ),
  )
  const traceArtifactKeys = Array.from(
    new Set(
      ownedTargets
        .filter((target) => target.namespace === AGENT_TRACE_ARTIFACT_NAMESPACE)
        .map((target) => target.storageKey),
    ),
  )
  const traceContentKeys = Array.from(
    new Set(
      ownedTargets
        .filter((target) => target.namespace === AGENT_TRACE_CONTENT_NAMESPACE)
        .map((target) => target.storageKey),
    ),
  )

  const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
  const treeArtifactIds = tree.artifacts.map((row) => row.id)
  const treeRunIds = tree.runs.map((row) => row.id)
  const treeToolCallIds = tree.toolCalls.map((row) => row.id)
  const treeBundleIds = tree.contextBundles.map((row) => row.id)
  const treeGuardrailCheckIds = tree.guardrailChecks.map((row) => row.id)
  const treeSpanIds = tree.spans.map((row) => row.id)

  const hasKysely = typeof (em as { getKysely?: unknown }).getKysely === 'function'

  if (runArtifactKeys.length > 0) {
    for (const chunk of chunkValues(runArtifactKeys, KEY_QUERY_CHUNK_SIZE)) {
      const rows = await safeFindWithDecryption(
        em,
        AgentRunArtifact,
        {
          tenantId: scope.tenantId,
          storageKey: { $in: chunk },
          ...(treeArtifactIds.length > 0 ? { id: { $nin: treeArtifactIds } } : {}),
        },
        { fields: ['id', 'storageKey'] },
        decryptScope,
      )
      for (const row of rows) {
        if (row.storageKey) sharedKeys.add(row.storageKey)
      }
    }
  }

  if (traceArtifactKeys.length > 0) {
    const traceArtifactSet = new Set(traceArtifactKeys)
    for (const chunk of chunkValues(traceArtifactKeys, KEY_QUERY_CHUNK_SIZE)) {
      const runs = await safeFindWithDecryption(
        em,
        AgentRun,
        {
          tenantId: scope.tenantId,
          outputArtifactKey: { $in: chunk },
          ...(treeRunIds.length > 0 ? { id: { $nin: treeRunIds } } : {}),
        },
        { fields: ['id', 'outputArtifactKey'] },
        decryptScope,
      )
      for (const row of runs) {
        if (row.outputArtifactKey) sharedKeys.add(row.outputArtifactKey)
      }

      const toolCalls = await safeFindWithDecryption(
        em,
        AgentToolCall,
        {
          tenantId: scope.tenantId,
          $or: [{ requestArtifactKey: { $in: chunk } }, { responseArtifactKey: { $in: chunk } }],
          ...(treeToolCallIds.length > 0 ? { id: { $nin: treeToolCallIds } } : {}),
        },
        { fields: ['id', 'requestArtifactKey', 'responseArtifactKey'] },
        decryptScope,
      )
      for (const row of toolCalls) {
        if (row.requestArtifactKey && traceArtifactSet.has(row.requestArtifactKey)) sharedKeys.add(row.requestArtifactKey)
        if (row.responseArtifactKey && traceArtifactSet.has(row.responseArtifactKey)) sharedKeys.add(row.responseArtifactKey)
      }
    }

    if (hasKysely) {
      const db = em.getKysely<KyselyStorageLookupDb>()
      for (const chunk of chunkValues(traceArtifactKeys, KEY_QUERY_CHUNK_SIZE)) {
        let checkQuery = db
          .selectFrom('agent_guardrail_checks')
          .select(sql<string>`evidence->'rawOutput'->>'key'`.as('key'))
          .where('tenant_id', '=', scope.tenantId)
          .where(sql<string>`evidence->'rawOutput'->>'key'`, 'in', chunk)
        if (treeGuardrailCheckIds.length > 0) {
          checkQuery = checkQuery.where('id', 'not in', treeGuardrailCheckIds)
        }
        const checkRows = await checkQuery.execute()
        for (const row of checkRows) {
          if (row.key) sharedKeys.add(row.key)
        }

        let manifestQuery = db
          .selectFrom('agent_spans')
          .select(sql<string>`attributes->>${MANIFEST_RAW_OUTPUT_KEY_ATTRIBUTE}`.as('key'))
          .where('tenant_id', '=', scope.tenantId)
          .where(sql<string>`attributes->>${MANIFEST_RAW_OUTPUT_KEY_ATTRIBUTE}`, 'in', chunk)
        if (treeSpanIds.length > 0) {
          manifestQuery = manifestQuery.where('id', 'not in', treeSpanIds)
        }
        const manifestRows = await manifestQuery.execute()
        for (const row of manifestRows) {
          if (row.key) sharedKeys.add(row.key)
        }
      }
    } else {
      const checks = await safeFindWithDecryption(
        em,
        AgentGuardrailCheck,
        {
          tenantId: scope.tenantId,
          ...(treeGuardrailCheckIds.length > 0 ? { id: { $nin: treeGuardrailCheckIds } } : {}),
        },
        { fields: ['id', 'evidence'] },
        decryptScope,
      )
      for (const check of checks) {
        const key = readRawOutputKey(check.evidence)
        if (key && traceArtifactSet.has(key)) sharedKeys.add(key)
      }

      const spans = await safeFindWithDecryption(
        em,
        AgentSpan,
        {
          tenantId: scope.tenantId,
          ...(treeSpanIds.length > 0 ? { id: { $nin: treeSpanIds } } : {}),
        },
        { fields: ['id', 'attributes'] },
        decryptScope,
      )
      for (const span of spans) {
        const key = readStringAttribute(span.attributes, MANIFEST_RAW_OUTPUT_KEY_ATTRIBUTE)
        if (key && traceArtifactSet.has(key)) sharedKeys.add(key)
      }
    }
  }

  if (traceContentKeys.length > 0) {
    const traceContentSet = new Set(traceContentKeys)
    for (const chunk of chunkValues(traceContentKeys, KEY_QUERY_CHUNK_SIZE)) {
      const bundles = await safeFindWithDecryption(
        em,
        AgentContextBundle,
        {
          tenantId: scope.tenantId,
          payloadRef: { $in: chunk },
          ...(treeBundleIds.length > 0 ? { id: { $nin: treeBundleIds } } : {}),
        },
        { fields: ['id', 'payloadRef'] },
        decryptScope,
      )
      for (const row of bundles) {
        if (row.payloadRef) sharedKeys.add(row.payloadRef)
      }
    }

    if (hasKysely) {
      const db = em.getKysely<KyselyStorageLookupDb>()
      for (const chunk of chunkValues(traceContentKeys, KEY_QUERY_CHUNK_SIZE)) {
        let spanQuery = db
          .selectFrom('agent_spans')
          .select([
            sql<string | null>`attributes->>${OM_LLM_ATTRIBUTES.contentRequestKey}`.as('requestKey'),
            sql<string | null>`attributes->>${OM_LLM_ATTRIBUTES.contentResponseKey}`.as('responseKey'),
          ])
          .where('tenant_id', '=', scope.tenantId)
          .where('kind', '=', 'llm')
          .where((eb) =>
            eb.or([
              eb(sql<string>`attributes->>${OM_LLM_ATTRIBUTES.contentRequestKey}`, 'in', chunk),
              eb(sql<string>`attributes->>${OM_LLM_ATTRIBUTES.contentResponseKey}`, 'in', chunk),
            ]),
          )
        if (treeSpanIds.length > 0) {
          spanQuery = spanQuery.where('id', 'not in', treeSpanIds)
        }
        const spanRows = await spanQuery.execute()
        for (const row of spanRows) {
          if (row.requestKey && traceContentSet.has(row.requestKey)) sharedKeys.add(row.requestKey)
          if (row.responseKey && traceContentSet.has(row.responseKey)) sharedKeys.add(row.responseKey)
        }
      }
    } else {
      const spans = await safeFindWithDecryption(
        em,
        AgentSpan,
        {
          tenantId: scope.tenantId,
          kind: 'llm',
          ...(treeSpanIds.length > 0 ? { id: { $nin: treeSpanIds } } : {}),
        },
        { fields: ['id', 'attributes'] },
        decryptScope,
      )
      for (const span of spans) {
        const requestKey = readStringAttribute(span.attributes, OM_LLM_ATTRIBUTES.contentRequestKey)
        const responseKey = readStringAttribute(span.attributes, OM_LLM_ATTRIBUTES.contentResponseKey)
        if (requestKey && traceContentSet.has(requestKey)) sharedKeys.add(requestKey)
        if (responseKey && traceContentSet.has(responseKey)) sharedKeys.add(responseKey)
      }
    }
  }

  return sharedKeys
}

/**
 * Builds the owner-scoped, non-enumerating storage cleanup plan for a process tree.
 * Safe for both dry-run previews and durable execution: classifies every referenced
 * object key, checks for surviving DB references outside the tree, and partitions
 * into `eligible` (owned, unshared) and `preserved` (shared/retained/out-of-scope).
 */
export async function planProcessTreeStorageCleanup(
  em: EntityManager,
  scope: PrivacyScope,
  tree: ProcessTreeStorageInput,
): Promise<AgentStorageCleanupPlan> {
  const targets = extractProcessTreeStorageTargets(tree, scope)
  if (targets.length === 0) {
    return { eligible: [], preserved: [] }
  }

  const ownedCandidates: AgentStorageObjectTarget[] = []
  const preserved: PreservedAgentStorageObject[] = []

  for (const target of targets) {
    const classification = classifyAgentStorageKey(
      target.storageKey,
      target.namespace,
      target.tenantId,
      target.organizationId,
    )
    if (classification === 'owned') {
      ownedCandidates.push(target)
    } else {
      preserved.push({ target, reason: classification })
    }
  }

  const sharedKeys = await findSurvivingReferencedKeys(em, scope, tree, ownedCandidates)
  const eligible: AgentStorageObjectTarget[] = []
  for (const target of ownedCandidates) {
    if (sharedKeys.has(target.storageKey)) {
      preserved.push({ target, reason: 'shared_reference' })
    } else {
      eligible.push(target)
    }
  }

  return { eligible, preserved }
}

/**
 * Formats explicit privacy outcomes (`retained` and `tableBreakdown`) for the
 * planned storage deletions and preserved shared/retained keys.
 */
export function buildStorageOutcomeEntries(
  plan: AgentStorageCleanupPlan,
  subject?: PrivacySubject,
): {
  retained: PrivacyRetainedEntry[]
  tableBreakdown: PrivacyEraseTableBreakdown[]
} {
  const eligibleByNamespace = new Map<AgentStorageNamespace, number>()
  const preservedByNamespace = new Map<AgentStorageNamespace, number>()

  for (const target of plan.eligible) {
    eligibleByNamespace.set(target.namespace, (eligibleByNamespace.get(target.namespace) ?? 0) + 1)
  }
  for (const entry of plan.preserved) {
    const ns = entry.target.namespace
    preservedByNamespace.set(ns, (preservedByNamespace.get(ns) ?? 0) + 1)
  }

  const retained: PrivacyRetainedEntry[] = []
  const tableBreakdown: PrivacyEraseTableBreakdown[] = []

  for (const namespace of AGENT_OWNED_STORAGE_NAMESPACES) {
    const eligibleCount = eligibleByNamespace.get(namespace) ?? 0
    if (eligibleCount > 0) {
      tableBreakdown.push({
        table: namespace,
        action: 'delete',
        count: eligibleCount,
      })
    }
    const preservedCount = preservedByNamespace.get(namespace) ?? 0
    if (preservedCount > 0) {
      retained.push({
        table: namespace,
        count: preservedCount,
        reason: 'other_party',
        retainedUntil: null,
        ...(subject ? { subject } : {}),
      })
      tableBreakdown.push({
        table: namespace,
        action: 'retain',
        count: preservedCount,
        reason: 'other_party',
      })
    }
  }

  return { retained, tableBreakdown }
}

/**
 * Erases every eligible owner-scoped object through the module's existing storage
 * services, requiring explicit provider acknowledgement for every object before
 * returning. Preserved objects are never touched. Fails closed on unavailable
 * storage or any unacknowledged delete so DB rows remain intact for retry.
 */
export async function erasePlannedStorageObjects(
  plan: AgentStorageCleanupPlan,
  deps?: AgentStorageEraseDeps,
): Promise<AgentStorageEraseSummary> {
  if (plan.eligible.length === 0) {
    return { acknowledged: 0, eligible: 0, preserved: plan.preserved }
  }

  let acknowledged = 0
  let firstError: unknown = null

  for (const target of plan.eligible) {
    const objectScope = {
      tenantId: target.tenantId,
      organizationId: target.organizationId,
    }
    if (target.channel === 'run_artifact') {
      if (!deps?.artifactStorage?.remove) {
        throw new Error('[internal] agent_artifact_storage_unavailable')
      }
      try {
        await deps.artifactStorage.remove(objectScope, target.storageKey)
        acknowledged += 1
      } catch (error) {
        logger.warn('agent run artifact storage erasure failed', {
          tenantId: target.tenantId,
          organizationId: target.organizationId,
          namespace: target.namespace,
          error: error instanceof Error ? error.message : String(error),
        })
        getTelemetryRuntime()?.reportError(error, {
          module: 'agent_orchestrator',
          code: 'agent_orchestrator.privacy_storage_delete_failed',
          attributes: {
            tenantId: target.tenantId,
            organizationId: target.organizationId ?? undefined,
            namespace: target.namespace,
          },
        })
        firstError ??= error
      }
      continue
    }

    if (!deps?.traceArtifactStorage?.remove) {
      throw new Error('[internal] agent_trace_artifact_storage_unavailable')
    }
    try {
      const outcome = await deps.traceArtifactStorage.remove(objectScope, target.storageKey)
      if (outcome !== 'deleted') {
        throw new Error('[internal] agent_trace_artifact_storage_unavailable')
      }
      acknowledged += 1
    } catch (error) {
      logger.warn('agent trace artifact storage erasure failed', {
        tenantId: target.tenantId,
        organizationId: target.organizationId,
        namespace: target.namespace,
        error: error instanceof Error ? error.message : String(error),
      })
      getTelemetryRuntime()?.reportError(error, {
        module: 'agent_orchestrator',
        code: 'agent_orchestrator.privacy_storage_delete_failed',
        attributes: {
          tenantId: target.tenantId,
          organizationId: target.organizationId ?? undefined,
          namespace: target.namespace,
        },
      })
      if (
        error instanceof Error
        && error.message === '[internal] agent_trace_artifact_storage_unavailable'
      ) {
        throw error
      }
      firstError ??= error
    }
  }

  if (firstError !== null) {
    throw firstError
  }
  if (acknowledged !== plan.eligible.length) {
    throw new Error('[internal] agent_storage_erasure_incomplete')
  }

  return {
    acknowledged,
    eligible: plan.eligible.length,
    preserved: plan.preserved,
  }
}
