/**
 * The one rule for who may read what a run worked with.
 *
 * An agent's tools run with the rights of whoever started the run, so the run's
 * content (input, output, tool payloads, evidence, files, error text) can hold
 * records another reader of the trace may not open. Content is therefore shown
 * only to the caller who started the run and to holders of
 * `agent_orchestrator.trace.view_content` in the run's organization. Everyone
 * else who may open the surface keeps the metadata: agent, status, timing,
 * tokens, cost, tool names.
 *
 * Every surface that returns run data decides through this file and blanks
 * fields through `runContentRedaction.ts`, so a new surface cannot invent a
 * weaker rule of its own.
 */

import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import {
  AgentCorrection,
  AgentEvalCase,
  AgentEvalCaseRun,
  AgentEvalSetSnapshot,
  AgentEvalSuiteRun,
  AgentRun,
} from '../../data/entities'
import { TRACE_VIEW_CONTENT_FEATURE } from '../trace/contentArtifactAccess'
import { loadInvokerAcl } from './agentInvokeAccess'
import { invokerFromAuth } from './invokeDenial'

type Auth = Exclude<AuthContext, null>

/** Holders decide on proposals, so they read what they decide on even when somebody else started the run. */
export const PROPOSAL_REVIEW_FEATURE = 'agent_orchestrator.proposals.dispose'

/** Machine code of every refusal caused by this rule. Clients render their own text for it. */
export const RUN_CONTENT_FORBIDDEN_CODE = 'run_content_forbidden' as const

export function runContentForbiddenBody(): { error: string; code: typeof RUN_CONTENT_FORBIDDEN_CODE } {
  return { error: 'You may not view the content of this agent run', code: RUN_CONTENT_FORBIDDEN_CODE }
}

export class RunContentForbiddenError extends CrudHttpError {
  constructor() {
    super(403, runContentForbiddenBody())
    this.name = 'RunContentForbiddenError'
  }
}

/** The server-stamped columns of `agent_runs` the rule reads; none of them comes from a request body. */
export const RUN_OWNERSHIP_FIELDS = [
  'id',
  'organizationId',
  'source',
  'parentRunId',
  'invokerKind',
  'invokerUserId',
  'invokerApiKeyId',
] as const

export type RunOwnershipFacts = {
  id: string
  organizationId: string | null
  source: string | null
  parentRunId: string | null
  invokerKind: string | null
  invokerUserId: string | null
  invokerApiKeyId: string | null
}

function readText(record: Record<string, unknown>, snakeKey: string, camelKey: string): string | null {
  const value = record[snakeKey] ?? record[camelKey]
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** Reads the ownership facts of a run entity or of a list row (snake_case columns). */
export function readRunOwnershipFacts(run: object): RunOwnershipFacts {
  const record = run as Record<string, unknown>
  return {
    id: readText(record, 'id', 'id') ?? '',
    organizationId: readText(record, 'organization_id', 'organizationId'),
    source: readText(record, 'source', 'source'),
    parentRunId: readText(record, 'parent_run_id', 'parentRunId'),
    invokerKind: readText(record, 'invoker_kind', 'invokerKind'),
    invokerUserId: readText(record, 'invoker_user_id', 'invokerUserId'),
    invokerApiKeyId: readText(record, 'invoker_api_key_id', 'invokerApiKeyId'),
  }
}

export type RunContentViewer = {
  readonly tenantId: string
  /** Holds `trace.view_content` in the organization (wildcards and superadmin included). Fails closed. */
  holdsContentFeature(organizationId: string | null): Promise<boolean>
  /** Holds `proposals.dispose` in the organization. Fails closed. */
  mayReviewProposals(organizationId: string | null): Promise<boolean>
  /** The signed-in user, or null for an API key. */
  readonly userId: string | null
  /** The subject a manual start records: the user, or the API key itself. */
  readonly subject: string
  isStarterOf(run: RunOwnershipFacts): boolean
}

/**
 * A person is the starter when the run was stamped with their own user id, either
 * directly or as the acting user of the workflow that ran it. An API key is the
 * starter only of its own runs: the key's owner may hold more or fewer rights than
 * the key, so owning the key is not enough. Agent tokens, ingested traces and
 * schedules have no human starter.
 */
export function createRunContentViewer(container: AwilixContainer, auth: Auth, tenantId: string): RunContentViewer {
  const invoker = invokerFromAuth(auth)
  const isApiKey = auth.isApiKey === true
  const aclByOrganization = new Map<string, ReturnType<typeof loadInvokerAcl>>()
  const holds = async (feature: string, organizationId: string | null): Promise<boolean> => {
    const cacheKey = organizationId ?? ''
    const pending = aclByOrganization.get(cacheKey) ?? loadInvokerAcl(container, invoker, { tenantId, organizationId })
    aclByOrganization.set(cacheKey, pending)
    const acl = await pending
    return authorizeFeatures([feature], { grantedFeatures: acl.features, unrestricted: acl.isSuperAdmin })
  }
  return {
    tenantId,
    userId: !isApiKey && invoker.kind === 'user' ? invoker.userId : null,
    subject: auth.sub,
    holdsContentFeature: (organizationId) => holds(TRACE_VIEW_CONTENT_FEATURE, organizationId),
    mayReviewProposals: (organizationId) => holds(PROPOSAL_REVIEW_FEATURE, organizationId),
    isStarterOf(run) {
      if (invoker.kind === 'api_key') {
        return run.invokerKind === 'api_key' && run.invokerApiKeyId === invoker.apiKeyId
      }
      if (isApiKey || invoker.kind !== 'user') return false
      return (run.invokerKind === 'user' || run.invokerKind === 'workflow') && run.invokerUserId === invoker.userId
    },
  }
}

function uniqueStrings(values: readonly (string | null | undefined)[]): string[] {
  return Array.from(new Set(values.filter((value): value is string => typeof value === 'string' && value.length > 0)))
}

export type RunContentRef = { runId: string | null; organizationId: string | null }

/** Loads ownership facts for runs referenced by id, inside the viewer's tenant and the rows' own organizations. */
async function loadRunFacts(
  em: EntityManager,
  viewer: RunContentViewer,
  refs: readonly RunContentRef[],
): Promise<Map<string, RunOwnershipFacts>> {
  const runIds = uniqueStrings(refs.map((ref) => ref.runId))
  const organizationIds = uniqueStrings(refs.map((ref) => ref.organizationId))
  if (runIds.length === 0 || organizationIds.length === 0) return new Map()
  const runs = await em.find(
    AgentRun,
    { id: { $in: runIds }, tenantId: viewer.tenantId, organizationId: { $in: organizationIds } },
    { fields: [...RUN_OWNERSHIP_FIELDS] },
  )
  return new Map(runs.map((run) => [run.id, readRunOwnershipFacts(run)]))
}

export type EvalCaseSourceFacts = {
  id: string
  organizationId: string | null
  sourceType: string
  sourceId: string | null
}

/** Case sources whose payload was copied from a run. */
const RUN_DERIVED_CASE_SOURCES: ReadonlySet<string> = new Set(['golden_run', 'correction'])

/** The run a case was drafted from: the run itself, or the run behind the recorded correction. */
async function loadCaseSourceRunIds(
  em: EntityManager,
  viewer: RunContentViewer,
  cases: readonly EvalCaseSourceFacts[],
): Promise<Map<string, string>> {
  const runIdByCase = new Map<string, string>()
  for (const evalCase of cases) {
    if (evalCase.sourceType === 'golden_run' && evalCase.sourceId) runIdByCase.set(evalCase.id, evalCase.sourceId)
  }
  const correctionCases = cases.filter((evalCase) => evalCase.sourceType === 'correction' && evalCase.sourceId)
  if (correctionCases.length === 0) return runIdByCase
  const corrections = await em.find(
    AgentCorrection,
    {
      id: { $in: uniqueStrings(correctionCases.map((evalCase) => evalCase.sourceId)) },
      tenantId: viewer.tenantId,
      organizationId: { $in: uniqueStrings(correctionCases.map((evalCase) => evalCase.organizationId)) },
    },
    { fields: ['id', 'agentRunId'] },
  )
  const runIdByCorrection = new Map(corrections.map((correction) => [correction.id, correction.agentRunId ?? null]))
  for (const evalCase of correctionCases) {
    const runId = evalCase.sourceId ? runIdByCorrection.get(evalCase.sourceId) : null
    if (runId) runIdByCase.set(evalCase.id, runId)
  }
  return runIdByCase
}

/**
 * Ids of the eval cases whose payload the viewer may read. Authored and imported
 * cases carry their author's own data and stay under the route's eval feature; a
 * case drafted from a run keeps that run's rule.
 */
export async function resolveEvalCaseContentAccess(
  em: EntityManager,
  viewer: RunContentViewer,
  cases: readonly EvalCaseSourceFacts[],
): Promise<ReadonlySet<string>> {
  const visible = new Set<string>()
  const undecided: EvalCaseSourceFacts[] = []
  for (const evalCase of cases) {
    if (!RUN_DERIVED_CASE_SOURCES.has(evalCase.sourceType)) visible.add(evalCase.id)
    else if (await viewer.holdsContentFeature(evalCase.organizationId)) visible.add(evalCase.id)
    else undecided.push(evalCase)
  }
  if (undecided.length === 0) return visible

  const runIdByCase = await loadCaseSourceRunIds(em, viewer, undecided)
  const facts = await loadRunFacts(
    em,
    viewer,
    undecided.map((evalCase) => ({
      runId: runIdByCase.get(evalCase.id) ?? null,
      organizationId: evalCase.organizationId,
    })),
  )
  for (const evalCase of undecided) {
    const run = facts.get(runIdByCase.get(evalCase.id) ?? '')
    // A case drafted from a replay points at someone else's case again; only content viewers follow that chain.
    if (run && run.source !== 'eval' && viewer.isStarterOf(run)) visible.add(evalCase.id)
  }
  return visible
}

/**
 * The same rule for cases known only by id, as frozen eval sets and case runs
 * carry them. A case that lives in an eval-set file has no row and is authored
 * data; any other case without a row is for content viewers only.
 */
export async function resolveFrozenCaseContentAccess(
  em: EntityManager,
  viewer: RunContentViewer,
  organizationId: string,
  cases: readonly { caseId: string; fromFile: boolean }[],
): Promise<ReadonlySet<string>> {
  const caseIds = uniqueStrings(cases.map((entry) => entry.caseId))
  if (caseIds.length === 0) return new Set()
  if (await viewer.holdsContentFeature(organizationId)) return new Set(caseIds)
  const rows = await em.find(
    AgentEvalCase,
    { id: { $in: caseIds }, tenantId: viewer.tenantId, organizationId },
    { fields: ['id', 'organizationId', 'sourceType', 'sourceId'] },
  )
  const visible = new Set(await resolveEvalCaseContentAccess(em, viewer, rows.map(readEvalCaseSourceFacts)))
  const knownIds = new Set(rows.map((row) => row.id))
  for (const entry of cases) if (entry.fromFile && !knownIds.has(entry.caseId)) visible.add(entry.caseId)
  return visible
}

/** Ids of the suite runs that replayed an eval-set file. */
async function loadFileSuiteRunIds(
  em: EntityManager,
  viewer: RunContentViewer,
  organizationId: string,
  suiteRunIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const scope = { tenantId: viewer.tenantId, organizationId }
  const suiteRuns = await em.find(
    AgentEvalSuiteRun,
    { id: { $in: uniqueStrings(suiteRunIds) }, ...scope },
    { fields: ['id', 'evalSetSnapshotId'] },
  )
  const snapshotIds = uniqueStrings(suiteRuns.map((suiteRun) => suiteRun.evalSetSnapshotId))
  if (snapshotIds.length === 0) return new Set()
  const snapshots = await em.find(
    AgentEvalSetSnapshot,
    { id: { $in: snapshotIds }, source: 'file', ...scope },
    { fields: ['id'] },
  )
  const fileSnapshotIds = new Set(snapshots.map((snapshot) => snapshot.id))
  return new Set(
    suiteRuns
      .filter((suiteRun) => suiteRun.evalSetSnapshotId && fileSnapshotIds.has(suiteRun.evalSetSnapshotId))
      .map((suiteRun) => suiteRun.id),
  )
}

/**
 * A replay runs somebody's recorded case, so starting the replay does not by
 * itself open the case's content: the viewer must also be allowed to read the
 * case. A replay whose case can no longer be found is for content viewers only.
 */
async function resolveReplayedRunAccess(
  em: EntityManager,
  viewer: RunContentViewer,
  runs: readonly RunOwnershipFacts[],
): Promise<ReadonlySet<string>> {
  const visible = new Set<string>()
  const rootIdOf = (run: RunOwnershipFacts): string => run.parentRunId ?? run.id
  for (const organizationId of uniqueStrings(runs.map((run) => run.organizationId))) {
    const organizationRuns = runs.filter((run) => run.organizationId === organizationId)
    const caseRuns = await em.find(
      AgentEvalCaseRun,
      { agentRunId: { $in: uniqueStrings(organizationRuns.map(rootIdOf)) }, tenantId: viewer.tenantId, organizationId },
      { fields: ['id', 'agentRunId', 'evalCaseId', 'suiteRunId'] },
    )
    if (caseRuns.length === 0) continue
    const fileSuiteRunIds = await loadFileSuiteRunIds(
      em,
      viewer,
      organizationId,
      caseRuns.map((caseRun) => caseRun.suiteRunId),
    )
    const visibleCases = await resolveFrozenCaseContentAccess(
      em,
      viewer,
      organizationId,
      caseRuns.map((caseRun) => ({ caseId: caseRun.evalCaseId, fromFile: fileSuiteRunIds.has(caseRun.suiteRunId) })),
    )
    const visibleRootIds = new Set(
      caseRuns.filter((caseRun) => visibleCases.has(caseRun.evalCaseId)).map((caseRun) => caseRun.agentRunId),
    )
    for (const run of organizationRuns) if (visibleRootIds.has(rootIdOf(run))) visible.add(run.id)
  }
  return visible
}

export function readEvalCaseSourceFacts(
  evalCase: Pick<AgentEvalCase, 'id' | 'organizationId' | 'sourceType'> & { sourceId?: string | null },
): EvalCaseSourceFacts {
  return {
    id: evalCase.id,
    organizationId: evalCase.organizationId,
    sourceType: evalCase.sourceType,
    sourceId: evalCase.sourceId ?? null,
  }
}

/** Ids of the runs whose content the viewer may read. */
export async function resolveRunContentAccess(
  em: EntityManager,
  viewer: RunContentViewer,
  runs: readonly RunOwnershipFacts[],
): Promise<ReadonlySet<string>> {
  const visible = new Set<string>()
  const replays: RunOwnershipFacts[] = []
  for (const run of runs) {
    if (!run.id) continue
    if (await viewer.holdsContentFeature(run.organizationId)) visible.add(run.id)
    else if (!viewer.isStarterOf(run)) continue
    else if (run.source === 'eval') replays.push(run)
    else visible.add(run.id)
  }
  for (const runId of await resolveReplayedRunAccess(em, viewer, replays)) visible.add(runId)
  return visible
}

export async function canViewRunContent(
  em: EntityManager,
  viewer: RunContentViewer,
  run: object,
): Promise<boolean> {
  const facts = readRunOwnershipFacts(run)
  return (await resolveRunContentAccess(em, viewer, [facts])).has(facts.id)
}

/**
 * Whether the viewer may read the content of rows that only reference a run
 * (context bundles, guardrail checks, artifacts). A row whose run cannot be found
 * is readable by content viewers only. Returns one answer per row, in order.
 */
export async function resolveReferencedRunContentAccess(
  em: EntityManager,
  viewer: RunContentViewer,
  refs: readonly RunContentRef[],
): Promise<boolean[]> {
  const needsFacts: RunContentRef[] = []
  const byFeature = await Promise.all(refs.map((ref) => viewer.holdsContentFeature(ref.organizationId)))
  refs.forEach((ref, index) => {
    if (!byFeature[index]) needsFacts.push(ref)
  })
  const facts = await loadRunFacts(em, viewer, needsFacts)
  const visible = await resolveRunContentAccess(em, viewer, [...facts.values()])
  return refs.map((ref, index) => byFeature[index] === true || (ref.runId !== null && visible.has(ref.runId)))
}

export type EvalCaseRunContentFacts = {
  id: string
  organizationId: string | null
  agentRunId?: string | null
}

/**
 * Ids of the replays of a suite whose errors, evidence and outputs the viewer may
 * read. A replay that failed before its agent run existed has only its own error,
 * which the person who started the suite may read.
 */
export async function resolveEvalCaseRunContentAccess(
  em: EntityManager,
  viewer: RunContentViewer,
  caseRuns: readonly EvalCaseRunContentFacts[],
  suiteTriggeredBy: string | null,
): Promise<ReadonlySet<string>> {
  const answers = await resolveReferencedRunContentAccess(
    em,
    viewer,
    caseRuns.map((caseRun) => ({ runId: caseRun.agentRunId ?? null, organizationId: caseRun.organizationId })),
  )
  const startedSuite = viewer.userId !== null && viewer.userId === suiteTriggeredBy
  return new Set(
    caseRuns
      .filter((caseRun, index) => answers[index] || (startedSuite && !caseRun.agentRunId))
      .map((caseRun) => caseRun.id),
  )
}

/**
 * A process execution has the same rule: its input is handed to the agents it
 * runs. Only an execution that a person or an API key started by hand has a starter.
 */
export async function canViewExecutionContent(viewer: RunContentViewer, execution: object): Promise<boolean> {
  const record = execution as Record<string, unknown>
  const triggeredBy = (record.triggered_by ?? record.triggeredBy) as { kind?: unknown; ref?: unknown } | null | undefined
  if (triggeredBy?.kind === 'manual' && triggeredBy.ref === viewer.subject) return true
  return viewer.holdsContentFeature(readText(record, 'organization_id', 'organizationId'))
}

/** Throws a 403 unless the viewer may read the run's content. For actions that copy or re-use it. */
export async function assertRunContentAccess(
  em: EntityManager,
  viewer: RunContentViewer,
  run: object,
): Promise<void> {
  if (!(await canViewRunContent(em, viewer, run))) throw new RunContentForbiddenError()
}
