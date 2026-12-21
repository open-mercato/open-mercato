import type { EntityId } from '../../modules/entities'
import type { QueryEngine, QueryOptions, QueryResult } from './types'
import type { ScopedIdRead } from './scoped-id-read-batch'

/** @internal Only buffered export continuations can discard the list total and metadata. */
export type ExportPage<T> = Pick<QueryResult<T>, 'items' | 'customFieldDefinitions' | 'meta'>

type ReadExportPage = <T>(entity: EntityId, options: QueryOptions, readIds?: ScopedIdRead) => Promise<ExportPage<T>>
type ExportContinuation = { query: QueryEngine['query']; read: ReadExportPage }

// Standalone builds can load multiple copies of the shared package in one process.
const registryKey = Symbol.for('@open-mercato/shared.queryExportContinuations.v1')
const globals = globalThis as typeof globalThis & {
  [registryKey]?: WeakMap<QueryEngine, ExportContinuation>
}
const continuations = globals[registryKey] ??= new WeakMap<QueryEngine, ExportContinuation>()

/** @internal Registered by built-in engines whose row execution can run independently. */
export function registerExportContinuation(
  engine: QueryEngine,
  originalQuery: QueryEngine['query'],
  read: ReadExportPage,
): void {
  continuations.set(engine, { query: originalQuery, read })
}

/** @internal Keep page one and extension pipelines on the ordinary query contract unless opted in for keyset scans. */
export function queryExportContinuation<T = unknown>(
  engine: QueryEngine,
  entity: EntityId,
  options: QueryOptions,
  continuationOptions?: { allowPageOne?: boolean; readIds?: ScopedIdRead },
): Promise<ExportPage<T>> {
  const capability = continuations.get(engine)
  const query = engine.query<T>
  const pageEligible = continuationOptions?.allowPageOne === true || (options.page?.page ?? 1) > 1
  if (
    capability?.query === query &&
    pageEligible && !options.extensions && options.omitAutomaticTenantOrgScope !== true
  ) {
    const readIds = continuationOptions?.readIds
    return readIds ? capability.read<T>(entity, options, readIds) : capability.read<T>(entity, options)
  }
  return Reflect.apply(query, engine, [entity, options])
}
