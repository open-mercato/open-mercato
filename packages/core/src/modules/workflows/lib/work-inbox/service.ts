/**
 * Work Inbox — the `workInboxService` DI implementation (BC §9: new DI keys are
 * free to add).
 *
 * Bounded pagination (#8165, `.ai/specs/2026-11-22-bounded-work-inbox-pagination.md`):
 * every admitted source contributes a typed KEY relation; the read session
 * counts each one with aggregates inside its own savepoint, unions healthy
 * relations inside PostgreSQL, orders once in canonical order, and returns only
 * the requested page of keys. Only those ids are hydrated, so materialized
 * records stay proportional to page size and admitted source count, independent
 * of offset.
 *
 * A source that fails is reported as degraded and the page is re-selected over
 * surviving sources so one module's outage never hides another module's work or
 * leaves arbitrary holes in the window. A legacy provider lacking `bounded` is
 * reported explicitly (`bounded-pagination-unsupported`) without ever calling
 * its prefix `list` method.
 */

import type { EntityManager } from '@mikro-orm/core'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { selectWorkInboxSources } from './provider'
import type {
  WorkInboxBoundedPreparation,
  WorkInboxQuery,
  WorkInboxRow,
  WorkInboxSourceContext,
  WorkInboxSourceEntry,
  WorkInboxSourceIssue,
  WorkInboxSourceIssueCode,
} from './provider'
import { sqlWorkInboxReadSession } from './read-session'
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
  /** Kinds whose provider failed or lacks bounded pagination. */
  degradedKinds: string[]
  /** One entry per excluded source with registry identity and fixed code. */
  sourceIssues: WorkInboxSourceIssue[]
  /** Candidate keys consumed by this page (visible rows plus hidden/filtered ones), ≤ limit. */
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
    // Unregistered in this container: fall back to the default PostgreSQL read session.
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

function getErrorCode(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null
  const code = (value as { code?: unknown }).code
  return typeof code === 'string' && code.length > 0 ? code : null
}

/**
 * Shared database / transaction / connection failures belong to the request as
 * a whole and MUST fail the request (HTTP 500) rather than being attributed to
 * individual sources and returning an empty HTTP 200 inbox (#8165).
 */
function isSharedDatabaseFailure(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 4 && current; depth += 1) {
    const code = getErrorCode(current)
    if (code) {
      if (
        code.startsWith('08') || // PostgreSQL connection exception
        code === '25P02' || // in_failed_sql_transaction
        code.startsWith('40') || // transaction rollback (serialization / deadlock)
        code.startsWith('53') || // insufficient resources (OOM, disk full, too many connections)
        code.startsWith('57') || // operator intervention (statement_timeout / admin shutdown)
        code.startsWith('58') || // system error
        code.startsWith('XX') || // internal PostgreSQL error
        code === 'ECONNREFUSED' ||
        code === 'ECONNRESET' ||
        code === 'ETIMEDOUT' ||
        code === 'EPIPE' ||
        code === 'ENOTFOUND'
      ) {
        return true
      }
    }
    const message = current instanceof Error ? current.message : typeof current === 'string' ? current : ''
    if (
      /connection terminated|client has encountered a connection error|cannot use a client after|current transaction is aborted|savepoint .* does not exist/i.test(
        message,
      )
    ) {
      return true
    }
    if (typeof current === 'object' && current !== null) {
      const record = current as { cause?: unknown; driverError?: unknown; originalError?: unknown }
      current = record.driverError ?? record.originalError ?? record.cause ?? null
    } else {
      current = null
    }
  }
  return false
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
 * same window over the surviving sources, so at most (S + 1) rounds run.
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

  const empty = (total = 0): WorkInboxListResult => ({
    rows: [],
    total,
    entityHidden: [],
    kinds,
    degradedKinds,
    sourceIssues,
    candidateCount: 0,
  })

  const supported = entries.filter((entry) => {
    if (entry.provider.bounded) return true
    logger.warn('Work inbox source lacks bounded pagination and is excluded', {
      component: 'work-inbox',
      moduleId: entry.moduleId,
      kind: entry.provider.kind,
    })
    markIssue(entry, 'bounded-pagination-unsupported')
    return false
  })
  if (supported.length === 0) return empty(0)

  const session = resolveReadSession(context)
  const requestEm = context.resolve<EntityManager>('em')

  return session.run(requestEm, async (em) => {
    const prepared: PreparedSource[] = []

    for (const entry of supported) {
      try {
        const outcome = await session.isolate(em, async (isolated) => {
          const preparation = await entry.provider.bounded!.prepare(
            query,
            sourceContext(context, entry, isolated),
          )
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
        if (isSharedDatabaseFailure(error)) throw error
        reportSourceFailure(entry, 'prepare', error)
        markIssue(entry, 'source-failed')
      }
    }

    const excluded = new Set<PreparedSource>()
    for (;;) {
      const active = prepared.filter((source) => !excluded.has(source))
      const total = active.reduce((sum, source) => sum + source.total, 0)
      if (!Number.isSafeInteger(total) || total < 0) {
        throw new Error('[internal] work inbox candidate total is outside the safe integer range')
      }
      if (active.length === 0 || query.offset >= total) {
        return empty(total)
      }

      const keys = await session.selectKeyPage(
        em,
        active.map((source) => ({
          moduleId: source.entry.moduleId,
          kind: source.entry.provider.kind,
          relation: source.preparation.keys,
        })),
        { limit: query.limit, offset: query.offset },
      )

      const bySource = new Map<string, { source: PreparedSource; ids: string[] }>()
      for (const source of active) {
        bySource.set(sourceKey(source.entry.moduleId, source.entry.provider.kind), {
          source,
          ids: [],
        })
      }
      for (const key of keys) {
        const bucket = bySource.get(sourceKey(key.moduleId, key.kind))
        if (!bucket) {
          throw new Error('[internal] work inbox key page returned an unknown source')
        }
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
          const prefix = `${sourceKey(source.entry.moduleId, source.entry.provider.kind)}\u0000`
          for (const row of result.rows) {
            hydrated.set(`${prefix}${row.id}`, row)
          }
          entityHidden.push(...hidden)
        } catch (error) {
          if (isSharedDatabaseFailure(error)) throw error
          reportSourceFailure(source.entry, 'hydrate', error)
          failed = source
          break
        }
      }

      if (failed) {
        excluded.add(failed)
        const kindIdx = kinds.indexOf(failed.entry.provider.kind)
        if (kindIdx >= 0) kinds.splice(kindIdx, 1)
        markIssue(failed.entry, 'source-failed')
        continue
      }

      const rows = keys
        .map((key: WorkInboxSelectedKey) =>
          hydrated.get(`${sourceKey(key.moduleId, key.kind)}\u0000${key.id}`),
        )
        .filter((row): row is WorkInboxRow => Boolean(row))

      return {
        rows,
        total,
        entityHidden,
        kinds,
        degradedKinds,
        sourceIssues,
        candidateCount: keys.length,
      }
    }
  })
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
  const result = await listWorkInbox(query, context)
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
