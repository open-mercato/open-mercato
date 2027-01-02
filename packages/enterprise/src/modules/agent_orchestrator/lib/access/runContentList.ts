/**
 * Applies the run content rule to `makeCrudRoute` lists: blanks each row, keeps
 * content columns out of caller-supplied filters, and partitions the list cache
 * by what the caller may see.
 */

import type { EntityManager } from '@mikro-orm/postgresql'
import { hasDisallowedAdvancedFilterField } from '@open-mercato/shared/lib/crud/advanced-filter-integration'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { subjectRefOf } from '../../components/subjectRef'
import { AgentRun } from '../../data/entities'
import {
  canViewExecutionContent,
  createRunContentViewer,
  readRunOwnershipFacts,
  resolveReferencedRunContentAccess,
  resolveRunContentAccess,
  type RunContentViewer,
} from './runContentAccess'
import { redactRunContentInPlace, runContentColumns, type RunContentKind } from './runContentRedaction'

type Row = Record<string, unknown>

export function createRunContentViewerForList(ctx: CrudCtx): RunContentViewer | null {
  const tenantId = ctx.auth?.tenantId
  if (!ctx.auth || !tenantId) return null
  return createRunContentViewer(ctx.container, ctx.auth, tenantId)
}

export function readListRows(payload: unknown): Row[] {
  const items = (payload as { items?: unknown } | null | undefined)?.items
  return Array.isArray(items) ? items.filter((item): item is Row => Boolean(item) && typeof item === 'object') : []
}

function forkEntityManager(ctx: CrudCtx): EntityManager {
  return (ctx.container.resolve('em') as EntityManager).fork()
}

function normalizeFilterField(field: string): string {
  return field
    .trim()
    .replace(/^l10n:[^:]*:/i, '')
    .replace(/_/g, '')
    .toLowerCase()
}

/**
 * Refuses an advanced filter over a content column, for every caller: whether a
 * row matches would tell a reader what the hidden value is, and the columns are
 * encrypted at rest, so such a filter never gives a content viewer a useful answer.
 */
export async function rejectRunContentFilters(kind: RunContentKind, query: object): Promise<void> {
  const contentFields = new Set(runContentColumns(kind).map(normalizeFilterField))
  const namesContent = hasDisallowedAdvancedFilterField(
    { ...query } as Row,
    (field) => !contentFields.has(normalizeFilterField(field)),
  )
  if (!namesContent) return
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(400, {
    error: translate('errors.invalid_input', 'Invalid input'),
    code: 'CRUD_FILTER_FIELD_UNAVAILABLE',
  })
}

/**
 * A cached page already holds blanked rows, so pages are kept apart by the
 * organizations the caller is a content viewer in. An unbounded organization
 * scope has no finite answer and bypasses the cache.
 */
export async function resolveRunContentCacheScope(ctx: CrudCtx): Promise<string | null> {
  const viewer = createRunContentViewerForList(ctx)
  if (!viewer || !Array.isArray(ctx.organizationIds)) return null
  const organizationIds = [...ctx.organizationIds].sort((left, right) => left.localeCompare(right))
  const answers = await Promise.all(
    organizationIds.map(async (id) => [await viewer.holdsContentFeature(id), await viewer.mayReviewProposals(id)]),
  )
  return `run-content:${organizationIds.map((id, index) => `${id}=${answers[index].map(Number).join('')}`).join(',')}`
}

/** Blanks a page of `agent_runs` rows in place. */
export async function redactRunRows(ctx: CrudCtx, rows: readonly Row[]): Promise<void> {
  const viewer = createRunContentViewerForList(ctx)
  const visible =
    viewer && rows.length > 0
      ? await resolveRunContentAccess(forkEntityManager(ctx), viewer, rows.map(readRunOwnershipFacts))
      : new Set<string>()
  for (const row of rows) redactRunContentInPlace('run', row, typeof row.id === 'string' && visible.has(row.id))
}

const SUBJECT_REF_MAX_LENGTH = 120

const organizationIdOf = (row: Row) => (typeof row.organization_id === 'string' ? row.organization_id : null)
const runIdOf = (row: Row) => (typeof row.run_id === 'string' ? row.run_id : null)
const isText = (value: string | null): value is string => value !== null

/** The case reference each run's input declares, by organization and run. */
async function loadSubjectRefs(ctx: CrudCtx, tenantId: string, rows: readonly Row[]): Promise<Map<string, string>> {
  const refs = new Map<string, string>()
  const runIds = [...new Set(rows.map(runIdOf).filter(isText))]
  const organizationIds = [...new Set(rows.map(organizationIdOf).filter(isText))]
  if (runIds.length === 0 || organizationIds.length === 0) return refs
  const runs = await findWithDecryption(
    forkEntityManager(ctx),
    AgentRun,
    { id: { $in: runIds }, tenantId, organizationId: { $in: organizationIds } },
    { fields: ['id', 'tenantId', 'organizationId', 'input'] },
    { tenantId, organizationId: null },
  )
  for (const run of runs) {
    const ref = subjectRefOf(run.input)
    if (ref) refs.set(`${run.organizationId}:${run.id}`, ref.trim().slice(0, SUBJECT_REF_MAX_LENGTH))
  }
  return refs
}

/**
 * Blanks a page of proposals in place. A proposal is the work item a reviewer
 * decides on, so its payload follows the disposition permission in addition to the
 * run rule. Of the run's input, such a row carries the case reference only
 * (`subjectRef`); the run's tool data never travels on it.
 */
export async function redactProposalRows(ctx: CrudCtx, rows: readonly Row[]): Promise<void> {
  const viewer = createRunContentViewerForList(ctx)
  if (!viewer || rows.length === 0) {
    for (const row of rows) {
      redactRunContentInPlace('proposal', row, false)
      row.subjectRef = null
    }
    return
  }
  const mayReview = await Promise.all(rows.map((row) => viewer.mayReviewProposals(organizationIdOf(row))))
  const hiddenRows = rows.filter((_row, index) => !mayReview[index])
  const answers = await resolveReferencedRunContentAccess(
    forkEntityManager(ctx),
    viewer,
    hiddenRows.map((row) => ({ runId: runIdOf(row), organizationId: organizationIdOf(row) })),
  )
  const visible = rows.map((row, index) => mayReview[index] || answers[hiddenRows.indexOf(row)] === true)
  const subjectRefs = await loadSubjectRefs(
    ctx,
    viewer.tenantId,
    rows.filter((_row, index) => visible[index]),
  )
  rows.forEach((row, index) => {
    redactRunContentInPlace('proposal', row, visible[index])
    row.subjectRef = visible[index] ? (subjectRefs.get(`${organizationIdOf(row)}:${runIdOf(row)}`) ?? null) : null
  })
}

/** Blanks a page of process executions in place. */
export async function redactExecutionRows(ctx: CrudCtx, rows: readonly Row[]): Promise<void> {
  const viewer = createRunContentViewerForList(ctx)
  const answers = await Promise.all(rows.map(async (row) => viewer !== null && canViewExecutionContent(viewer, row)))
  rows.forEach((row, index) => redactRunContentInPlace('execution', row, answers[index]))
}

/** Blanks a page of rows that reference their run through `agent_run_id`. */
export async function redactRunChildRows(
  ctx: CrudCtx,
  kind: RunContentKind,
  rows: readonly Row[],
): Promise<void> {
  const viewer = createRunContentViewerForList(ctx)
  const answers =
    viewer && rows.length > 0
      ? await resolveReferencedRunContentAccess(
          forkEntityManager(ctx),
          viewer,
          rows.map((row) => ({
            runId: typeof row.agent_run_id === 'string' ? row.agent_run_id : null,
            organizationId: typeof row.organization_id === 'string' ? row.organization_id : null,
          })),
        )
      : []
  rows.forEach((row, index) => redactRunContentInPlace(kind, row, answers[index] === true))
}
