import type { Dataset, DatasetEnumField } from '@open-mercato/shared/modules/reports/dsl'

const DATA_ACTIONS = new Set(['created', 'updated', 'deleted', 'restored'])

/** `<module>.<entity>.<created|updated|deleted|restored>` → `{ module, entity }`; null for non-data events. */
export function parseDataChangeEvent(eventName: string): { module: string; entity: string } | null {
  const parts = eventName.split('.')
  if (parts.length < 3) return null
  const action = parts[parts.length - 1]
  if (!DATA_ACTIONS.has(action)) return null
  const moduleId = parts[0]
  if (moduleId === 'reports' || moduleId === 'query_index' || moduleId === 'search' || moduleId === 'progress') return null
  return { module: moduleId, entity: parts.slice(1, -1).join('_') }
}

function entityMatches(entityType: string, change: { module: string; entity: string }): boolean {
  const [module, entity] = entityType.split(':')
  if (!module || !entity || module !== change.module) return false
  return entity === change.entity || entity.endsWith(`_${change.entity}`) || change.entity.endsWith(`_${entity}`)
}

/**
 * Datasets whose primary or joined entity is changed by `eventName`. Matching
 * is by module + entity name (event entities drop the module prefix used by
 * entity ids, e.g. `sales.order.updated` → `sales:sales_order`). Over-matching
 * only costs an extra recompute, never a stale result.
 */
export function datasetsAffectedByEvent(eventName: string, datasets: readonly Dataset[]): Dataset[] {
  const change = parseDataChangeEvent(eventName)
  if (!change) return []
  const byId = new Map(datasets.map((dataset) => [dataset.id, dataset]))
  return datasets.filter((dataset) => {
    if (entityMatches(dataset.entityType, change)) return true
    if (enumSourceEntities(dataset).some((entityType) => entityMatches(entityType, change))) return true
    return (dataset.joins ?? []).some((join) => {
      const target = byId.get(join.dataset)
      return target ? entityMatches(target.entityType, change) : false
    })
  })
}

const DICTIONARY_ENTRY_ENTITY = 'dictionaries:dictionary_entry'

/**
 * Entities an enum `orderSource` or dictionary `labelSource` reads: editing
 * them changes the dataset's group order or labels. A dictionary source maps
 * to every dictionary entry (the event carries no dictionary key).
 */
function enumSourceEntities(dataset: Dataset): string[] {
  const out = new Set<string>()
  for (const field of dataset.fields ?? []) {
    if (field.kind !== 'enum') continue
    const { orderSource, labelSource } = field as DatasetEnumField
    if (orderSource) out.add(orderSource.kind === 'dictionary' ? DICTIONARY_ENTRY_ENTITY : orderSource.entityType)
    if (labelSource?.kind === 'dictionary') out.add(DICTIONARY_ENTRY_ENTITY)
  }
  return [...out]
}

export type Debouncer = {
  /** Run `fn` for `key` now if the window is free, else once at the end of the window (latest `fn` wins). */
  trigger(key: string, fn: () => Promise<void> | void): void
  pending(): number
  clear(): void
}

/** Leading + trailing debounce per key (spec 3 §7: invalidation debounced 30 s per tenant). */
export function createDebouncer(windowMs: number, now: () => number = Date.now): Debouncer {
  const lastRun = new Map<string, number>()
  const trailing = new Map<string, { timer: ReturnType<typeof setTimeout>; fn: () => Promise<void> | void }>()
  const run = (key: string, fn: () => Promise<void> | void) => {
    lastRun.set(key, now())
    void Promise.resolve()
      .then(fn)
      .catch(() => undefined)
  }
  return {
    trigger(key, fn) {
      const last = lastRun.get(key)
      const elapsed = last === undefined ? Number.POSITIVE_INFINITY : now() - last
      if (elapsed >= windowMs && !trailing.has(key)) {
        run(key, fn)
        return
      }
      const existing = trailing.get(key)
      if (existing) {
        existing.fn = fn
        return
      }
      const delay = Math.max(0, windowMs - (Number.isFinite(elapsed) ? elapsed : 0))
      const entry = {
        fn,
        timer: setTimeout(() => {
          trailing.delete(key)
          run(key, entry.fn)
        }, delay),
      }
      if (typeof entry.timer === 'object' && entry.timer && 'unref' in entry.timer) entry.timer.unref()
      trailing.set(key, entry)
    },
    pending: () => trailing.size,
    clear() {
      for (const entry of trailing.values()) clearTimeout(entry.timer)
      trailing.clear()
      lastRun.clear()
    },
  }
}
