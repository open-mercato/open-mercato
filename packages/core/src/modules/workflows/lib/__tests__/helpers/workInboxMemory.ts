/**
 * In-memory `WorkInboxReadSession` and bounded test-provider helpers (#8165).
 *
 * Mirrors the exact PostgreSQL `sqlWorkInboxReadSession` contract so unit and
 * route tests can exercise the bounded coordinator without a database while
 * preserving canonical priority / due-date / created-at / UTF-8 tie ordering,
 * duplicate-id detection, and per-source hydration isolation.
 */

import type { EntityManager } from '@mikro-orm/core'
import {
  compareWorkInboxUtf8,
  workInboxPriorityRank,
  type WorkInboxKeyRelation,
  type WorkInboxQuery,
  type WorkInboxRow,
  type WorkInboxSourceContext,
  type WorkInboxSourceProvider,
  type WorkInboxSourceResult,
} from '../../work-inbox/provider'
import type {
  WorkInboxKeyCount,
  WorkInboxKeySource,
  WorkInboxReadSession,
  WorkInboxSelectedKey,
} from '../../work-inbox/read-session'
import type { TaskEntityHiddenMarker } from '../../task-visibility-request'

export type MemoryKeyRecord = {
  id: string
  priority?: unknown
  dueAt?: Date | string | null
  createdAt?: Date | string | null
}

function toMs(value: Date | string | null | undefined): number | null {
  if (!value) return null
  const ms = value instanceof Date ? value.getTime() : Date.parse(value)
  return Number.isNaN(ms) ? null : ms
}

function compareNullableMs(left: number | null, right: number | null): number {
  if (left === null && right === null) return 0
  if (left === null) return 1
  if (right === null) return -1
  return left < right ? -1 : left > right ? 1 : 0
}

function extractRecordKeys(
  source: WorkInboxKeySource,
  record: Record<string, unknown>,
): {
  moduleId: string
  kind: string
  id: string
  priorityRank: number
  dueMs: number | null
  createdMs: number | null
} {
  const { columns } = source.relation
  const id = String(record[columns.id])
  const priorityValue = columns.priority ? record[columns.priority] : null
  const dueValue = columns.dueAt ? (record[columns.dueAt] as Date | string | null | undefined) : null
  const createdValue = record[columns.createdAt] as Date | string | null | undefined
  return {
    moduleId: source.moduleId,
    kind: source.kind,
    id,
    priorityRank: workInboxPriorityRank(priorityValue),
    dueMs: toMs(dueValue),
    createdMs: toMs(createdValue),
  }
}

export function createMemoryWorkInboxReadSession(
  resolveRecords: (source: WorkInboxKeySource) => Record<string, unknown>[],
  options: {
    onRun?: () => void
    onIsolate?: () => void
    onCountKeys?: (source: WorkInboxKeySource) => void
    onSelectKeyPage?: (sources: readonly WorkInboxKeySource[], window: { limit: number; offset: number }) => void
  } = {},
): WorkInboxReadSession {
  return {
    async run<T>(em: EntityManager, work: (em: EntityManager) => Promise<T>): Promise<T> {
      options.onRun?.()
      return work(em)
    },
    async isolate<T>(em: EntityManager, work: (em: EntityManager) => Promise<T>): Promise<T> {
      options.onIsolate?.()
      return work(em)
    },
    async countKeys(_em: EntityManager, source: WorkInboxKeySource): Promise<WorkInboxKeyCount> {
      options.onCountKeys?.(source)
      const records = resolveRecords(source)
      const distinct = new Set(records.map((record) => String(record[source.relation.columns.id])))
      return { total: records.length, distinctIds: distinct.size }
    },
    async selectKeyPage(
      _em: EntityManager,
      sources: readonly WorkInboxKeySource[],
      window: { limit: number; offset: number },
    ): Promise<WorkInboxSelectedKey[]> {
      options.onSelectKeyPage?.(sources, window)
      if (sources.length === 0 || window.limit <= 0) return []
      const keys = sources.flatMap((source) =>
        resolveRecords(source).map((record) => extractRecordKeys(source, record)),
      )
      keys.sort((left, right) => {
        if (left.priorityRank !== right.priorityRank) return left.priorityRank - right.priorityRank
        const byDue = compareNullableMs(left.dueMs, right.dueMs)
        if (byDue !== 0) return byDue
        const byCreated = compareNullableMs(left.createdMs, right.createdMs)
        if (byCreated !== 0) return byCreated
        const byId = compareWorkInboxUtf8(left.id, right.id)
        if (byId !== 0) return byId
        const byModule = compareWorkInboxUtf8(left.moduleId, right.moduleId)
        if (byModule !== 0) return byModule
        return compareWorkInboxUtf8(left.kind, right.kind)
      })
      return keys.slice(window.offset, window.offset + window.limit).map((key) => ({
        moduleId: key.moduleId,
        kind: key.kind,
        id: key.id,
      }))
    },
  }
}

export type BoundedMemoryStubOptions = {
  administrativeQueueFeature?: string
  entityHiddenIds?: ReadonlyMap<string, TaskEntityHiddenMarker>
  extraKeys?: WorkInboxRow[]
  onPrepare?: (query: WorkInboxQuery, context: WorkInboxSourceContext) => void | Promise<void>
  onHydrate?: (ids: readonly string[], context: WorkInboxSourceContext) => void | Promise<void>
  hydrateOverride?: (ids: readonly string[], context: WorkInboxSourceContext) => Promise<WorkInboxSourceResult>
  onList?: () => void
  returnNullOnPrepare?: boolean
}

const MEMORY_ROWS_KEY = '__memoryRows'

export function makeBoundedMemorySource(
  kind: string,
  moduleId: string,
  rows: WorkInboxRow[],
  options: BoundedMemoryStubOptions = {},
): WorkInboxSourceProvider {
  const keyRows = options.extraKeys ? [...rows, ...options.extraKeys] : rows
  const byId = new Map(rows.map((row) => [row.id, row]))

  return {
    kind,
    moduleId,
    ...(options.administrativeQueueFeature
      ? { administrativeQueueFeature: options.administrativeQueueFeature }
      : {}),
    bounded: {
      prepare: async (query, context) => {
        await options.onPrepare?.(query, context)
        if (options.returnNullOnPrepare) return null
        return {
          keys: {
            entity: class MemoryRow {},
            where: { [MEMORY_ROWS_KEY]: keyRows } as WorkInboxKeyRelation['where'],
            columns: { id: 'id', priority: 'priority', dueAt: 'dueDate', createdAt: 'createdAt' },
          },
          hydrate: async (ids, hydrationContext) => {
            await options.onHydrate?.(ids, hydrationContext)
            if (options.hydrateOverride) return options.hydrateOverride(ids, hydrationContext)
            const visible: WorkInboxRow[] = []
            const entityHidden: TaskEntityHiddenMarker[] = []
            for (const id of ids) {
              const hidden = options.entityHiddenIds?.get(id)
              if (hidden) {
                entityHidden.push(hidden)
                continue
              }
              const match = byId.get(id)
              if (match) visible.push(match)
            }
            return {
              rows: visible,
              total: visible.length + entityHidden.length,
              ...(entityHidden.length > 0 ? { entityHidden } : {}),
            }
          },
        }
      },
    },
    list: async () => {
      options.onList?.()
      throw new Error(`[internal] legacy list() must not be called on bounded source ${moduleId}:${kind}`)
    },
  }
}

export function extractMemoryStubRecords(source: WorkInboxKeySource): Record<string, unknown>[] {
  const where = source.relation.where as Record<string, unknown> | undefined
  const rows = where?.[MEMORY_ROWS_KEY]
  return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : []
}
