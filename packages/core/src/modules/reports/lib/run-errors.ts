import { NextResponse } from 'next/server'
import { ParameterError } from './parameters'
import { UnsupportedFilterError } from './query-translator'
import {
  AggregateBlockedError,
  DatasetNotAggregatableError,
  FieldNotAggregatableError,
  ReportCancelledError,
  ReportTimeoutError,
} from './sql/errors'
import { ReportsBusyError } from './concurrency'
import { AuthoringError } from './authoring'
import { FilterLogicError } from './filter-logic'
import { FormulaError } from './formula'

export type RunErrorBody = {
  error: { code: string; message: string; parameter?: string; parameters?: string[]; fields?: string[]; path?: string; reason?: string }
}

/** HTTP status for a classified run error (400 unless the error carries its own). */
export function runErrorStatus(err: unknown): number {
  if (
    err instanceof DatasetNotAggregatableError ||
    err instanceof FieldNotAggregatableError ||
    err instanceof AggregateBlockedError ||
    err instanceof ReportCancelledError ||
    err instanceof ReportTimeoutError ||
    err instanceof ReportsBusyError
  ) {
    return err.status
  }
  return 400
}

/**
 * Postgres SQLSTATEs raised by a value or aggregation that does not fit the
 * column type (invalid text representation, bad datetime, numeric overflow,
 * no such function / operator). Authoring checks reject these up front; this
 * is the safety net for values bound at run time (parameters, drill and
 * dashboard filters).
 */
const USER_DATA_SQLSTATES = new Set(['22P02', '22007', '22008', '22003', '42883'])

function sqlStateOf(err: unknown): string | null {
  for (let current: unknown = err, depth = 0; current && typeof current === 'object' && depth < 3; depth += 1) {
    const record = current as { code?: unknown; sqlState?: unknown; cause?: unknown }
    for (const candidate of [record.sqlState, record.code]) {
      if (typeof candidate === 'string' && USER_DATA_SQLSTATES.has(candidate)) return candidate
    }
    current = record.cause
  }
  return null
}

/**
 * Classify a user error raised while preparing or running a report.
 * Returns null for anything else (which stays a 500).
 */
export function classifyRunError(err: unknown): RunErrorBody | null {
  if (err instanceof ParameterError) {
    const missing = err.reason === 'required parameter missing'
    return {
      error: {
        code: missing ? 'parameter_required' : 'parameter_invalid',
        message: missing ? `Parameter '${err.parameter}' is required` : `Parameter '${err.parameter}' is invalid: ${err.reason}`,
        parameter: err.parameter,
      },
    }
  }
  if (err instanceof UnsupportedFilterError) {
    return { error: { code: 'unsupported_filter', message: err.message } }
  }
  if (err instanceof FilterLogicError) {
    return { error: { code: 'filter_logic_invalid', message: err.message } }
  }
  if (err instanceof FormulaError || err instanceof AuthoringError) {
    return { error: { code: 'definition_invalid', message: err.message, ...(err instanceof AuthoringError && err.path ? { path: err.path } : {}) } }
  }
  if (err instanceof ReportsBusyError) {
    return { error: { code: err.code, message: err.message } }
  }
  if (err instanceof FieldNotAggregatableError) {
    return { error: { code: err.code, message: err.message, fields: err.fields } }
  }
  if (err instanceof DatasetNotAggregatableError) {
    return { error: { code: err.code, message: err.message, reason: err.reason } }
  }
  if (
    err instanceof AggregateBlockedError ||
    err instanceof ReportCancelledError ||
    err instanceof ReportTimeoutError
  ) {
    return { error: { code: err.code, message: err.message } }
  }
  if (sqlStateOf(err)) {
    return { error: { code: 'definition_invalid', message: 'A filter value or an aggregation does not fit the field type' } }
  }
  return null
}

/** Response for a user error (400, or the aggregation error's own status), or null when the error is not one. */
export function runErrorResponse(err: unknown): Response | null {
  if (err instanceof ReportsBusyError) {
    return NextResponse.json(
      { error: { code: err.code, message: err.message } },
      { status: err.status, headers: { 'Retry-After': String(err.retryAfterSeconds) } },
    )
  }
  const body = classifyRunError(err)
  return body ? NextResponse.json(body, { status: runErrorStatus(err) }) : null
}

export function embedBindingMissingResponse(parameters: string[]): Response {
  return NextResponse.json(
    {
      error: {
        code: 'embed_binding_missing',
        message: 'The host record has no value for a bound parameter; the embed does not run',
        parameters,
      },
    },
    { status: 400 },
  )
}
