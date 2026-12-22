/**
 * Typed errors raised by the reports SQL aggregation builder. Each carries
 * the API `code` and HTTP `status` the run routes answer with.
 */

export class DatasetNotAggregatableError extends Error {
  readonly code = 'dataset_not_aggregatable' as const
  readonly status = 422
  readonly reason: string
  constructor(reason: string, message?: string) {
    super(message ?? `Dataset cannot be aggregated in SQL: ${reason}`)
    this.reason = reason
  }
}

/** A row-dropping `*.queried` subscriber or query-level enricher exists without `aggregateSafe: true` (D3). */
export class AggregateNotRowSafeError extends DatasetNotAggregatableError {
  readonly blockers: string[]
  constructor(entity: string, blockers: string[]) {
    super('not_row_safe', `Entity '${entity}' has result-modifying query extensions that are not marked aggregateSafe: ${blockers.join(', ')}`)
    this.blockers = blockers
  }
}

export class FieldNotAggregatableError extends Error {
  readonly code = 'field_not_aggregatable' as const
  readonly status = 400
  readonly fields: string[]
  constructor(fields: string[], reason: string) {
    super(`Fields cannot be grouped, aggregated or range-filtered (${reason}): ${fields.join(', ')}`)
    this.fields = fields
  }
}

export class AggregateBlockedError extends Error {
  readonly code = 'query_blocked' as const
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

export class ReportCancelledError extends Error {
  readonly code = 'report_cancelled' as const
  readonly status = 499
  constructor() {
    super('Report run was cancelled')
  }
}

export class ReportTimeoutError extends Error {
  readonly code = 'report_timeout' as const
  readonly status = 504
  readonly timeoutMs: number
  constructor(timeoutMs: number) {
    super(`Report run exceeded the statement timeout of ${timeoutMs} ms`)
    this.timeoutMs = timeoutMs
  }
}

export type AggregateUserError =
  | DatasetNotAggregatableError
  | FieldNotAggregatableError
  | AggregateBlockedError
  | ReportCancelledError
  | ReportTimeoutError

export function isAggregateUserError(err: unknown): err is AggregateUserError {
  return (
    err instanceof DatasetNotAggregatableError ||
    err instanceof FieldNotAggregatableError ||
    err instanceof AggregateBlockedError ||
    err instanceof ReportCancelledError ||
    err instanceof ReportTimeoutError
  )
}
