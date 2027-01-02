/**
 * Applies the run content rule to `makeCrudRoute` lists: blanks each row, keeps
 * content columns out of caller-supplied filters, and partitions the list cache
 * by what the caller may see.
 */

import type { EntityManager } from '@mikro-orm/postgresql'
import { hasDisallowedAdvancedFilterField } from '@open-mercato/shared/lib/crud/advanced-filter-integration'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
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
  const organizationIds = [...ctx.organizationIds].sort()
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

/**
 * Blanks a page of proposals in place. A proposal is the work item a reviewer
 * decides on, so its payload follows the disposition permission in addition to the
 * run rule. The run's own input and tool data never travel on this row.
 */
export async function redactProposalRows(ctx: CrudCtx, rows: readonly Row[]): Promise<void> {
  const viewer = createRunContentViewerForList(ctx)
  if (!viewer || rows.length === 0) {
    for (const row of rows) redactRunContentInPlace('proposal', row, false)
    return
  }
  const organizationIdOf = (row: Row) => (typeof row.organization_id === 'string' ? row.organization_id : null)
  const mayReview = await Promise.all(rows.map((row) => viewer.mayReviewProposals(organizationIdOf(row))))
  const hiddenRows = rows.filter((_row, index) => !mayReview[index])
  const answers = await resolveReferencedRunContentAccess(
    forkEntityManager(ctx),
    viewer,
    hiddenRows.map((row) => ({
      runId: typeof row.run_id === 'string' ? row.run_id : null,
      organizationId: organizationIdOf(row),
    })),
  )
  rows.forEach((row, index) => {
    redactRunContentInPlace('proposal', row, mayReview[index] || answers[hiddenRows.indexOf(row)] === true)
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
