import type { EntityId } from '../../modules/entities'
import type { QueryEngine, QueryOptions, QueryResult } from './types'

/** @internal Only buffered export continuations can discard the list total and metadata. */
export type ExportPage<T> = Pick<QueryResult<T>, 'items' | 'customFieldDefinitions'>

type ReadExportPage = <T>(entity: EntityId, options: QueryOptions) => Promise<ExportPage<T>>

const exportContinuation = Symbol.for('openMercato.query.exportContinuation')
type EngineWithExportContinuation = QueryEngine & {
  [exportContinuation]?: { owner: QueryEngine; query: QueryEngine['query']; read: ReadExportPage }
}

/** @internal Registered by built-in engines whose row execution can run independently. */
export function registerExportContinuation(engine: QueryEngine, read: ReadExportPage): void {
  Object.defineProperty(engine, exportContinuation, { value: { owner: engine, query: engine.query, read } })
}

/** @internal Keep page one and extension pipelines on the ordinary query contract. */
export function queryExportContinuation<T = unknown>(
  engine: QueryEngine,
  entity: EntityId,
  options: QueryOptions,
): Promise<ExportPage<T>> {
  const capability = Object.hasOwn(engine, exportContinuation)
    ? (engine as EngineWithExportContinuation)[exportContinuation]
    : undefined
  // A proxy can forward both the registration and query method while still needing its own receiver.
  if (
    capability?.owner === engine && capability.query === engine.query &&
    (options.page?.page ?? 1) > 1 && !options.extensions && options.omitAutomaticTenantOrgScope !== true
  ) {
    return capability.read<T>(entity, options)
  }
  return engine.query<T>(entity, options)
}
