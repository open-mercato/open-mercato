import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type {
  PrivacyCountResult,
  PrivacyEraseBlocker,
  PrivacyEraseOptions,
  PrivacyEraseReceiptTransaction,
  PrivacyEraseResult,
  PrivacyEraseTableBreakdown,
  PrivacyExportResult,
  PrivacyHandler,
  PrivacyRecordRef,
  PrivacyRequest,
  PrivacyRetainedEntry,
  PrivacyScope,
} from '@open-mercato/shared/modules/privacy'
import {
  AgentContextBundle,
  AgentCorrection,
  AgentDefinition,
  AgentDelegationGrant,
  AgentEvalCase,
  AgentEvalCaseRun,
  AgentEvalResult,
  AgentEvalSetSnapshot,
  AgentGuardrailCheck,
  AgentPrincipal,
  AgentProposal,
  AgentRun,
  AgentRunArtifact,
  AgentRunReview,
  AgentSpan,
  AgentToolCall,
  ProcessInstance,
  type ProcessInstanceStatus,
} from '../data/entities'
import { evictEvalSetManifests } from './eval/evalReplayService'

import {
  buildStorageOutcomeEntries,
  erasePlannedStorageObjects,
  planProcessTreeStorageCleanup,
  type ArtifactStorageRemover,
  type TraceArtifactStorageRemover,
} from './privacyStorage'

export type { ArtifactStorageRemover, TraceArtifactStorageRemover } from './privacyStorage'

const TERMINAL_PROCESS_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled'])
const TERMINAL_PROCESS_STATUS_LIST: ProcessInstanceStatus[] = ['completed', 'failed', 'cancelled']

export type WorkflowTerminalDeleter = {
  deleteTerminalInstance(scope: PrivacyScope, instanceId: string): Promise<{ touched: PrivacyRecordRef[] }>
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function scopeWhere(scope: PrivacyScope): Record<string, unknown> {
  return {
    tenantId: scope.tenantId,
    ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
  }
}

export type ProcessTreeData = {
  processes: ProcessInstance[]
  runs: AgentRun[]
  spans: AgentSpan[]
  toolCalls: AgentToolCall[]
  contextBundles: AgentContextBundle[]
  guardrailChecks: AgentGuardrailCheck[]
  proposals: AgentProposal[]
  corrections: AgentCorrection[]
  reviews: AgentRunReview[]
  artifacts: AgentRunArtifact[]
  evalCaseRuns: AgentEvalCaseRun[]
  evalResults: AgentEvalResult[]
  evalCases: AgentEvalCase[]
  evalSetSnapshots: AgentEvalSetSnapshot[]
}

export async function loadProcessTree(
  em: EntityManager,
  scope: PrivacyScope,
  processes: ProcessInstance[],
  options: { includeEvalSetSnapshots?: boolean } = {},
): Promise<ProcessTreeData> {
  if (processes.length === 0) {
    return {
      processes: [],
      runs: [],
      spans: [],
      toolCalls: [],
      contextBundles: [],
      guardrailChecks: [],
      proposals: [],
      corrections: [],
      reviews: [],
      artifacts: [],
      evalCaseRuns: [],
      evalResults: [],
      evalCases: [],
      evalSetSnapshots: [],
    }
  }

  const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
  const wfIds = Array.from(
    new Set(
      processes
        .map((process) => process.workflowInstanceId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    ),
  )

  const runsById = new Map<string, AgentRun>()
  if (wfIds.length > 0) {
    const initialRuns = await findWithDecryption(
      em,
      AgentRun,
      { ...scopeWhere(scope), workflowInstanceId: { $in: wfIds } },
      { orderBy: { createdAt: 'asc' } },
      decryptScope,
    )
    for (const run of initialRuns) runsById.set(run.id, run)
  }

  // Expand delegated child runs transitively via parentRunId
  let frontier = Array.from(runsById.keys())
  while (frontier.length > 0) {
    const children = await findWithDecryption(
      em,
      AgentRun,
      { ...scopeWhere(scope), parentRunId: { $in: frontier } },
      { orderBy: { createdAt: 'asc' } },
      decryptScope,
    )
    const nextFrontier: string[] = []
    for (const child of children) {
      if (!runsById.has(child.id)) {
        runsById.set(child.id, child)
        nextFrontier.push(child.id)
      }
    }
    frontier = nextFrontier
  }

  const runs = Array.from(runsById.values())
  const runIds = runs.map((row) => row.id)

  const [
    spans,
    toolCalls,
    contextBundles,
    guardrailChecks,
    proposals,
    corrections,
    reviews,
    artifacts,
    evalCaseRuns,
    evalResults,
  ] = runIds.length > 0
    ? await Promise.all([
        findWithDecryption(em, AgentSpan, { ...scopeWhere(scope), agentRunId: { $in: runIds } }, undefined, decryptScope),
        findWithDecryption(em, AgentToolCall, { ...scopeWhere(scope), agentRunId: { $in: runIds } }, undefined, decryptScope),
        findWithDecryption(em, AgentContextBundle, { ...scopeWhere(scope), agentRunId: { $in: runIds } }, undefined, decryptScope),
        findWithDecryption(em, AgentGuardrailCheck, { ...scopeWhere(scope), agentRunId: { $in: runIds } }, undefined, decryptScope),
        findWithDecryption(em, AgentProposal, { ...scopeWhere(scope), runId: { $in: runIds } }, undefined, decryptScope),
        findWithDecryption(em, AgentCorrection, { ...scopeWhere(scope), agentRunId: { $in: runIds } }, undefined, decryptScope),
        findWithDecryption(em, AgentRunReview, { ...scopeWhere(scope), agentRunId: { $in: runIds } }, undefined, decryptScope),
        findWithDecryption(em, AgentRunArtifact, { ...scopeWhere(scope), runId: { $in: runIds } }, undefined, decryptScope),
        findWithDecryption(em, AgentEvalCaseRun, { ...scopeWhere(scope), agentRunId: { $in: runIds } }, undefined, decryptScope),
        findWithDecryption(em, AgentEvalResult, { ...scopeWhere(scope), agentRunId: { $in: runIds } }, undefined, decryptScope),
      ])
    : [[], [], [], [], [], [], [], [], [], []]

  const sourceIds = [...runIds, ...corrections.map((correction) => correction.id)]
  const evalCases =
    sourceIds.length > 0
      ? await findWithDecryption(
          em,
          AgentEvalCase,
          { ...scopeWhere(scope), sourceId: { $in: sourceIds } },
          undefined,
          decryptScope,
        )
      : []

  const evalSetSnapshots = options.includeEvalSetSnapshots
    ? await loadSnapshotsFreezingCases(em, scope, evalCases)
    : []

  return {
    processes,
    runs,
    spans,
    toolCalls,
    contextBundles,
    guardrailChecks,
    proposals,
    corrections,
    reviews,
    artifacts,
    evalCaseRuns,
    evalResults,
    evalCases,
    evalSetSnapshots,
  }
}

/**
 * Frozen eval-set manifests copy the input and expected output of every case they
 * contain, so erasing a case must also erase each snapshot that froze it. A suite run
 * pinned to an erased snapshot then reports `eval_set_unresolved` instead of replaying
 * the erased content. Only erasure and retention load them: `case_ids` is plain, so
 * the lookup decrypts nothing.
 */
async function loadSnapshotsFreezingCases(
  em: EntityManager,
  scope: PrivacyScope,
  evalCases: AgentEvalCase[],
): Promise<AgentEvalSetSnapshot[]> {
  if (evalCases.length === 0) return []
  return findWithDecryption(
    em,
    AgentEvalSetSnapshot,
    { ...scopeWhere(scope), caseIds: { $overlap: evalCases.map((evalCase) => evalCase.id) } },
    { fields: ['id', 'tenantId', 'organizationId'] },
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
}

export async function deleteProcessTree(
  tx: EntityManager,
  scope: PrivacyScope,
  tree: ProcessTreeData,
  deps?: {
    workflowPrivacyService?: WorkflowTerminalDeleter | null
  },
): Promise<PrivacyRecordRef[]> {
  const removeIds = async <T extends { id: string }>(entity: new () => T, rows: T[]) => {
    if (rows.length === 0) return
    await tx.nativeDelete(entity, { ...scopeWhere(scope), id: { $in: rows.map((row) => row.id) } })
  }

  await removeIds(AgentEvalResult, tree.evalResults)
  await removeIds(AgentEvalCaseRun, tree.evalCaseRuns)
  await removeIds(AgentEvalCase, tree.evalCases)
  await removeIds(AgentEvalSetSnapshot, tree.evalSetSnapshots)
  evictEvalSetManifests(tree.evalSetSnapshots)
  await removeIds(AgentRunArtifact, tree.artifacts)
  await removeIds(AgentRunReview, tree.reviews)
  await removeIds(AgentCorrection, tree.corrections)
  await removeIds(AgentGuardrailCheck, tree.guardrailChecks)
  await removeIds(AgentContextBundle, tree.contextBundles)
  await removeIds(AgentProposal, tree.proposals)
  await removeIds(AgentToolCall, tree.toolCalls)
  await removeIds(AgentSpan, tree.spans)
  await removeIds(AgentRun, tree.runs)
  await removeIds(ProcessInstance, tree.processes)

  const workflowRefs: PrivacyRecordRef[] = []
  if (deps?.workflowPrivacyService) {
    for (const process of tree.processes) {
      if (process.workflowInstanceId) {
        const removal = await deps.workflowPrivacyService.deleteTerminalInstance(
          { tenantId: process.tenantId, organizationId: process.organizationId },
          process.workflowInstanceId,
        )
        workflowRefs.push(...removal.touched)
      }
    }
  }

  return workflowRefs
}

async function prepareArtifactCleanup(
  tx: EntityManager,
  scope: PrivacyScope,
  artifacts: AgentRunArtifact[],
): Promise<void> {
  if (artifacts.length === 0) return
  await tx.nativeUpdate(AgentRunArtifact, {
    ...scopeWhere(scope),
    id: { $in: artifacts.map((artifact) => artifact.id) },
    deletedAt: null,
  }, { deletedAt: new Date() })
}

function emptyEraseResult(): PrivacyEraseResult {
  return {
    deleted: 0,
    anonymized: 0,
    retained: [],
    touched: [],
    deletedRefs: [],
    anonymizedRefs: [],
    filesToDelete: [],
    blockers: [],
    tableBreakdown: [],
  }
}

export function createAgentOrchestratorPrivacyHandler(
  em: EntityManager,
  deps?: {
    workflowPrivacyService?: WorkflowTerminalDeleter | null
    artifactStorage?: ArtifactStorageRemover | null
    traceArtifactStorage?: TraceArtifactStorageRemover | null
    cache?: CacheStrategy | null
  },
): PrivacyHandler {
  const invalidateProcessExecutionCache = async (
    scope: PrivacyScope,
    processes: readonly ProcessInstance[],
    reason: string,
  ): Promise<void> => {
    const cache = deps?.cache ?? null
    if (!cache || processes.length === 0) return
    for (const proc of processes) {
      await invalidateCrudCache(
        { resolve: () => cache } as never,
        'process.instance',
        {
          id: proc.id,
          organizationId: proc.organizationId ?? scope.organizationId ?? null,
          tenantId: scope.tenantId,
        },
        scope.tenantId,
        reason,
        ['agent_orchestrator.process_instance', 'agent_orchestrator.execution'],
      ).catch((error: unknown) => {
        getTelemetryRuntime()?.reportError(error, {
          module: 'agent_orchestrator',
          code: 'agent_orchestrator.privacy_cache_invalidation_failed',
        })
      })
    }
  }
  const findProcessesForSubject = async (request: PrivacyRequest): Promise<ProcessInstance[]> => {
    if (!request.subject || request.subject.kind !== 'customers:person' || !request.scope.tenantId) {
      return []
    }
    const id = request.subject.id
    return findWithDecryption(
      em,
      ProcessInstance,
      {
        ...scopeWhere(request.scope),
        $or: [{ sourceEntityId: id }, { subjectId: id }],
      },
      { orderBy: { createdAt: 'asc' } },
      { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId },
    )
  }

  return {
    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const processes = await findProcessesForSubject(request)
      if (processes.length === 0) return { sections: [], files: 0 }
      const tree = await loadProcessTree(em, request.scope, processes)
      const sections = [
        ...(tree.processes.length > 0 ? [{ key: 'process_instances', records: tree.processes.length }] : []),
        ...(tree.runs.length > 0 ? [{ key: 'agent_runs', records: tree.runs.length }] : []),
        ...(tree.proposals.length > 0 ? [{ key: 'agent_proposals', records: tree.proposals.length }] : []),
        ...(tree.corrections.length > 0 ? [{ key: 'agent_corrections', records: tree.corrections.length }] : []),
        ...(tree.reviews.length > 0 ? [{ key: 'agent_run_reviews', records: tree.reviews.length }] : []),
      ]
      return { sections, files: tree.artifacts.length }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const processes = await findProcessesForSubject(request)
      if (processes.length === 0) return { sections: [] }
      const tree = await loadProcessTree(em, request.scope, processes)
      const sections: PrivacyExportResult['sections'] = [
        {
          key: 'process_instances',
          records: tree.processes.map((proc) => ({
            id: proc.id,
            status: proc.status,
            sourceEntityType: proc.sourceEntityType ?? null,
            sourceEntityId: proc.sourceEntityId ?? null,
            subjectType: proc.subjectType ?? null,
            subjectId: proc.subjectId ?? null,
            subjectLabel: proc.subjectLabel ?? null,
            subjectTitle: proc.subjectTitle ?? null,
            input: proc.input ?? null,
            outcomeType: proc.outcomeType ?? null,
            outcomeLabel: proc.outcomeLabel ?? null,
            openedAt: toIso(proc.openedAt),
            completedAt: toIso(proc.completedAt),
          })),
        },
      ]
      if (tree.runs.length > 0) {
        sections.push({
          key: 'agent_runs',
          records: tree.runs.map((run) => ({
            id: run.id,
            agentId: run.agentId,
            status: run.status,
            input: run.input ?? null,
            inputAttachments: run.inputAttachments ?? null,
            output: run.output ?? null,
            createdAt: toIso(run.createdAt),
            completedAt: toIso(run.completedAt),
          })),
        })
      }
      if (tree.proposals.length > 0) {
        sections.push({
          key: 'agent_proposals',
          records: tree.proposals.map((proposal) => ({
            id: proposal.id,
            runId: proposal.runId,
            agentId: proposal.agentId,
            disposition: proposal.disposition,
            payload: proposal.payload ?? null,
            createdAt: toIso(proposal.createdAt),
          })),
        })
      }
      if (tree.corrections.length > 0) {
        sections.push({
          key: 'agent_corrections',
          records: tree.corrections.map((correction) => ({
            id: correction.id,
            proposalId: correction.proposalId,
            action: correction.action,
            reason: correction.reason,
            createdAt: toIso(correction.createdAt),
          })),
        })
      }
      if (tree.reviews.length > 0) {
        sections.push({
          key: 'agent_run_reviews',
          records: tree.reviews.map((review) => ({
            id: review.id,
            agentRunId: review.agentRunId,
            disposition: review.disposition,
            note: review.note ?? null,
            reviewedBy: review.reviewedBy,
            reviewedAt: toIso(review.reviewedAt),
            createdAt: toIso(review.createdAt),
          })),
        })
      }
      return { sections }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const withReceipt: PrivacyEraseReceiptTransaction | undefined = opts.dryRun ? undefined : opts.execution?.withReceipt
      const processes = await findProcessesForSubject(request)
      if (processes.length === 0 || !request.subject) {
        return withReceipt && request.subject?.kind === 'customers:person'
          ? withReceipt('erase', async () => emptyEraseResult())
          : emptyEraseResult()
      }

      const activeProcesses = processes.filter((process) => !TERMINAL_PROCESS_STATUSES.has(process.status))
      const terminalProcesses = processes.filter((process) => TERMINAL_PROCESS_STATUSES.has(process.status))

      const retained: PrivacyRetainedEntry[] = []
      const blockers: PrivacyEraseBlocker[] = []
      if (activeProcesses.length > 0) {
        retained.push({
          table: 'process_instances',
          count: activeProcesses.length,
          reason: 'open_case',
          retainedUntil: null,
          subject: request.subject,
        })
        blockers.push({
          table: 'process_instances',
          count: activeProcesses.length,
          reason: 'open_case',
          subject: request.subject,
          retainedUntil: null,
          canFallbackAnonymize: false,
        })
      }

      const tree = await loadProcessTree(em, request.scope, terminalProcesses, { includeEvalSetSnapshots: true })
      const deletedRefs: PrivacyRecordRef[] = [
        ...tree.processes.map((row) => ({ entityType: 'agent_orchestrator:process_instance', recordId: row.id, organizationId: row.organizationId ?? null })),
        ...tree.runs.map((row) => ({ entityType: 'agent_orchestrator:agent_run', recordId: row.id, organizationId: row.organizationId ?? null })),
        ...tree.spans.map((row) => ({ entityType: 'agent_orchestrator:agent_span', recordId: row.id, organizationId: row.organizationId ?? null })),
        ...tree.toolCalls.map((row) => ({ entityType: 'agent_orchestrator:agent_tool_call', recordId: row.id, organizationId: row.organizationId ?? null })),
        ...tree.contextBundles.map((row) => ({ entityType: 'agent_orchestrator:agent_context_bundle', recordId: row.id, organizationId: row.organizationId ?? null })),
        ...tree.guardrailChecks.map((row) => ({ entityType: 'agent_orchestrator:agent_guardrail_check', recordId: row.id, organizationId: row.organizationId ?? null })),
        ...tree.proposals.map((row) => ({ entityType: 'agent_orchestrator:agent_proposal', recordId: row.id, organizationId: row.organizationId ?? null })),
        ...tree.corrections.map((row) => ({ entityType: 'agent_orchestrator:agent_correction', recordId: row.id, organizationId: row.organizationId ?? null })),
        ...tree.reviews.map((row) => ({ entityType: 'agent_orchestrator:agent_run_review', recordId: row.id, organizationId: row.organizationId ?? null })),
        ...tree.artifacts.map((row) => ({ entityType: 'agent_orchestrator:agent_run_artifact', recordId: row.id, organizationId: row.organizationId ?? null })),
        ...tree.evalCases.map((row) => ({ entityType: 'agent_orchestrator:agent_eval_case', recordId: row.id, organizationId: row.organizationId ?? null })),
        ...tree.evalCaseRuns.map((row) => ({ entityType: 'agent_orchestrator:agent_eval_case_run', recordId: row.id, organizationId: row.organizationId ?? null })),
        ...tree.evalResults.map((row) => ({ entityType: 'agent_orchestrator:agent_eval_result', recordId: row.id, organizationId: row.organizationId ?? null })),
        ...tree.evalSetSnapshots.map((row) => ({ entityType: 'agent_orchestrator:agent_eval_set_snapshot', recordId: row.id, organizationId: row.organizationId ?? null })),
      ]

      const filesToDelete = tree.artifacts
        .map((artifact) => artifact.promotedAttachmentId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)

      const tableBreakdown: PrivacyEraseTableBreakdown[] = [
        ...(activeProcesses.length > 0
          ? [{ table: 'process_instances', action: 'blocked' as const, count: activeProcesses.length, reason: 'open_case' as const }]
          : []),
        ...(tree.processes.length > 0 ? [{ table: 'process_instances', action: 'delete' as const, count: tree.processes.length }] : []),
        ...(tree.runs.length > 0 ? [{ table: 'agent_runs', action: 'delete' as const, count: tree.runs.length }] : []),
        ...(tree.spans.length > 0 ? [{ table: 'agent_spans', action: 'delete' as const, count: tree.spans.length }] : []),
        ...(tree.toolCalls.length > 0 ? [{ table: 'agent_tool_calls', action: 'delete' as const, count: tree.toolCalls.length }] : []),
        ...(tree.contextBundles.length > 0 ? [{ table: 'agent_context_bundles', action: 'delete' as const, count: tree.contextBundles.length }] : []),
        ...(tree.guardrailChecks.length > 0 ? [{ table: 'agent_guardrail_checks', action: 'delete' as const, count: tree.guardrailChecks.length }] : []),
        ...(tree.proposals.length > 0 ? [{ table: 'agent_proposals', action: 'delete' as const, count: tree.proposals.length }] : []),
        ...(tree.corrections.length > 0 ? [{ table: 'agent_corrections', action: 'delete' as const, count: tree.corrections.length }] : []),
        ...(tree.reviews.length > 0 ? [{ table: 'agent_run_reviews', action: 'delete' as const, count: tree.reviews.length }] : []),
        ...(tree.artifacts.length > 0 ? [{ table: 'agent_run_artifacts', action: 'delete' as const, count: tree.artifacts.length }] : []),
      ]

      const storagePlan =
        blockers.length === 0 && deletedRefs.length > 0
          ? await planProcessTreeStorageCleanup(em, request.scope, tree)
          : { eligible: [], preserved: [] }
      if (blockers.length === 0 && deletedRefs.length > 0) {
        const storageOutcomes = buildStorageOutcomeEntries(storagePlan, request.subject)
        retained.push(...storageOutcomes.retained)
        tableBreakdown.push(...storageOutcomes.tableBreakdown)
      }

      if (opts.dryRun || blockers.length > 0 || deletedRefs.length === 0) {
        return {
          deleted: blockers.length > 0 ? 0 : deletedRefs.length,
          anonymized: 0,
          retained,
          touched: blockers.length > 0 ? [] : deletedRefs,
          deletedRefs: blockers.length > 0 ? [] : deletedRefs,
          anonymizedRefs: [],
          filesToDelete: blockers.length > 0 ? [] : filesToDelete,
          blockers,
          tableBreakdown,
        }
      }

      const mutate = async (tx: EntityManager): Promise<PrivacyEraseResult> => {
        const workflowRefs = await deleteProcessTree(tx, request.scope, tree, deps)
        const committedRefs = [...deletedRefs, ...workflowRefs]
        return {
          deleted: committedRefs.length,
          anonymized: 0,
          retained,
          touched: committedRefs,
          deletedRefs: committedRefs,
          anonymizedRefs: [],
          filesToDelete,
          blockers: [],
          tableBreakdown,
        }
      }

      if (storagePlan.eligible.length > 0) {
        const prepare = async (tx: EntityManager): Promise<PrivacyEraseResult> => {
          await prepareArtifactCleanup(tx, request.scope, tree.artifacts)
          return { ...emptyEraseResult(), pending: { cursor: 'agent_storage_cleanup' } }
        }
        const prepared = withReceipt
          ? await withReceipt('erase', prepare)
          : await em.fork().transactional(prepare)
        if (!prepared.pending) return prepared
        await erasePlannedStorageObjects(storagePlan, deps)
      }
      const result = withReceipt ? await withReceipt('erase', mutate) : await em.fork().transactional(mutate)
      if (!result.blockers?.length) {
        await invalidateProcessExecutionCache(request.scope, tree.processes, 'privacy_erase')
      }
      return result
    },

    async pruneExpired(scope, olderThan, opts) {
      const expired = await findWithDecryption(
        em,
        ProcessInstance,
        {
          ...scopeWhere(scope),
          status: { $in: TERMINAL_PROCESS_STATUS_LIST },
          completedAt: { $lt: olderThan },
        } as FilterQuery<ProcessInstance>,
        { orderBy: { completedAt: 'asc' }, limit: opts.limit },
        { tenantId: scope.tenantId, organizationId: scope.organizationId },
      )
      if (expired.length === 0) {
        return { deleted: 0, anonymized: 0, done: true }
      }
      const tree = await loadProcessTree(em, scope, expired, { includeEvalSetSnapshots: true })
      const count =
        tree.processes.length +
        tree.runs.length +
        tree.spans.length +
        tree.toolCalls.length +
        tree.contextBundles.length +
        tree.guardrailChecks.length +
        tree.proposals.length +
        tree.corrections.length +
        tree.reviews.length +
        tree.artifacts.length +
        tree.evalCases.length +
        tree.evalCaseRuns.length +
        tree.evalResults.length +
        tree.evalSetSnapshots.length
      if (!opts.dryRun) {
        const storagePlan = await planProcessTreeStorageCleanup(em, scope, tree)
        if (storagePlan.eligible.length > 0) {
          if (tree.artifacts.length > 0) {
            await em.fork().transactional((tx) => prepareArtifactCleanup(tx, scope, tree.artifacts))
          }
          await erasePlannedStorageObjects(storagePlan, deps)
        }
        await em.fork().transactional(async (tx) => {
          await deleteProcessTree(tx, scope, tree, deps)
        })
        await invalidateProcessExecutionCache(scope, tree.processes, 'privacy_prune')
      }
      return {
        deleted: count,
        anonymized: 0,
        done: expired.length < opts.limit,
      }
    },
  }
}

export function createAgentDelegationsPrivacyHandler(em: EntityManager): PrivacyHandler {
  const loadRows = async (request: PrivacyRequest) => {
    if (!request.subject || request.subject.kind !== 'auth:user' || !request.scope.tenantId) return null
    const userId = request.subject.id
    const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }
    const [principals, grants] = await Promise.all([
      findWithDecryption(
        em,
        AgentPrincipal,
        { ...scopeWhere(request.scope), userId, deletedAt: null },
        undefined,
        decryptScope,
      ),
      findWithDecryption(
        em,
        AgentDelegationGrant,
        { ...scopeWhere(request.scope), delegatorUserId: userId },
        { orderBy: { createdAt: 'asc' } },
        decryptScope,
      ),
    ])
    return { principals, grants }
  }

  return {
    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const data = await loadRows(request)
      if (!data) return { sections: [], files: 0 }
      return {
        sections: data.grants.length > 0 ? [{ key: 'agent_delegation_grants', records: data.grants.length }] : [],
        files: 0,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const data = await loadRows(request)
      if (!data || data.grants.length === 0) return { sections: [] }
      return {
        sections: [
          {
            key: 'agent_delegation_grants',
            records: data.grants.map((grant) => ({
              id: grant.id,
              agentPrincipalId: grant.agentPrincipalId,
              scopes: grant.scopes,
              expiresAt: toIso(grant.expiresAt),
              revokedAt: toIso(grant.revokedAt),
              createdAt: toIso(grant.createdAt),
            })),
          },
        ],
      }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const data = await loadRows(request)
      if (!data || !request.subject) {
        return {
          deleted: 0,
          anonymized: 0,
          retained: [],
          touched: [],
          deletedRefs: [],
          anonymizedRefs: [],
          filesToDelete: [],
          blockers: [],
          tableBreakdown: [],
        }
      }

      if (data.principals.length > 0) {
        return {
          deleted: 0,
          anonymized: 0,
          retained: [],
          touched: [],
          deletedRefs: [],
          anonymizedRefs: [],
          filesToDelete: [],
          blockers: [
            {
              table: 'agent_principals',
              count: data.principals.length,
              reason: 'protected_principal',
              subject: request.subject,
              retainedUntil: null,
              canFallbackAnonymize: false,
              detailKey: 'data_exit.erasure.blockers.protectedPrincipal',
            },
          ],
          tableBreakdown: [
            {
              table: 'agent_principals',
              action: 'blocked',
              count: data.principals.length,
              reason: 'protected_principal',
            },
          ],
        }
      }

      const deletedRefs: PrivacyRecordRef[] = data.grants.map((grant) => ({
        entityType: 'agent_orchestrator:agent_delegation_grant',
        recordId: grant.id,
        organizationId: grant.organizationId ?? null,
      }))
      const tableBreakdown: PrivacyEraseTableBreakdown[] =
        data.grants.length > 0
          ? [{ table: 'agent_delegation_grants', action: 'delete', count: data.grants.length }]
          : []

      const result: PrivacyEraseResult = {
        deleted: deletedRefs.length,
        anonymized: 0,
        retained: [],
        touched: deletedRefs,
        deletedRefs,
        anonymizedRefs: [],
        filesToDelete: [],
        blockers: [],
        tableBreakdown,
      }
      if (opts.dryRun) return result

      const mutate = async (tx: EntityManager): Promise<PrivacyEraseResult> => {
        if (deletedRefs.length === 0) return result
        await tx.nativeDelete(AgentDelegationGrant, {
          ...scopeWhere(request.scope),
          id: { $in: data.grants.map((grant) => grant.id) },
        })
        return result
      }

      if (opts.execution?.withReceipt) {
        return opts.execution.withReceipt('erase', mutate)
      }
      if (deletedRefs.length === 0) return result
      return em.fork().transactional(mutate)
    },
  }
}

export function createAgentDefinitionsPrivacyHandler(em: EntityManager): PrivacyHandler {
  const loadRows = async (request: PrivacyRequest): Promise<AgentDefinition[]> => {
    if (!request.subject || request.subject.kind !== 'auth:user' || !request.scope.tenantId) {
      return []
    }
    const userId = request.subject.id
    return findWithDecryption(
      em,
      AgentDefinition,
      {
        ...scopeWhere(request.scope),
        $or: [{ createdByUserId: userId }, { publishedByUserId: userId }],
      },
      { orderBy: { createdAt: 'asc' } },
      { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId },
    )
  }

  return {
    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const rows = await loadRows(request)
      return {
        sections: rows.length > 0 ? [{ key: 'agent_definitions', records: rows.length }] : [],
        files: 0,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const rows = await loadRows(request)
      if (rows.length === 0) return { sections: [] }
      return {
        sections: [
          {
            key: 'agent_definitions',
            records: rows.map((row) => ({
              id: row.id,
              agentId: row.agentId,
              slug: row.slug,
              version: row.version,
              lifecycle: row.lifecycle,
              label: row.label,
              createdByUserId: row.createdByUserId ?? null,
              publishedByUserId: row.publishedByUserId ?? null,
              publishedAt: toIso(row.publishedAt),
              createdAt: toIso(row.createdAt),
              updatedAt: toIso(row.updatedAt),
            })),
          },
        ],
      }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const rows = await loadRows(request)
      if (rows.length === 0 || !request.subject) {
        return emptyEraseResult()
      }

      const userId = request.subject.id
      const anonymizedRefs: PrivacyRecordRef[] = rows.map((row) => ({
        entityType: 'agent_orchestrator:agent_definition',
        recordId: row.id,
        organizationId: row.organizationId ?? null,
      }))
      const tableBreakdown: PrivacyEraseTableBreakdown[] = [
        { table: 'agent_definitions', action: 'anonymize', count: rows.length },
      ]

      const result: PrivacyEraseResult = {
        deleted: 0,
        anonymized: anonymizedRefs.length,
        retained: [],
        touched: anonymizedRefs,
        deletedRefs: [],
        anonymizedRefs,
        filesToDelete: [],
        blockers: [],
        tableBreakdown,
      }
      if (opts.dryRun) return result

      const mutate = async (tx: EntityManager): Promise<PrivacyEraseResult> => {
        const ids = rows.map((row) => row.id)
        await tx.nativeUpdate(
          AgentDefinition,
          { ...scopeWhere(request.scope), id: { $in: ids }, createdByUserId: userId },
          { createdByUserId: null },
        )
        await tx.nativeUpdate(
          AgentDefinition,
          { ...scopeWhere(request.scope), id: { $in: ids }, publishedByUserId: userId },
          { publishedByUserId: null },
        )
        return result
      }

      if (opts.execution?.withReceipt) {
        return opts.execution.withReceipt('erase', mutate)
      }
      return em.fork().transactional(mutate)
    },
  }
}
