/**
 * Test-only Work Inbox read session and bounded stub sources (#8165).
 *
 * The production read session compiles key relations to SQL; unit suites run
 * without a database, so this one evaluates the same contract in memory: a stub
 * source carries its candidate rows on its key relation, and an ORM-backed
 * source's candidates are read through the suite's mocked `em.findAndCount`
 * (so existing assertions on the WHERE a source builds keep working). Keys are
 * ordered with the exported canonical comparator; the SQL order is pinned
 * against PostgreSQL in `work-inbox-bounded.pg.test.ts`.
 */

import type { EntityManager } from '@mikro-orm/core'
import { compareWorkInboxRows, normalizeWorkInboxPriority } from '../../work-inbox/provider'
import type {
  WorkInboxKeyRelation,
  WorkInboxRow,
  WorkInboxSourceProvider,
  WorkInboxSourceResult,
} from '../../work-inbox/provider'
import type {
  WorkInboxKeySource,
  WorkInboxReadSession,
  WorkInboxSelectedKey,
} from '../../work-inbox/read-session'

type MemoryEntity = { memoryRows: Array<Record<string, unknown>> }

function isMemoryEntity(entity: unknown): entity is MemoryEntity {
  return Boolean(entity && typeof entity === 'object' && Array.isArray((entity as MemoryEntity).memoryRows))
}

function toIso(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString()
  }
  return null
}

async function loadCandidates(em: EntityManager, relation: WorkInboxKeyRelation): Promise<Array<Record<string, unknown>>> {
  if (isMemoryEntity(relation.entity)) return relation.entity.memoryRows
  const found = (await (em as unknown as {
    findAndCount: (entity: unknown, where: unknown, options: unknown) => Promise<[unknown[], number]>
  }).findAndCount(relation.entity, relation.where, {})) as [Array<Record<string, unknown>>, number]
  return found[0]
}

function keyRow(source: WorkInboxKeySource, record: Record<string, unknown>): WorkInboxRow {
  const { columns } = source.relation
  return {
    id: String(record[columns.id]),
    kind: source.kind,
    moduleId: source.moduleId,
    title: '',
    description: null,
    status: '',
    priority: columns.priority ? normalizeWorkInboxPriority(record[columns.priority]) : null,
    dueDate: columns.dueAt ? toIso(record[columns.dueAt]) : null,
    overdue: false,
    createdAt: toIso(record[columns.createdAt]) ?? '',
    updatedAt: '',
    assignedTo: null,
    assignedToRoles: null,
    claimedBy: null,
    entityTypes: [],
    entityBindings: [],
    detailHref: null,
    actions: [],
    details: {},
  }
}

export type MemoryReadSession = WorkInboxReadSession & {
  selectedWindows: Array<{ limit: number; offset: number; sources: string[] }>
}

export function makeMemoryWorkInboxReadSession(): MemoryReadSession {
  const selectedWindows: MemoryReadSession['selectedWindows'] = []
  return {
    selectedWindows,
    run: (em, work) => work(em),
    isolate: (em, work) => work(em),
    async countKeys(em, source) {
      const candidates = await loadCandidates(em, source.relation)
      const ids = candidates.map((record) => String(record[source.relation.columns.id]))
      return { total: ids.length, distinctIds: new Set(ids).size }
    },
    async selectKeyPage(em, sources, window) {
      selectedWindows.push({ ...window, sources: sources.map((source) => source.kind) })
      const keys: WorkInboxRow[] = []
      for (const source of sources) {
        for (const record of await loadCandidates(em, source.relation)) keys.push(keyRow(source, record))
      }
      return keys
        .sort(compareWorkInboxRows)
        .slice(window.offset, window.offset + window.limit)
        .map((key): WorkInboxSelectedKey => ({ moduleId: key.moduleId, kind: key.kind, id: key.id }))
    },
  }
}

export type BoundedStubOptions = {
  hydrate?: (ids: readonly string[]) => Promise<WorkInboxSourceResult>
  prepareError?: Error
  administrativeQueueFeature?: string
}

/**
 * A bounded source over fixed rows. `list` throws: the coordinator must never
 * fall back to a prefix listing.
 */
export function makeBoundedStubSource(
  kind: string,
  moduleId: string,
  rows: WorkInboxRow[],
  options: BoundedStubOptions = {},
): WorkInboxSourceProvider & { hydratedIds: string[][] } {
  const hydratedIds: string[][] = []
  const memoryRows = rows.map((row) => ({
    id: row.id,
    priority: row.priority,
    dueDate: row.dueDate,
    createdAt: row.createdAt,
  }))
  return {
    kind,
    moduleId,
    hydratedIds,
    ...(options.administrativeQueueFeature
      ? { administrativeQueueFeature: options.administrativeQueueFeature }
      : {}),
    list: async () => {
      throw new Error('[internal] the bounded coordinator must not call list()')
    },
    bounded: {
      prepare: async () => {
        if (options.prepareError) throw options.prepareError
        return {
          keys: {
            entity: { memoryRows } as never,
            where: {},
            columns: { id: 'id', priority: 'priority', dueAt: 'dueDate', createdAt: 'createdAt' },
          },
          hydrate: async (ids) => {
            hydratedIds.push([...ids])
            if (options.hydrate) return options.hydrate(ids)
            const selected = rows.filter((row) => ids.includes(row.id))
            return { rows: selected, total: selected.length }
          },
        }
      },
    },
  }
}

/** A legacy prefix-only source: the coordinator must report it and never call it. */
export function makeLegacyListSource(kind: string, moduleId: string): WorkInboxSourceProvider & { list: jest.Mock } {
  return {
    kind,
    moduleId,
    list: jest.fn(async () => ({ rows: [], total: 0 })),
  }
}
