/**
 * Retention for full-fidelity trace content (LLM request/response and packed
 * context payload artifacts). Keys are enumerated from the database — `llm`
 * span attributes and context bundle `payloadRef` — never by listing storage,
 * scoped to one tenant/organization. Each row family is walked in
 * `(created_at, id)` order from a per-scope cursor persisted in
 * `agent_trace_content_retention_cursors` up to the retention cutoff, so a
 * missed run, a lowered `retentionDays` or a backlog larger than one run's cap
 * is caught up by later runs. The cursor advances past a row once
 * every expired key it references has been attempted; only a key that has not
 * expired yet holds it back for the next run. Spans and bundles are
 * append-only and are left untouched (the artifact route answers 410 by key
 * age). Deletion is strict: an already-absent object counts as deleted, an
 * unavailable storage service skips the whole scope without moving the cursor,
 * and a per-key failure is reported (scope only, no content) and counted
 * without aborting the batch; the cursor moves past it and the key is not
 * retried, so one undeletable object cannot stall retention for the scope.
 */

import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  AgentContextBundle,
  AgentSpan,
  AgentTraceContentRetentionCursor,
  type AgentTraceContentRetentionSource,
} from '../../data/entities'
import { deleteArtifact, type ArtifactScope } from './artifactStore'
import { readTraceCapturePolicy } from './capturePolicy'
import { isTraceContentKeyExpired, parseStorageKeyEpochMs } from './contentArtifactAccess'
import { OM_LLM_ATTRIBUTES } from './genAiAttributes'

const logger = createLogger('agent_orchestrator').child({ component: 'trace-content-retention' })

const DAY_MS = 24 * 60 * 60 * 1000

export const TRACE_CONTENT_RETENTION_BATCH_SIZE = 200
export const TRACE_CONTENT_RETENTION_MAX_BATCHES = 50

/** The row family a trace content retention cursor walks. */
export type TraceContentRetentionSource = AgentTraceContentRetentionSource

export type TraceContentRetentionCursorPosition = { createdAt: Date; rowId: string }

/** Persists how far the sweep has walked one row family of one scope. */
export type TraceContentRetentionCursorStore = {
  read: (scope: ArtifactScope, source: TraceContentRetentionSource) => Promise<TraceContentRetentionCursorPosition | null>
  write: (
    scope: ArtifactScope,
    source: TraceContentRetentionSource,
    position: TraceContentRetentionCursorPosition,
  ) => Promise<void>
}

export type TraceContentRetentionOptions = {
  now?: Date
  batchSize?: number
  maxBatches?: number
  cursorStore?: TraceContentRetentionCursorStore
}

export type TraceContentRetentionResult = {
  status: 'completed' | 'storage_unavailable'
  retentionDays: number
  scannedRows: number
  deleted: number
  failed: number
}

type ContentRow = { id: string; createdAt: Date; keys: string[] }

type RowSource = {
  source: TraceContentRetentionSource
  load: (after: TraceContentRetentionCursorPosition | null, limit: number) => Promise<ContentRow[]>
}

function readStringAttribute(attributes: unknown, name: string): string | null {
  if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) return null
  const value = (attributes as Record<string, unknown>)[name]
  return typeof value === 'string' && value.length > 0 ? value : null
}

function spanContentKeys(span: AgentSpan): string[] {
  return [OM_LLM_ATTRIBUTES.contentRequestKey, OM_LLM_ATTRIBUTES.contentResponseKey]
    .map((attribute) => readStringAttribute(span.attributes, attribute))
    .filter((key): key is string => key !== null)
}

function bundleContentKeys(bundle: AgentContextBundle): string[] {
  return typeof bundle.payloadRef === 'string' && bundle.payloadRef.length > 0 ? [bundle.payloadRef] : []
}

function createdAtRange(cutoff: Date, after: TraceContentRetentionCursorPosition | null): Record<string, unknown> {
  if (!after) return { createdAt: { $lt: cutoff } }
  return {
    $and: [
      { createdAt: { $lt: cutoff } },
      { $or: [{ createdAt: { $gt: after.createdAt } }, { createdAt: after.createdAt, id: { $gt: after.rowId } }] },
    ],
  }
}

/**
 * Cursors live in `agent_trace_content_retention_cursors`, one row per
 * tenant, organization and row family. A write is a single
 * `INSERT … ON CONFLICT DO UPDATE`, so concurrent sweeps never lose a row; a
 * row without a position reads as no cursor and the sweep walks from the
 * beginning.
 */
export function createTraceContentRetentionCursorStore(em: EntityManager): TraceContentRetentionCursorStore {
  return {
    async read(scope, source) {
      const row = await findOneWithDecryption(
        em,
        AgentTraceContentRetentionCursor,
        { tenantId: scope.tenantId, organizationId: scope.organizationId, source },
        undefined,
        { tenantId: scope.tenantId, organizationId: scope.organizationId },
      )
      if (!row?.cursorCreatedAt || !row.cursorRowId) return null
      return { createdAt: row.cursorCreatedAt, rowId: row.cursorRowId }
    },
    async write(scope, source, position) {
      const now = new Date()
      await em.upsert(
        AgentTraceContentRetentionCursor,
        {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          source,
          cursorCreatedAt: position.createdAt,
          cursorRowId: position.rowId,
          createdAt: now,
          updatedAt: now,
        },
        {
          onConflictFields: ['tenantId', 'organizationId', 'source'],
          onConflictAction: 'merge',
          onConflictMergeFields: ['cursorCreatedAt', 'cursorRowId', 'updatedAt'],
        },
      )
    },
  }
}

/**
 * Delete every expired trace content artifact referenced by the scope's rows
 * created before the retention cutoff, resuming from the scope's cursors.
 */
export async function purgeExpiredTraceContent(
  container: AwilixContainer,
  em: EntityManager,
  scope: ArtifactScope,
  options: TraceContentRetentionOptions = {},
): Promise<TraceContentRetentionResult> {
  const now = options.now ?? new Date()
  const batchSize = options.batchSize ?? TRACE_CONTENT_RETENTION_BATCH_SIZE
  const maxBatches = options.maxBatches ?? TRACE_CONTENT_RETENTION_MAX_BATCHES
  const cursorStore = options.cursorStore ?? createTraceContentRetentionCursorStore(em)
  const { policy } = await readTraceCapturePolicy(container, scope.tenantId)
  const retentionDays = policy.retentionDays
  const cutoff = new Date(now.getTime() - retentionDays * DAY_MS)
  const scopeFilter = { tenantId: scope.tenantId, organizationId: scope.organizationId }
  const decryptionScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
  const orderBy = { createdAt: 'asc', id: 'asc' } as const

  const sources: RowSource[] = [
    {
      source: 'llm_span',
      load: async (after, limit) => {
        const spans = await findWithDecryption(
          em,
          AgentSpan,
          { ...scopeFilter, kind: 'llm', ...createdAtRange(cutoff, after) },
          { orderBy, limit },
          decryptionScope,
        )
        return spans.map((span) => ({ id: span.id, createdAt: span.createdAt, keys: spanContentKeys(span) }))
      },
    },
    {
      source: 'context_bundle',
      load: async (after, limit) => {
        const bundles = await findWithDecryption(
          em,
          AgentContextBundle,
          { ...scopeFilter, payloadRef: { $ne: null }, ...createdAtRange(cutoff, after) },
          { orderBy, limit },
          decryptionScope,
        )
        return bundles.map((bundle) => ({ id: bundle.id, createdAt: bundle.createdAt, keys: bundleContentKeys(bundle) }))
      },
    },
  ]

  const result: TraceContentRetentionResult = {
    status: 'completed',
    retentionDays,
    scannedRows: 0,
    deleted: 0,
    failed: 0,
  }
  const processed = new Set<string>()

  const deleteKey = async (key: string): Promise<'deleted' | 'failed' | 'unavailable'> => {
    try {
      const outcome = await deleteArtifact(container, scope, key)
      if (outcome.status === 'unavailable') return 'unavailable'
      result.deleted += 1
      return 'deleted'
    } catch (error) {
      result.failed += 1
      logger.warn('trace content artifact delete failed', {
        ...scope,
        error: error instanceof Error ? error.message : String(error),
      })
      getTelemetryRuntime()?.reportError(error, {
        module: 'agent_orchestrator',
        code: 'agent_orchestrator.trace_content_retention_delete_failed',
        attributes: { tenantId: scope.tenantId, organizationId: scope.organizationId },
      })
      return 'failed'
    }
  }

  for (const { source, load } of sources) {
    let position = await cursorStore.read(scope, source)
    let held = false
    for (let batch = 0; batch < maxBatches && !held; batch += 1) {
      const rows = await load(position, batchSize)
      result.scannedRows += rows.length
      let advanced: TraceContentRetentionCursorPosition | null = null
      let storageUnavailable = false
      for (const row of rows) {
        let rowDone = true
        for (const key of row.keys) {
          if (processed.has(key)) continue
          if (parseStorageKeyEpochMs(key) === null) continue
          if (!isTraceContentKeyExpired(key, retentionDays, now)) {
            rowDone = false
            break
          }
          const outcome = await deleteKey(key)
          if (outcome === 'unavailable') {
            storageUnavailable = true
            break
          }
          processed.add(key)
        }
        if (storageUnavailable) break
        if (!rowDone) held = true
        if (!held) advanced = { createdAt: row.createdAt, rowId: row.id }
      }
      if (advanced) {
        await cursorStore.write(scope, source, advanced)
        position = advanced
      }
      if (storageUnavailable) {
        logger.warn('trace content retention skipped: storage unavailable for the scope', { ...scope })
        return { ...result, status: 'storage_unavailable' }
      }
      if (rows.length < batchSize) break
    }
  }

  return result
}
