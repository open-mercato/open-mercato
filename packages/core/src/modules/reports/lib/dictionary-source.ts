import { SortDir, type QueryEngine } from '@open-mercato/shared/lib/query/types'

/**
 * Enum labels and defined order read from the `dictionaries` module (spec
 * 2026-12-12 #3, D-2). The dictionary is resolved by `key` in the run's
 * tenant / organization scope, then its entries by `dictionary_id`, both
 * through the QueryEngine with the runner's features: the reports module never
 * imports the dictionaries module. Reads are memoised per reader (one run) and
 * keyed by dictionary key; there is no cross-request cache.
 */

const DICTIONARY_ENTITY = 'dictionaries:dictionary'
const DICTIONARY_ENTRY_ENTITY = 'dictionaries:dictionary_entry'
const LOOKUP_PAGE_SIZE = 100
const ENTRY_PAGE_SIZE = 100
const ENTRY_MAX_PAGES = 5

export type DictionarySourceScope = {
  tenantId: string
  organizationId: string
  userId?: string
  userFeatures: ReadonlySet<string>
}

export type DictionaryEntryRow = { value: string; label: string; position: number }

export type DictionarySourceReader = {
  /** Labels of `values` (value → label). Never throws: a failed lookup returns no labels. */
  labels(dictionaryKey: string, values: readonly string[]): Promise<Map<string, string>>
  /** Entry values by `position`, then `label`; null when the dictionary cannot be read. */
  orderedValues(dictionaryKey: string): Promise<string[] | null>
}

function toEntryRow(item: Record<string, unknown>): DictionaryEntryRow | null {
  const value = item.value
  if (value === null || value === undefined || String(value).length === 0) return null
  const label = item.label
  const position = Number(item.position)
  return {
    value: String(value),
    label: label === null || label === undefined ? '' : String(label),
    position: Number.isFinite(position) ? position : 0,
  }
}

function compareEntries(a: DictionaryEntryRow, b: DictionaryEntryRow): number {
  return a.position - b.position || a.label.localeCompare(b.label) || a.value.localeCompare(b.value)
}

export function createDictionarySourceReader(queryEngine: QueryEngine, scope: DictionarySourceScope): DictionarySourceReader {
  const ids = new Map<string, Promise<string | null>>()
  const entries = new Map<string, Promise<DictionaryEntryRow[] | null>>()
  const options = () => ({
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    extensions: {
      ...(scope.userId ? { userId: scope.userId } : {}),
      userFeatures: [...scope.userFeatures],
    },
  })

  const dictionaryId = (key: string): Promise<string | null> => {
    let pending = ids.get(key)
    if (!pending) {
      pending = queryEngine
        .query(DICTIONARY_ENTITY, {
          fields: ['id'],
          filters: [{ field: 'key', op: 'eq', value: key }],
          page: { page: 1, pageSize: 1 },
          ...options(),
        })
        .then((result) => {
          const id = (result.items as Record<string, unknown>[])[0]?.id
          return typeof id === 'string' && id.length > 0 ? id : null
        })
        .catch(() => null)
      ids.set(key, pending)
    }
    return pending
  }

  const readEntries = async (key: string): Promise<DictionaryEntryRow[] | null> => {
    const id = await dictionaryId(key)
    if (!id) return null
    const out: DictionaryEntryRow[] = []
    const seen = new Set<string>()
    for (let page = 1; page <= ENTRY_MAX_PAGES; page += 1) {
      const result = await queryEngine.query(DICTIONARY_ENTRY_ENTITY, {
        fields: ['value', 'label', 'position'],
        filters: [{ field: 'dictionary_id', op: 'eq', value: id }],
        sort: [
          { field: 'position', dir: SortDir.Asc },
          { field: 'label', dir: SortDir.Asc },
        ],
        page: { page, pageSize: ENTRY_PAGE_SIZE },
        ...options(),
      })
      const items = result.items as Record<string, unknown>[]
      for (const item of items) {
        const row = toEntryRow(item)
        if (!row || seen.has(row.value)) continue
        seen.add(row.value)
        out.push(row)
      }
      if (items.length < ENTRY_PAGE_SIZE) break
    }
    return out.sort(compareEntries)
  }

  const allEntries = (key: string): Promise<DictionaryEntryRow[] | null> => {
    let pending = entries.get(key)
    if (!pending) {
      pending = readEntries(key).catch(() => null)
      entries.set(key, pending)
    }
    return pending
  }

  return {
    async labels(key, values) {
      const out = new Map<string, string>()
      const wanted = [...new Set(values)].slice(0, LOOKUP_PAGE_SIZE)
      if (!key || !wanted.length) return out
      try {
        const known = entries.get(key)
        let rows: DictionaryEntryRow[] | null
        if (known) {
          rows = await known
        } else {
          const id = await dictionaryId(key)
          if (!id) return out
          const result = await queryEngine.query(DICTIONARY_ENTRY_ENTITY, {
            fields: ['value', 'label', 'position'],
            filters: [
              { field: 'dictionary_id', op: 'eq', value: id },
              { field: 'value', op: 'in', value: wanted },
            ],
            page: { page: 1, pageSize: LOOKUP_PAGE_SIZE },
            ...options(),
          })
          rows = (result.items as Record<string, unknown>[]).map(toEntryRow).filter((row): row is DictionaryEntryRow => row !== null)
        }
        const wantedSet = new Set(wanted)
        for (const row of rows ?? []) {
          if (wantedSet.has(row.value) && row.label.length > 0) out.set(row.value, row.label)
        }
      } catch {
        return out
      }
      return out
    },
    async orderedValues(key) {
      if (!key) return null
      const rows = await allEntries(key)
      return rows ? rows.map((row) => row.value) : null
    },
  }
}
