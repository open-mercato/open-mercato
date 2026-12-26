/**
 * Work Inbox — the `workInboxService` DI implementation (BC §9: new DI keys are
 * free to add).
 *
 * Bounded pagination (#8165, `.ai/specs/2026-11-22-bounded-work-inbox-pagination.md`):
 * every admitted source contributes a KEY relation; the read session counts each
 * one with aggregates, unions them inside the database, orders once and returns
 * only the requested page of keys. Only those ids are hydrated, so the records a
 * request loads stay proportional to the page size and the number of sources,
 * never to the offset.
 *
 * A source that fails is reported as degraded and the page is re-selected over
 * the remaining sources: one module's outage must not hide another module's
 * work, and it must not leave holes in the window either.
 *
 * A source without the bounded capability is reported
 * (`bounded-pagination-unsupported`) but still read through its deprecated
 * `list` prefix for one minor release (BC bridge). While such a source is
 * present the bounded sources are read as the same `offset + limit` prefix and
 * the window is merged in memory, exactly as before #8165.
 */

import type { EntityManager } from '@mikro-orm/core'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { selectWorkInboxSources, sortWorkInboxRows } from './provider'
import type {
  WorkInboxBoundedPreparation,
  WorkInboxQuery,
  WorkInboxRow,
  WorkInboxSourceContext,
  WorkInboxSourceEntry,
  WorkInboxSourceIssue,
  WorkInboxSourceIssueCode,
} from './provider'
import { sqlWorkInboxReadSession, WorkInboxReadSessionError } from './read-session'
import type { WorkInboxReadSession, WorkInboxSelectedKey } from './read-session'
import type { TaskEntityHiddenMarker } from '../task-visibility-request'

const logger = createLogger('workflows')

export type WorkInboxListResult = {
  rows: WorkInboxRow[]
  /** Exact candidate count over the healthy sources. */
  total: number
  /** Entity-gated rows among THIS page's candidates (page-scoped since #8165). */
  entityHidden: TaskEntityHiddenMarker[]
  /** Kinds that actually answered — the UI offers exactly these as filters. */
  kinds: string[]
  /** Kinds whose provider failed or is unsupported, so the caller can say the view is partial. */
  degradedKinds: string[]
  /** One entry per excluded source, with a fixed code. */
  sourceIssues: WorkInboxSourceIssue[]
  /** Candidate keys this page consumed (visible rows plus entity-hidden ones), ≤ limit. */
  candidateCount: number
}

type PreparedSource = {
  entry: WorkInboxSourceEntry
  preparation: WorkInboxBoundedPreparation
  total: number
}

function resolveReadSession(context: WorkInboxSourceContext): WorkInboxReadSession {
  try {
    const session = context.resolve<WorkInboxReadSession | null | undefined>('workInboxReadSession')
    if (session && typeof session.selectKeyPage === 'function') return session
  } catch {
    // Unregistered in this container: the SQL session is the default.
  }
  return sqlWorkInboxReadSession
}

function sourceContext(
  context: WorkInboxSourceContext,
  entry: WorkInboxSourceEntry,
  em: EntityManager,
): WorkInboxSourceContext {
  return {
    ...context,
    resolve: <T,>(name: string): T => (name === 'em' ? (em as T) : context.resolve<T>(name)),
    administrativeQueueFeature: entry.provider.administrativeQueueFeature ?? null,
  }
}

function sourceKey(moduleId: string, kind: string): string {
  return `${moduleId}\u0000${kind}`
}

function reportSourceFailure(entry: WorkInboxSourceEntry, phase: string, error: unknown): void {
  logger.error('Work inbox source failed', {
    component: 'work-inbox',
    moduleId: entry.moduleId,
    kind: entry.provider.kind,
    phase,
    err: error,
  })
  try {
    getTelemetryRuntime()?.reportError(error, {
      module: 'workflows',
      code: 'workflows.work_inbox_source_failed',
      attributes: { moduleId: entry.moduleId, kind: entry.provider.kind, phase },
    })
  } catch (reportingError) {
    logger.warn('Failed to report work inbox source failure', { err: reportingError })
  }
}

class WorkInboxHydrationContractError extends Error {
  constructor(message: string) {
    super(`[internal] ${message}`)
    this.name = 'WorkInboxHydrationContractError'
  }
}

function assertHydrationWithinPage(
  entry: WorkInboxSourceEntry,
  ids: readonly string[],
  rows: WorkInboxRow[],
  entityHidden: TaskEntityHiddenMarker[],
): void {
  const requested = new Set(ids)
  const seen = new Set<string>()
  for (const row of rows) {
    if (!requested.has(row.id) || seen.has(row.id)) {
      throw new WorkInboxHydrationContractError(
        'work inbox hydration returned a row outside the selected page',
      )
    }
    if (row.moduleId !== entry.moduleId || row.kind !== entry.provider.kind) {
      throw new WorkInboxHydrationContractError(
        'work inbox hydration returned a row with a mismatched source identity',
      )
    }
    seen.add(row.id)
  }
  const seenHidden = new Set<string>()
  for (const marker of entityHidden) {
    if (!requested.has(marker.id) || seen.has(marker.id) || seenHidden.has(marker.id)) {
      throw new WorkInboxHydrationContractError(
        'work inbox hydration reported a hidden row outside the selected page',
      )
    }
    seenHidden.add(marker.id)
  }
}

/**
 * Select, then hydrate, one globally ordered page.
 *
 * Healthy operation returns ≤ limit keys and loads ≤ limit records. Each
 * attributable hydration failure removes that source once and re-selects the
 * same window over the survivors, so at most (sources + 1) rounds run.
 */
export async function listWorkInbox(
  query: WorkInboxQuery,
  context: WorkInboxSourceContext,
): Promise<WorkInboxListResult> {
  // Administrative-queue sources are dropped before they are asked for anything:
  // a caller without the declared feature must not pay for a query whose every
  // row the rule would then refuse.
  const entries = selectWorkInboxSources(query, context.scope.visibility.principal)
  const kinds: string[] = []
  const degradedKinds: string[] = []
  const sourceIssues: WorkInboxSourceIssue[] = []
  const markIssue = (entry: WorkInboxSourceEntry, code: WorkInboxSourceIssueCode) => {
    degradedKinds.push(entry.provider.kind)
    sourceIssues.push({ moduleId: entry.moduleId, kind: entry.provider.kind, code })
  }

  const supported = entries.filter((entry) => Boolean(entry.provider.bounded))
  const legacy = await listLegacyPrefixSources(
    entries.filter((entry) => !entry.provider.bounded),
    query,
    context,
    { kinds, degradedKinds, sourceIssues },
  )
  const finish = (page: {
    rows: WorkInboxRow[]
    total: number
    entityHidden: TaskEntityHiddenMarker[]
    candidateCount: number
  }): WorkInboxListResult => {
    const total = page.total + (legacy?.total ?? 0)
    if (!Number.isSafeInteger(total)) {
      throw new Error('[internal] work inbox candidate total is outside the safe integer range')
    }
    if (!legacy) return { ...page, kinds, degradedKinds, sourceIssues }
    return {
      rows: sortWorkInboxRows([...page.rows, ...legacy.rows]).slice(query.offset, query.offset + query.limit),
      total,
      entityHidden: [...page.entityHidden, ...legacy.entityHidden],
      kinds,
      degradedKinds,
      sourceIssues,
      candidateCount: Math.min(query.limit, Math.max(0, total - query.offset)),
    }
  }
  const emptyPage = (total: number) => finish({ rows: [], total, entityHidden: [], candidateCount: 0 })
  if (supported.length === 0) return emptyPage(0)
  const window = legacy
    ? { limit: query.offset + query.limit, offset: 0 }
    : { limit: query.limit, offset: query.offset }

  const session = resolveReadSession(context)
  const requestEm = context.resolve<EntityManager>('em')

  return session.run(requestEm, async (em) => {
    const prepared: PreparedSource[] = []
    for (const entry of supported) {
      try {
        const outcome = await session.isolate(em, async (isolated) => {
          const preparation = await entry.provider.bounded!.prepare(query, sourceContext(context, entry, isolated))
          if (!preparation) return null
          const count = await session.countKeys(isolated, {
            moduleId: entry.moduleId,
            kind: entry.provider.kind,
            relation: preparation.keys,
          })
          if (count.distinctIds !== count.total) {
            throw new WorkInboxHydrationContractError('work inbox key relation returned duplicate ids')
          }
          return { preparation, total: count.total }
        })
        kinds.push(entry.provider.kind)
        if (outcome) prepared.push({ entry, ...outcome })
      } catch (error) {
        if (error instanceof WorkInboxReadSessionError) throw error
        reportSourceFailure(entry, 'prepare', error)
        markIssue(entry, 'source-failed')
      }
    }

    const excluded = new Set<PreparedSource>()
    for (;;) {
      const active = prepared.filter((source) => !excluded.has(source))
      const total = active.reduce((sum, source) => sum + source.total, 0)
      if (active.length === 0 || (!legacy && query.offset >= total)) {
        return emptyPage(total)
      }

      const keys = await session.selectKeyPage(
        em,
        active.map((source) => ({
          moduleId: source.entry.moduleId,
          kind: source.entry.provider.kind,
          relation: source.preparation.keys,
        })),
        window,
      )

      const bySource = new Map<string, { source: PreparedSource; ids: string[] }>()
      for (const source of active) {
        bySource.set(sourceKey(source.entry.moduleId, source.entry.provider.kind), { source, ids: [] })
      }
      for (const key of keys) {
        const bucket = bySource.get(sourceKey(key.moduleId, key.kind))
        if (!bucket) throw new Error('[internal] work inbox key page returned an unknown source')
        bucket.ids.push(key.id)
      }

      const hydrated = new Map<string, WorkInboxRow>()
      const entityHidden: TaskEntityHiddenMarker[] = []
      let failed: PreparedSource | null = null
      for (const { source, ids } of bySource.values()) {
        if (ids.length === 0) continue
        try {
          const result = await session.isolate(em, (isolated) =>
            source.preparation.hydrate(ids, sourceContext(context, source.entry, isolated)),
          )
          const hidden = result.entityHidden ?? []
          assertHydrationWithinPage(source.entry, ids, result.rows, hidden)
          for (const row of result.rows) {
            hydrated.set(sourceKey(source.entry.moduleId, source.entry.provider.kind) + `\u0000${row.id}`, row)
          }
          entityHidden.push(...hidden)
        } catch (error) {
          if (error instanceof WorkInboxReadSessionError) throw error
          reportSourceFailure(source.entry, 'hydrate', error)
          failed = source
          break
        }
      }

      if (failed) {
        excluded.add(failed)
        const kindIndex = kinds.indexOf(failed.entry.provider.kind)
        if (kindIndex >= 0) kinds.splice(kindIndex, 1)
        markIssue(failed.entry, 'source-failed')
        continue
      }

      const rows = keys
        .map((key: WorkInboxSelectedKey) => hydrated.get(`${sourceKey(key.moduleId, key.kind)}\u0000${key.id}`))
        .filter((row): row is WorkInboxRow => Boolean(row))

      return finish({ rows, total, entityHidden, candidateCount: keys.length })
    }
  })
}

type LegacyPrefixPage = {
  rows: WorkInboxRow[]
  total: number
  entityHidden: TaskEntityHiddenMarker[]
}

/**
 * BC bridge for providers that only implement the deprecated `list` (#8165):
 * each is asked for the `offset + limit` prefix, as before, and reported as
 * `bounded-pagination-unsupported` so operators can see the source still needs
 * migrating. Returns null when no such provider is admitted.
 */
async function listLegacyPrefixSources(
  entries: WorkInboxSourceEntry[],
  query: WorkInboxQuery,
  context: WorkInboxSourceContext,
  report: { kinds: string[]; degradedKinds: string[]; sourceIssues: WorkInboxSourceIssue[] },
): Promise<LegacyPrefixPage | null> {
  if (entries.length === 0) return null
  const page: LegacyPrefixPage = { rows: [], total: 0, entityHidden: [] }
  for (const entry of entries) {
    const issue = { moduleId: entry.moduleId, kind: entry.provider.kind }
    logger.warn('Work inbox source lacks bounded pagination; reading its deprecated prefix listing', {
      component: 'work-inbox',
      ...issue,
    })
    report.degradedKinds.push(entry.provider.kind)
    report.sourceIssues.push({ ...issue, code: 'bounded-pagination-unsupported' })
    try {
      const result = await entry.provider.list(
        { ...query, offset: 0, limit: query.offset + query.limit },
        { ...context, administrativeQueueFeature: entry.provider.administrativeQueueFeature ?? null },
      )
      page.rows.push(...result.rows)
      page.total += result.total
      if (result.entityHidden) page.entityHidden.push(...result.entityHidden)
      report.kinds.push(entry.provider.kind)
    } catch (error) {
      reportSourceFailure(entry, 'list', error)
      report.sourceIssues.push({ ...issue, code: 'source-failed' })
    }
  }
  return page
}

/**
 * Claimable candidates for the caller, in inbox order — the queue the
 * claim-next affordance walks. Deliberately a read: the actual claim is a
 * compare-and-set inside `taskHandler`, so a candidate list that is already
 * stale by the time it is used is expected and safe.
 */
export async function listClaimableWorkInbox(
  query: WorkInboxQuery,
  context: WorkInboxSourceContext,
): Promise<WorkInboxRow[]> {
  if (!context.scope.roles.length) return []
  const result = await listWorkInbox({ ...query, unassignedOnly: true, roles: context.scope.roles }, context)
  return result.rows.filter(
    (row) =>
      row.status === 'PENDING' &&
      !row.assignedTo &&
      !row.claimedBy &&
      Array.isArray(row.assignedToRoles) &&
      row.assignedToRoles.length > 0,
  )
}

export type WorkInboxService = {
  listWorkInbox: typeof listWorkInbox
  listClaimableWorkInbox: typeof listClaimableWorkInbox
}
