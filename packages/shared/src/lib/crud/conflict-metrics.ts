import {
  getTelemetryRuntime,
  recordTelemetryMetric,
  type TelemetryMetricLabels,
} from '../telemetry/runtime'
import { OPTIMISTIC_LOCK_CONFLICT_CODE } from './optimistic-lock-headers'

export const CRUD_CONFLICT_METRIC_NAME = 'om.crud.conflict' as const
export const CRUD_CONFLICT_METRIC_UNIT = '{conflict}' as const
export const RECORD_LOCK_CONFLICT_CODE = 'record_lock_conflict' as const

export type CrudConflictKind =
  | 'optimistic_lock'
  | 'record_lock'
  | 'unique_violation'
  | 'foreign_key_violation'

export type CrudConflictPath = 'crud' | 'command'

export function resolveGuardConflictKind(
  status: number | undefined,
  body: Record<string, unknown> | undefined,
): Extract<CrudConflictKind, 'optimistic_lock' | 'record_lock'> | null {
  if (status !== 409) return null
  const code = typeof body?.code === 'string' ? body.code : null
  if (code === OPTIMISTIC_LOCK_CONFLICT_CODE) return 'optimistic_lock'
  if (code === RECORD_LOCK_CONFLICT_CODE) return 'record_lock'
  return null
}

/**
 * Emit a single `om.crud.conflict` counter increment via the shared telemetry
 * runtime bridge. No-op (`false`) when telemetry is disabled. Sink failures are
 * isolated and reported so telemetry never disrupts an HTTP 409 conflict path.
 */
export function recordCrudConflict(
  kind: CrudConflictKind,
  resourceKind?: string | null,
  path: CrudConflictPath = 'crud',
): boolean {
  const labels: TelemetryMetricLabels = { kind, path }
  const rawResourceKind = typeof resourceKind === 'string' ? resourceKind.trim() : ''
  const normalizedResourceKind = rawResourceKind && rawResourceKind !== 'resource' ? rawResourceKind : ''
  if (normalizedResourceKind) {
    labels['resource.kind'] = normalizedResourceKind
  }
  try {
    return recordTelemetryMetric({
      kind: 'counter',
      name: CRUD_CONFLICT_METRIC_NAME,
      value: 1,
      unit: CRUD_CONFLICT_METRIC_UNIT,
      labels,
    })
  } catch (err) {
    try {
      getTelemetryRuntime()?.reportError(err, {
        module: 'crud',
        code: 'crud.conflict_metric_failed',
        attributes: {
          conflictKind: kind,
          path,
          resourceKind: normalizedResourceKind || undefined,
        },
      })
    } catch {}
    return false
  }
}
