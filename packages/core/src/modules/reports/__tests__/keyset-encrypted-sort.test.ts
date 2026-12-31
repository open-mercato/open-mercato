/**
 * DELIV-05: keyset predicates compare plaintext cursor values in SQL, which
 * cannot narrow an encrypted (ciphertext) sort column. Paging on such a column
 * must fall back to offset paging, and the export stream must stop when a
 * cursor does not advance.
 */
const executeReportOverride: { impl: ((...args: unknown[]) => unknown) | null } = { impl: null }
jest.mock('../lib/execute', () => {
  const actual = jest.requireActual('../lib/execute')
  return {
    ...actual,
    executeReport: (...args: unknown[]) => (executeReportOverride.impl ?? actual.executeReport)(...args),
  }
})

import { clearEncryptedLikeFieldsCache } from '@open-mercato/shared/lib/query/engine'
import { defineDataset, type Dataset, type ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { QueryEngine, QueryOptions, QueryResult } from '@open-mercato/shared/lib/query/types'
import * as execute from '../lib/execute'
import { streamFlatListPages, type ExportRunInput } from '../lib/export-build'

const dataset: Dataset = defineDataset({
  id: 'customers.entities',
  moduleId: 'customers',
  labelKey: 'customers.reports.datasets.entities.label',
  entityType: 'customers:customer_entity',
  fields: [
    { key: 'id', labelKey: 'customers.fields.id', kind: 'id' },
    { key: 'display_name', labelKey: 'customers.fields.display_name', kind: 'text' },
    { key: 'kind', labelKey: 'customers.fields.kind', kind: 'enum' },
    { key: 'secret_note', labelKey: 'customers.fields.secret_note', kind: 'text', encrypted: true },
  ],
})

/** Row ids are uuids, like the real columns (a non-uuid cursor id disables keyset). */
const rowId = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`

/** 7 rows; the engine pages by `page` (offset) and ignores keyset filters on ciphertext like Postgres would mis-apply them. */
function engineOf(total = 7) {
  const all = Array.from({ length: total }, (_, index) => ({ id: rowId(index), display_name: `Name ${index}`, kind: 'person', secret_note: `n${index}` }))
  const calls: QueryOptions[] = []
  const engine: QueryEngine = {
    async query(_entity, opts) {
      calls.push(opts as QueryOptions)
      const pageSize = opts?.page?.pageSize ?? 100
      const page = opts?.page?.page ?? 1
      const keyset = ((opts?.filters as Array<{ field: string }> | undefined) ?? []).some((filter) => filter.field === 'display_name')
      // A ciphertext range predicate does not narrow: the "after the cursor" query returns the first rows again.
      const start = keyset ? 0 : (page - 1) * pageSize
      return { items: all.slice(start, start + pageSize), page, pageSize, total } as QueryResult
    },
  }
  return { engine, calls, all }
}

function depsWithEncrypted(fields: string[]) {
  return {
    em: {},
    container: {
      resolve: (name: string) => {
        if (name === 'tenantEncryptionService') return { getEncryptedFieldNames: async () => fields }
        throw new Error(`unexpected resolve ${name}`)
      },
    },
  } as never
}

const byName: ReportDefinition = { type: 'flat_list', fields: ['id', 'display_name'], filters: [], sort: [{ field: 'display_name', dir: 'asc' }] }

async function pageAll(input: Parameters<typeof execute.executeFlatList>[1], engine: QueryEngine) {
  const ids: string[] = []
  const totals: number[] = []
  let cursor: string | undefined
  for (let guard = 0; guard < 20; guard += 1) {
    const page = await execute.executeFlatList(engine, { ...input, cursor })
    ids.push(...page.rows.map((row) => String(row.id)))
    totals.push(page.total)
    if (!page.meta.nextCursor) return { ids, totals, pages: guard + 1 }
    cursor = page.meta.nextCursor
  }
  return { ids, totals, pages: Infinity }
}

beforeEach(() => clearEncryptedLikeFieldsCache())

describe('keyset paging on encrypted sort columns', () => {
  const base = { dataset, definition: byName, userFeatures: new Set(['*']), organizationId: 'o1', pageSize: 3 }

  test('a sort column in the tenant encryption map pages by offset and terminates', async () => {
    const { engine, calls } = engineOf()
    const out = await pageAll({ ...base, tenantId: 't-map', aggregateDeps: depsWithEncrypted(['display_name']) }, engine)
    expect(out.pages).toBe(3)
    expect(out.ids).toEqual([0, 1, 2, 3, 4, 5, 6].map(rowId))
    expect(new Set(out.totals)).toEqual(new Set([7]))
    // Each page is preceded by the encrypted-sort size probe (unsorted, pageSize 1).
    const pages = calls.filter((opts) => opts.sort?.length)
    expect(pages.map((opts) => opts.page)).toEqual([{ page: 1, pageSize: 3 }, { page: 2, pageSize: 3 }, { page: 3, pageSize: 3 }])
    expect(calls.filter((opts) => !opts.sort?.length).map((opts) => opts.page)).toEqual(Array(3).fill({ page: 1, pageSize: 1 }))
    expect(calls.every((opts) => !((opts.filters as unknown[] | undefined) ?? []).length)).toBe(true)
  })

  test('the encryption map matches camelCase declarations too', async () => {
    const { engine } = engineOf()
    const out = await pageAll({ ...base, tenantId: 't-camel', aggregateDeps: depsWithEncrypted(['displayName']) }, engine)
    expect(out.ids).toHaveLength(7)
    expect(out.pages).toBe(3)
  })

  test('a field declared encrypted on the dataset pages by offset', async () => {
    const { engine, calls } = engineOf()
    const definition: ReportDefinition = { type: 'flat_list', fields: ['id'], filters: [], sort: [{ field: 'secret_note', dir: 'asc' }] }
    const first = await execute.executeFlatList(engine, { ...base, definition, tenantId: 't-declared', aggregateDeps: depsWithEncrypted([]) })
    await execute.executeFlatList(engine, { ...base, definition, tenantId: 't-declared', aggregateDeps: depsWithEncrypted([]), cursor: first.meta.nextCursor })
    expect(calls.filter((opts) => opts.sort?.length)[1].page).toEqual({ page: 2, pageSize: 3 })
  })

  test('encryption on but the map is unreadable (no container): offset, never a ciphertext range', async () => {
    const { engine } = engineOf()
    const out = await pageAll({ ...base, tenantId: 't-nodeps' }, engine)
    expect(out.ids).toEqual([0, 1, 2, 3, 4, 5, 6].map(rowId))
  })

  test('plaintext sort columns keep keyset predicates', async () => {
    const { engine, calls } = engineOf()
    const definition: ReportDefinition = { type: 'flat_list', fields: ['id', 'kind'], filters: [], sort: [{ field: 'kind', dir: 'asc' }] }
    const first = await execute.executeFlatList(engine, { ...base, definition, tenantId: 't-plain', aggregateDeps: depsWithEncrypted(['display_name']) })
    await execute.executeFlatList(engine, { ...base, definition, tenantId: 't-plain', aggregateDeps: depsWithEncrypted(['display_name']), cursor: first.meta.nextCursor })
    expect(calls[1].page).toEqual({ page: 1, pageSize: 3 })
    expect(((calls[1].filters as Array<{ field: string }>) ?? []).map((filter) => filter.field)).toContain('kind')
  })
})

describe('encrypted sort size cap', () => {
  const base = { dataset, definition: byName, userFeatures: new Set(['*']), organizationId: 'o1', pageSize: 3 }
  afterEach(() => { delete process.env.OM_REPORTS_ENCRYPTED_SORT_MAX_ROWS })

  test('more matching rows than the cap: refused before the sorted query runs', async () => {
    process.env.OM_REPORTS_ENCRYPTED_SORT_MAX_ROWS = '5'
    const { engine, calls } = engineOf(7)
    await expect(execute.executeFlatList(engine, { ...base, tenantId: 't-cap', aggregateDeps: depsWithEncrypted(['display_name']) }))
      .rejects.toMatchObject({ reason: 'encrypted_sort_too_large', status: 422 })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ sort: [], fields: ['id'], page: { page: 1, pageSize: 1 } })
  })

  test('a capped (floor) count is refused too', async () => {
    const engine: QueryEngine = {
      async query(_entity, opts) {
        return { items: [], page: 1, pageSize: opts?.page?.pageSize ?? 1, total: 3, meta: { listCountCapWarning: { entity: 'customers:customer_entity', cap: 3 } } } as QueryResult
      },
    }
    await expect(execute.executeFlatList(engine, { ...base, tenantId: 't-floor', aggregateDeps: depsWithEncrypted(['display_name']) }))
      .rejects.toMatchObject({ reason: 'encrypted_sort_too_large' })
  })

  test('at the cap the list runs; reading all pages fetches the bounded set in one query', async () => {
    process.env.OM_REPORTS_ENCRYPTED_SORT_MAX_ROWS = '7'
    const { engine, calls } = engineOf(7)
    const out = await execute.executeFlatList(engine, { ...base, tenantId: 't-all', aggregateDeps: depsWithEncrypted(['display_name']), readAllPages: true })
    expect(out.rows).toHaveLength(7)
    expect(calls.filter((opts) => opts.sort?.length).map((opts) => opts.page)).toEqual([{ page: 1, pageSize: 7 }])
  })

  test('a plaintext sort sends no size probe', async () => {
    const { engine, calls } = engineOf(7)
    const definition: ReportDefinition = { type: 'flat_list', fields: ['id', 'kind'], filters: [], sort: [{ field: 'kind', dir: 'asc' }] }
    await execute.executeFlatList(engine, { ...base, definition, tenantId: 't-plain-cap', aggregateDeps: depsWithEncrypted(['display_name']) })
    expect(calls).toHaveLength(1)
  })
})

describe('export stream safety stop', () => {
  test('stops when a page returns the cursor it was asked for', async () => {
    let calls = 0
    executeReportOverride.impl = async (_engine: unknown, args: unknown) => {
      calls += 1
      const cursor = (args as { cursor?: string }).cursor
      return { mode: 'sync', rows: [{ id: 'same' }], total: 1_000, meta: { duration_ms: 0, truncated: false, cap: 100, nextCursor: cursor ?? 'stuck' } }
    }
    const input = {
      queryEngine: {} as QueryEngine,
      dataset,
      definition: byName,
      userFeatures: new Set(['*']),
      tenantId: 't1',
      organizationId: 'o1',
    } satisfies ExportRunInput
    const out = await streamFlatListPages(input, async () => {})
    executeReportOverride.impl = null
    expect(calls).toBe(2)
    expect(out.read).toBe(2)
  })
})
