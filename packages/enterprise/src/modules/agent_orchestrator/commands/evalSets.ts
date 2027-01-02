import { randomUUID } from 'node:crypto'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  AgentEvalAssertion,
  AgentEvalCase,
  type AgentEvalAssertionType,
  type AgentEvalCaseStatus,
  type AgentEvalSeverity,
} from '../data/entities'
import { canonicalInputKey, canonicalJson } from '../lib/eval/canonicalInputKey'
import {
  collectEvalSetFileRubricRefs,
  EVAL_SET_FILE_ISSUE,
  manifestFromFile,
  validateEvalSetFile,
  type EvalSetFile,
  type EvalSetFileAssertion,
  type EvalSetFileCase,
  type EvalSetFileIssue,
} from '../lib/eval/evalSetFile'
import {
  caseMocksTooLargeMessage,
  EVAL_CASE_MOCKS_MAX_BYTES,
  storedCaseMocksBytes,
  toStoredCaseMocks,
} from '../lib/eval/caseMocks'
import { EVAL_SET_IMPORT_FEATURES, hasEvalSetFeatures } from '../lib/eval/evalSetAccess'
import { deterministicCaseId, EvalSetTooLargeError } from '../lib/eval/manifest'
import { getScorerDefinition } from '../lib/eval/registry'
import { ensureRubricLibrary } from '../lib/eval/rubrics'
import { invalidateAgentEvalSetCaches } from '../lib/crudCache'
import {
  createRunContentViewer,
  readEvalCaseSourceFacts,
  resolveEvalCaseContentAccess,
  RunContentForbiddenError,
} from '../lib/access/runContentAccess'

export const IMPORT_EVAL_SET_COMMAND_ID = 'agent_orchestrator.evalSets.import'
export const EVAL_SET_RESOURCE_KIND = 'agent_orchestrator.eval_set'
export const EVAL_SET_FILE_INVALID = 'eval_set_file_invalid'
const EVAL_CASE_NAME_MAX_LENGTH = 200
const EVAL_SET_CASES_CONFLICT = 'eval_set_cases_conflict'
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const importEvalSetCommandSchema = z.object({
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
  userId: z.string().uuid().nullable().optional(),
  file: z.unknown(),
  approve: z.boolean().default(false),
})

export type ImportEvalSetCommandInput = z.input<typeof importEvalSetCommandSchema>

export type EvalSetImportChange = 'created' | 'updated' | 'unchanged'
export type EvalSetImportCounts = { cases: number; assertions: number }
export type EvalSetImportOmitted = { fixtures: string[] }
export type EvalSetImportWarningCode = 'fixtures_omitted' | 'mocks_kept'
export type EvalSetImportWarning = {
  code: EvalSetImportWarningCode
  caseKeys: string[]
  message: string
}

type AssertionSnapshot = {
  id: string
  scorerKey: string
  title: string
  type: AgentEvalAssertionType
  severity: AgentEvalSeverity
  config: unknown
  version: number
  enabled: boolean
  deletedAt: string | null
}

type CaseSnapshot = {
  id: string
  name: string | null
  input: unknown
  expected: unknown
  assertions: unknown
  status: AgentEvalCaseStatus
  approvedByUserId: string | null
  inputKey: string | null
  sourceId: string | null
  externalKey: string | null
  /** Absent in undo entries logged before mocks were stored; undo then leaves them alone. */
  mocks?: unknown
  mockCount?: number
}

export type EvalSetImportUndoPayload = {
  tenantId: string
  organizationId: string
  agentId: string
  createdCaseIds: string[]
  createdAssertionIds: string[]
  updatedCases: CaseSnapshot[]
  updatedAssertions: AssertionSnapshot[]
}

export type ImportEvalSetCommandResult = {
  version: string
  agentId: string
  label: string | null
  created: EvalSetImportCounts
  updated: EvalSetImportCounts
  unchanged: EvalSetImportCounts
  cases: Array<{ key: string; id: string; status: AgentEvalCaseStatus; change: EvalSetImportChange }>
  assertions: Array<{ key: string; id: string; change: EvalSetImportChange }>
  omitted: EvalSetImportOmitted
  warnings: EvalSetImportWarning[]
  undo: EvalSetImportUndoPayload
}

function collectOmittedFileOnlyFields(cases: ReadonlyArray<EvalSetFileCase>): {
  omitted: EvalSetImportOmitted
  warnings: EvalSetImportWarning[]
} {
  const fixtures: string[] = []
  for (const entry of cases) {
    if (entry.fixtures && (entry.fixtures.tools !== undefined || entry.fixtures.model !== undefined)) {
      fixtures.push(entry.key)
    }
  }
  const warnings: EvalSetImportWarning[] = []
  if (fixtures.length > 0) {
    warnings.push({
      code: 'fixtures_omitted',
      caseKeys: fixtures,
      message: `${fixtures.length} case(s) declare file-only fixtures that are not stored in the database (${fixtures.join(', ')}). Run the file via CLI --cases to replay fixtures.`,
    })
  }
  return { omitted: { fixtures }, warnings }
}

function mocksKeptWarning(caseKeys: string[]): EvalSetImportWarning {
  return {
    code: 'mocks_kept',
    caseKeys,
    message: `${caseKeys.length} case(s) have no mocks in the file and keep the mocks stored in the database (${caseKeys.join(', ')}). Remove them in the case editor.`,
  }
}

function invalidFile(issues: EvalSetFileIssue[]): CrudHttpError {
  return new CrudHttpError(422, { error: EVAL_SET_FILE_INVALID, code: EVAL_SET_FILE_INVALID, issues })
}

function storageIssues(file: EvalSetFile): EvalSetFileIssue[] {
  return file.cases.flatMap((entry, index) => {
    const issues: EvalSetFileIssue[] = []
    if (entry.name && entry.name.length > EVAL_CASE_NAME_MAX_LENGTH) {
      issues.push({
        code: EVAL_SET_FILE_ISSUE.schema,
        path: `cases.${index}.name`,
        message: `an imported case name must be at most ${EVAL_CASE_NAME_MAX_LENGTH} characters`,
      })
    }
    const mocksBytes = entry.mocks ? storedCaseMocksBytes(entry.mocks) : 0
    if (mocksBytes > EVAL_CASE_MOCKS_MAX_BYTES) {
      issues.push({
        code: EVAL_SET_FILE_ISSUE.schema,
        path: `cases.${index}.mocks`,
        message: caseMocksTooLargeMessage(mocksBytes),
      })
    }
    return issues
  })
}

/**
 * Validates an eval-set file for import: the file-format rules (schema, scorer
 * configs, judge-gate refusal, unique keys, size cap) plus the column limits of
 * the rows it becomes. Throws a 422 carrying field-level issues.
 */
export function parseEvalSetFileForImport(raw: unknown): { file: EvalSetFile; version: string } {
  const validation = validateEvalSetFile(raw)
  if (!validation.ok) throw invalidFile(validation.issues)
  const issues = storageIssues(validation.file)
  if (issues.length > 0) throw invalidFile(issues)
  try {
    return { file: validation.file, version: manifestFromFile(validation.file).version }
  } catch (error) {
    if (error instanceof EvalSetTooLargeError) {
      throw invalidFile([{ code: EVAL_SET_FILE_ISSUE.tooLarge, path: '', message: error.message }])
    }
    throw error
  }
}

function sameJson(left: unknown, right: unknown): boolean {
  return canonicalJson(left ?? null) === canonicalJson(right ?? null)
}

function assertionSnapshot(row: AgentEvalAssertion): AssertionSnapshot {
  return {
    id: row.id,
    scorerKey: row.scorerKey,
    title: row.title,
    type: row.type,
    severity: row.severity,
    config: row.config ?? null,
    version: row.version,
    enabled: row.enabled,
    deletedAt: row.deletedAt ? row.deletedAt.toISOString() : null,
  }
}

function caseSnapshot(row: AgentEvalCase): CaseSnapshot {
  return {
    id: row.id,
    name: row.name ?? null,
    input: row.input ?? null,
    expected: row.expected ?? null,
    assertions: row.assertions ?? null,
    status: row.status,
    approvedByUserId: row.approvedByUserId ?? null,
    inputKey: row.inputKey ?? null,
    sourceId: row.sourceId ?? null,
    externalKey: row.externalKey ?? null,
    mocks: row.mocks ?? null,
    mockCount: row.mockCount ?? 0,
  }
}

function assertionTarget(entry: EvalSetFileAssertion) {
  const type: AgentEvalAssertionType = getScorerDefinition(entry.scorerKey)?.kind ?? entry.type ?? 'deterministic'
  return {
    scorerKey: entry.scorerKey,
    title: entry.title,
    type,
    severity: entry.severity,
    config: entry.config ?? {},
  }
}

function assertionMatches(row: AgentEvalAssertion, target: ReturnType<typeof assertionTarget>): boolean {
  return (
    row.deletedAt == null &&
    row.enabled &&
    row.scorerKey === target.scorerKey &&
    row.title === target.title &&
    row.type === target.type &&
    row.severity === target.severity &&
    sameJson(row.config, target.config)
  )
}

function caseRefs(entry: EvalSetFileCase, assertionIdsByKey: ReadonlyMap<string, string>): unknown {
  if (entry.assertions === undefined || entry.assertions === null) return null
  return entry.assertions.map((ref) => {
    const stored: Record<string, unknown> = { assertionId: assertionIdsByKey.get(ref.key) }
    if (ref.configOverride) stored.configOverride = ref.configOverride
    if (ref.disabled === true) stored.disabled = true
    return stored
  })
}

function caseContentMatches(
  row: AgentEvalCase,
  target: { name: string | null; input: unknown; expected: unknown; assertions: unknown },
): boolean {
  return (
    (row.name ?? null) === target.name &&
    sameJson(row.input, target.input) &&
    sameJson(row.expected, target.expected) &&
    sameJson(row.assertions, target.assertions)
  )
}

function groupBy<Row, Key>(rows: ReadonlyArray<Row>, keyOf: (row: Row) => Key): Map<Key, Row> {
  const map = new Map<Key, Row>()
  for (const row of rows) if (!map.has(keyOf(row))) map.set(keyOf(row), row)
  return map
}

function assertScopeMatchesActor(ctx: CommandRuntimeContext, scope: { tenantId: string; organizationId: string }): void {
  const actorTenantId = ctx.auth?.tenantId ?? null
  if (actorTenantId !== null && actorTenantId !== scope.tenantId) {
    throw new CrudHttpError(403, { error: '[internal] eval set belongs to another tenant' })
  }
  const actorOrganizationIds = ctx.organizationIds ?? null
  if (actorOrganizationIds !== null && !actorOrganizationIds.includes(scope.organizationId)) {
    throw new CrudHttpError(403, { error: '[internal] eval set belongs to another organization' })
  }
}

/**
 * An import compares the file with the cases it matches and overwrites them, so a
 * signed-in caller must be allowed to read every one of them. The CLI has no caller.
 */
async function assertMatchedCasesReadable(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  tenantId: string,
  rows: readonly AgentEvalCase[],
): Promise<void> {
  if (!ctx.auth || rows.length === 0) return
  const viewer = createRunContentViewer(ctx.container, ctx.auth, tenantId)
  const readable = await resolveEvalCaseContentAccess(em, viewer, rows.map(readEvalCaseSourceFacts))
  if (rows.some((row) => !readable.has(row.id))) throw new RunContentForbiddenError()
}

/**
 * Materializes an eval-set file into rows so its cases become editable in the
 * UI. Assertions are upserted by (organization, appliesTo = agentId, key) — a
 * soft-deleted row with that key is revived, because the unique key spans
 * deleted rows. Cases are matched by `sourceType: 'file'` + `externalKey` = the
 * file's case key (a case imported before `external_key` existed is found by its
 * deterministic `sourceId` and moves to `externalKey` on its next write); a key
 * that is the id of one of the agent's existing
 * cases (what `GET /eval-sets/current/export` emits) updates that case. A
 * re-import of the same file writes nothing. Cases are `draft` unless
 * `approve` is set; a content change demotes an approved case back to draft
 * unless the same import approves it. Undo soft-deletes what the import
 * created and restores what it overwrote.
 */
export const importEvalSetCommand: CommandHandler<ImportEvalSetCommandInput, ImportEvalSetCommandResult> = {
  id: IMPORT_EVAL_SET_COMMAND_ID,
  isUndoable: true,
  replayAuthorization: {
    features: ['agent_orchestrator.eval.manage'],
  },
  async execute(rawInput, ctx) {
    const input = importEvalSetCommandSchema.parse(rawInput)
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
    assertScopeMatchesActor(ctx, scope)
    await ensureRubricLibrary(collectEvalSetFileRubricRefs(input.file))
    const { file, version } = parseEvalSetFileForImport(input.file)
    const agentId = file.agentId
    const approverId = input.approve ? (input.userId ?? null) : null
    if (input.approve && !approverId) {
      throw new CrudHttpError(400, { error: '[internal] approving imported cases requires a user' })
    }
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const assertionRows = file.assertions.length
      ? await findWithDecryption(
          em,
          AgentEvalAssertion,
          { ...scope, appliesTo: agentId, key: { $in: file.assertions.map((entry) => entry.key) } },
          undefined,
          scope,
        )
      : []
    const assertionsByKey = groupBy(assertionRows, (row) => row.key)

    const caseKeys = file.cases.map((entry) => entry.key)
    const legacySourceIds = file.cases.map((entry) => deterministicCaseId(agentId, entry.key))
    const uuidKeys = caseKeys.filter((key) => UUID_PATTERN.test(key))
    const fileCaseRows = caseKeys.length
      ? await findWithDecryption(
          em,
          AgentEvalCase,
          {
            ...scope,
            agentDefinitionId: agentId,
            sourceType: 'file',
            deletedAt: null,
            $or: [
              { externalKey: { $in: caseKeys } },
              { externalKey: null, sourceId: { $in: legacySourceIds } },
            ],
          },
          undefined,
          scope,
        )
      : []
    const keyedCaseRows = uuidKeys.length
      ? await findWithDecryption(
          em,
          AgentEvalCase,
          { ...scope, agentDefinitionId: agentId, id: { $in: uuidKeys.map((key) => key.toLowerCase()) }, deletedAt: null },
          undefined,
          scope,
        )
      : []
    await assertMatchedCasesReadable(em, ctx, scope.tenantId, [...fileCaseRows, ...keyedCaseRows])
    const casesByExternalKey = groupBy(
      fileCaseRows.filter((row) => row.externalKey),
      (row) => row.externalKey,
    )
    const casesByLegacySourceId = groupBy(
      fileCaseRows.filter((row) => !row.externalKey && row.sourceId),
      (row) => row.sourceId,
    )
    const casesById = groupBy(keyedCaseRows, (row) => row.id)

    const created: EvalSetImportCounts = { cases: 0, assertions: 0 }
    const updated: EvalSetImportCounts = { cases: 0, assertions: 0 }
    const unchanged: EvalSetImportCounts = { cases: 0, assertions: 0 }
    const undo: EvalSetImportUndoPayload = {
      ...scope,
      agentId,
      createdCaseIds: [],
      createdAssertionIds: [],
      updatedCases: [],
      updatedAssertions: [],
    }
    const assertionResults: ImportEvalSetCommandResult['assertions'] = []
    const caseResults: ImportEvalSetCommandResult['cases'] = []
    const assertionIdsByKey = new Map<string, string>()
    const writes: Array<() => void> = []

    for (const entry of file.assertions) {
      const target = assertionTarget(entry)
      const existing = assertionsByKey.get(entry.key)
      if (!existing) {
        const id = randomUUID()
        writes.push(() => {
          em.persist(
            em.create(AgentEvalAssertion, {
              id,
              ...scope,
              key: entry.key,
              appliesTo: agentId,
              ...target,
              enabled: true,
            }),
          )
        })
        undo.createdAssertionIds.push(id)
        assertionIdsByKey.set(entry.key, id)
        assertionResults.push({ key: entry.key, id, change: 'created' })
        created.assertions += 1
        continue
      }
      assertionIdsByKey.set(entry.key, existing.id)
      if (assertionMatches(existing, target)) {
        assertionResults.push({ key: entry.key, id: existing.id, change: 'unchanged' })
        unchanged.assertions += 1
        continue
      }
      undo.updatedAssertions.push(assertionSnapshot(existing))
      const contractChanged = existing.scorerKey !== target.scorerKey || !sameJson(existing.config, target.config)
      writes.push(() => {
        existing.scorerKey = target.scorerKey
        existing.title = target.title
        existing.type = target.type
        existing.severity = target.severity
        existing.config = target.config
        existing.enabled = true
        existing.deletedAt = null
        if (contractChanged) existing.version = (existing.version ?? 1) + 1
      })
      assertionResults.push({ key: entry.key, id: existing.id, change: 'updated' })
      updated.assertions += 1
    }

    const claimedCaseIds = new Set<string>()
    const mocksKept: string[] = []
    const incompatibleCaseKeys: string[] = []
    const versionChecks: Array<{ id: string; key: string; updatedAt: string }> = []
    file.cases.forEach((entry, index) => {
      const target = {
        name: entry.name ?? null,
        input: entry.input,
        expected: entry.expected ?? null,
        assertions: caseRefs(entry, assertionIdsByKey),
      }
      const storedMocks = entry.mocks ? toStoredCaseMocks(entry.mocks) : null
      const legacyCandidate = casesByLegacySourceId.get(legacySourceIds[index]) ?? null
      const candidate =
        casesByExternalKey.get(entry.key) ?? legacyCandidate ?? casesById.get(entry.key.toLowerCase()) ?? null
      const existing = candidate && !claimedCaseIds.has(candidate.id) ? candidate : null
      const adoptExternalKey = !!existing && existing === legacyCandidate
      if (!existing) {
        const id = randomUUID()
        const status: AgentEvalCaseStatus = approverId ? 'approved' : 'draft'
        writes.push(() => {
          em.persist(
            em.create(AgentEvalCase, {
              id,
              ...scope,
              sourceType: 'file',
              sourceId: null,
              externalKey: entry.key,
              agentDefinitionId: agentId,
              name: target.name,
              input: target.input,
              inputKey: canonicalInputKey(target.input),
              expected: target.expected,
              assertions: target.assertions,
              ...(storedMocks ?? {}),
              status,
              approvedByUserId: approverId,
            }),
          )
        })
        undo.createdCaseIds.push(id)
        caseResults.push({ key: entry.key, id, status, change: 'created' })
        created.cases += 1
        return
      }
      claimedCaseIds.add(existing.id)
      const contentChanged =
        !caseContentMatches(existing, target) || (storedMocks !== null && !sameJson(existing.mocks, storedMocks.mocks))
      if (!storedMocks && existing.mocks) mocksKept.push(entry.key)
      const approveNow = approverId !== null && (contentChanged || existing.status !== 'approved')
      const demote = contentChanged && !approverId && existing.status === 'approved'
      if (!contentChanged && !approveNow) {
        caseResults.push({ key: entry.key, id: existing.id, status: existing.status, change: 'unchanged' })
        unchanged.cases += 1
        return
      }
      if (entry.updatedAt !== undefined) {
        if (existing.id !== entry.key.toLowerCase()) {
          incompatibleCaseKeys.push(entry.key)
          return
        }
        versionChecks.push({ id: existing.id, key: entry.key, updatedAt: entry.updatedAt })
      }
      undo.updatedCases.push(caseSnapshot(existing))
      const nextStatus: AgentEvalCaseStatus = approveNow ? 'approved' : demote ? 'draft' : existing.status
      writes.push(() => {
        if (contentChanged) {
          existing.name = target.name
          existing.input = target.input
          existing.expected = target.expected
          existing.assertions = target.assertions
          if (storedMocks) {
            existing.mocks = storedMocks.mocks
            existing.mockCount = storedMocks.mockCount
          }
        }
        existing.inputKey = canonicalInputKey(target.input)
        if (adoptExternalKey) {
          existing.externalKey = entry.key
          existing.sourceId = null
        }
        if (approveNow) {
          existing.status = 'approved'
          existing.approvedByUserId = approverId
        } else if (demote) {
          existing.status = 'draft'
          existing.approvedByUserId = null
        }
      })
      caseResults.push({ key: entry.key, id: existing.id, status: nextStatus, change: 'updated' })
      updated.cases += 1
    })

    const refuseConflict = (caseKeys: string[]): never => {
      throw new CrudHttpError(409, { error: EVAL_SET_CASES_CONFLICT, code: EVAL_SET_CASES_CONFLICT, caseKeys })
    }
    if (incompatibleCaseKeys.length > 0) refuseConflict(incompatibleCaseKeys)
    if (writes.length > 0) {
      await withAtomicFlush(
        em,
        [
          async () => {
            if (versionChecks.length > 0) {
              const current = await findWithDecryption(
                em,
                AgentEvalCase,
                {
                  ...scope,
                  agentDefinitionId: agentId,
                  id: { $in: versionChecks.map((entry) => entry.id) },
                  deletedAt: null,
                },
                { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'asc' }, refresh: true },
                scope,
              )
              const currentById = groupBy(current, (row) => row.id)
              const conflicts = versionChecks
                .filter((entry) => currentById.get(entry.id)?.updatedAt?.getTime() !== Date.parse(entry.updatedAt))
                .map((entry) => entry.key)
              if (conflicts.length > 0) refuseConflict(conflicts)
            }
            for (const write of writes) write()
          },
        ],
        { transaction: true, label: IMPORT_EVAL_SET_COMMAND_ID },
      )
      await invalidateAgentEvalSetCaches(ctx.container, scope, IMPORT_EVAL_SET_COMMAND_ID)
    }

    const { omitted, warnings } = collectOmittedFileOnlyFields(file.cases)
    if (mocksKept.length > 0) warnings.push(mocksKeptWarning(mocksKept))

    return {
      version,
      agentId,
      label: file.label ?? null,
      created,
      updated,
      unchanged,
      cases: caseResults,
      assertions: assertionResults,
      omitted,
      warnings,
      undo,
    }
  },
  async buildLog({ result, ctx }) {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('agent_orchestrator.audit.evalSets.import', 'Import eval set'),
      resourceKind: EVAL_SET_RESOURCE_KIND,
      resourceId: result.agentId,
      tenantId: result.undo.tenantId,
      organizationId: result.undo.organizationId,
      snapshotAfter: {
        version: result.version,
        created: result.created,
        updated: result.updated,
        unchanged: result.unchanged,
      },
      context: ctx.auth?.sub ? { importedByUserId: ctx.auth.sub } : null,
      payload: { undo: result.undo },
    }
  },
  async authorizeReplay({ ctx, logEntry }) {
    const payload = extractUndoPayload<EvalSetImportUndoPayload>(logEntry)
    if (!payload?.tenantId || !payload.organizationId) {
      throw new CrudHttpError(400, { error: '[internal] eval set import undo payload is missing' })
    }
    assertScopeMatchesActor(ctx, payload)
    const allowed = await hasEvalSetFeatures(
      ctx.container,
      ctx.auth,
      { tenantId: payload.tenantId, organizationId: payload.organizationId },
      EVAL_SET_IMPORT_FEATURES,
    )
    if (!allowed) throw new CrudHttpError(403, { error: '[internal] missing agent_orchestrator.eval.manage' })
  },
  async undo({ ctx, logEntry }) {
    const payload = extractUndoPayload<EvalSetImportUndoPayload>(logEntry)
    if (!payload?.tenantId || !payload.organizationId) return
    const scope = { tenantId: payload.tenantId, organizationId: payload.organizationId }
    assertScopeMatchesActor(ctx, scope)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const caseIds = [...payload.createdCaseIds, ...payload.updatedCases.map((entry) => entry.id)]
    const assertionIds = [...payload.createdAssertionIds, ...payload.updatedAssertions.map((entry) => entry.id)]
    const cases = caseIds.length
      ? await findWithDecryption(em, AgentEvalCase, { ...scope, id: { $in: caseIds } }, undefined, scope)
      : []
    const assertions = assertionIds.length
      ? await findWithDecryption(em, AgentEvalAssertion, { ...scope, id: { $in: assertionIds } }, undefined, scope)
      : []
    const casesById = groupBy(cases, (row) => row.id)
    const assertionsById = groupBy(assertions, (row) => row.id)
    const now = new Date()
    await withAtomicFlush(
      em,
      [
        () => {
          for (const id of payload.createdCaseIds) {
            const row = casesById.get(id)
            if (row && !row.deletedAt) row.deletedAt = now
          }
          for (const before of payload.updatedCases) {
            const row = casesById.get(before.id)
            if (!row) continue
            row.name = before.name
            row.input = before.input
            row.expected = before.expected
            row.assertions = before.assertions
            row.status = before.status
            row.approvedByUserId = before.approvedByUserId
            row.inputKey = before.inputKey
            if (before.sourceId !== undefined) row.sourceId = before.sourceId
            if (before.externalKey !== undefined) row.externalKey = before.externalKey
            if (before.mocks !== undefined) {
              row.mocks = before.mocks
              row.mockCount = before.mockCount ?? 0
            }
          }
          for (const id of payload.createdAssertionIds) {
            const row = assertionsById.get(id)
            if (row && !row.deletedAt) row.deletedAt = now
          }
          for (const before of payload.updatedAssertions) {
            const row = assertionsById.get(before.id)
            if (!row) continue
            row.scorerKey = before.scorerKey
            row.title = before.title
            row.type = before.type
            row.severity = before.severity
            row.config = before.config
            row.version = before.version
            row.enabled = before.enabled
            row.deletedAt = before.deletedAt ? new Date(before.deletedAt) : null
          }
        },
      ],
      { transaction: true, label: `${IMPORT_EVAL_SET_COMMAND_ID}.undo` },
    )
    await invalidateAgentEvalSetCaches(ctx.container, scope, `${IMPORT_EVAL_SET_COMMAND_ID}.undo`)
  },
}

registerCommand(importEvalSetCommand)
