import type { FilterOp, ParameterDef } from '@open-mercato/shared/modules/reports/dsl'
import type { BuilderParameterFilter } from '../../../../lib/definition-migrate'

/**
 * Builder helpers for `kind: 'parameter'` filters ("Value >= @min_value"):
 * which parameter kinds fit a field, which operators a bound filter may use,
 * and keeping filters consistent when a parameter is renamed or removed.
 */

export type ParameterKind = ParameterDef['kind']

type FilterLike = { kind: string; field?: string; parameter?: string }
type ParameterLike = { key: string; kind: string }

const NUMERIC_KINDS = new Set(['integer', 'float', 'money', 'number'])
const DATE_KINDS = new Set(['date', 'datetime'])

/** Parameter kinds whose value can be compared with a field of `fieldKind`. */
export function compatibleParameterKinds(fieldKind: string): ParameterKind[] {
  if (NUMERIC_KINDS.has(fieldKind)) return ['number']
  if (DATE_KINDS.has(fieldKind)) return ['date', 'date_range']
  if (fieldKind === 'boolean') return ['boolean']
  if (fieldKind === 'enum') return ['enum', 'string']
  if (fieldKind === 'fk' || fieldKind === 'id') return ['fk', 'string']
  return ['string', 'enum']
}

/** Declared parameters that can bind a filter on a field of `fieldKind`. */
export function compatibleParameters<T extends ParameterLike>(fieldKind: string, parameters: readonly T[]): T[] {
  const kinds = new Set<string>(compatibleParameterKinds(fieldKind))
  return parameters.filter((param) => kinds.has(param.kind))
}

const SCALAR_OPS_BY_FIELD: Array<[(kind: string) => boolean, FilterOp[]]> = [
  [(kind) => NUMERIC_KINDS.has(kind), ['eq', 'ne', 'gt', 'gte', 'lt', 'lte']],
  [(kind) => DATE_KINDS.has(kind), ['eq', 'gt', 'gte', 'lt', 'lte']],
  [(kind) => kind === 'boolean', ['eq']],
  [(kind) => kind === 'enum' || kind === 'fk' || kind === 'id', ['eq', 'ne']],
]
const TEXT_SCALAR_OPS: FilterOp[] = ['eq', 'ne', 'contains', 'starts_with', 'ends_with']

/**
 * Operators a parameter filter may use. A parameter carries one value, so the
 * value-less (`is_null`) and list (`in`) operators are never offered; a date
 * range parameter binds `{ from, to }` and therefore only `between`.
 */
export function parameterFilterOps(fieldKind: string, parameterKind?: string): FilterOp[] {
  if (parameterKind === 'date_range') return ['between']
  for (const [matches, ops] of SCALAR_OPS_BY_FIELD) if (matches(fieldKind)) return ops
  return TEXT_SCALAR_OPS
}

/** Keep `op` when the field / parameter pair allows it, else the first allowed operator. */
export function coerceParameterFilterOp(op: FilterOp, fieldKind: string, parameterKind?: string): FilterOp {
  const ops = parameterFilterOps(fieldKind, parameterKind)
  return ops.includes(op) ? op : ops[0]
}

/** A new parameter filter on `field`, bound to its first compatible parameter; null when none fits. */
export function defaultParameterFilter(
  field: { key: string; kind: string },
  parameters: readonly ParameterLike[],
): BuilderParameterFilter | null {
  const param = compatibleParameters(field.kind, parameters)[0]
  if (!param) return null
  return { kind: 'parameter', field: field.key, op: parameterFilterOps(field.kind, param.kind)[0], parameter: param.key }
}

/** How many filters bind the parameter `key`. */
export function countParameterFilters(filters: readonly FilterLike[], key: string): number {
  return filters.filter((filter) => filter.kind === 'parameter' && filter.parameter === key).length
}

/** Filters without the ones bound to parameter `key`. */
export function removeParameterFilters<T extends FilterLike>(filters: readonly T[], key: string): T[] {
  return filters.filter((filter) => !(filter.kind === 'parameter' && filter.parameter === key))
}

/** Filters with every binding of `from` moved to `to` (a parameter key rename). */
export function renameParameterFilters<T extends FilterLike>(filters: readonly T[], from: string, to: string): T[] {
  if (from === to) return filters.slice()
  return filters.map((filter) => (filter.kind === 'parameter' && filter.parameter === from ? { ...filter, parameter: to } : filter))
}

/** Parameter keys that filters bind but no declaration provides (an unbound filter would widen the run). */
export function undeclaredParameterKeys(filters: readonly FilterLike[], parameters: readonly { key: string }[]): string[] {
  const declared = new Set(parameters.map((param) => param.key))
  const missing: string[] = []
  for (const filter of filters) {
    if (filter.kind !== 'parameter' || !filter.parameter) continue
    if (!declared.has(filter.parameter) && !missing.includes(filter.parameter)) missing.push(filter.parameter)
  }
  return missing
}

/**
 * Where the value picker of a parameter reads its choices: the base-dataset
 * field the parameter is bound to (`GET /api/reports/datasets/:id/values`
 * returns its distinct values with FK labels). Joined fields (`join.field`)
 * are not served by that endpoint, so they have no source.
 */
export function parameterValueSource(
  parameterKey: string,
  filters: readonly FilterLike[],
  datasetId: string | null | undefined,
): { datasetId: string; field: string } | null {
  if (!datasetId) return null
  for (const filter of filters) {
    if (filter.kind !== 'parameter' || filter.parameter !== parameterKey || !filter.field) continue
    if (filter.field.includes('.')) continue
    return { datasetId, field: filter.field }
  }
  return null
}
