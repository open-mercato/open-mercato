import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'

/**
 * Isomorphic (browser + server) hash of the query-shaping part of a report
 * definition. The builder re-runs the preview only when this hash changes;
 * display-only edits (column formats, chart type / colours / labels, column
 * order) re-render from the rows it already has.
 */

function stableStringify(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']'
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + stableStringify(record[key])).join(',') + '}'
}

/** 64-bit FNV-1a as two 32-bit halves (no `node:crypto`, so the builder can use it). */
function fnv1a64(text: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0xcbf29ce4
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ (code + index), 0x01000193) >>> 0
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}

/** The query-shaping projection of a definition (display-only keys dropped, column order normalized). */
export function queryShapeOf(definition: ReportDefinition): Record<string, unknown> {
  switch (definition.type) {
    case 'flat_list':
      return {
        type: definition.type,
        fields: [...definition.fields].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
        filters: definition.filters,
        sort: definition.sort,
        limit: definition.limit,
      }
    case 'grouped':
      return {
        type: definition.type,
        fields: [...definition.fields].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
        groupBy: definition.groupBy,
        granularity: definition.granularity,
        rollup: definition.rollup,
        having: definition.having,
        otherBucket: definition.otherBucket,
        measures: definition.measures,
        filters: definition.filters,
        sort: definition.sort,
        limit: definition.limit,
      }
    case 'pivot':
      return {
        type: definition.type,
        rows: definition.rows,
        cols: definition.cols,
        granularity: definition.granularity,
        value: definition.value,
        filters: definition.filters,
      }
    case 'chart':
      return {
        type: definition.type,
        xField: definition.chart?.xField,
        yFields: definition.chart?.yFields,
        groupBy: definition.groupBy,
        granularity: definition.granularity,
        having: definition.having,
        otherBucket: definition.otherBucket,
        measures: definition.measures,
        filters: definition.filters,
        limit: definition.limit,
      }
    case 'summary':
      return { type: definition.type, measures: definition.measures, filters: definition.filters }
  }
}

/**
 * Hash of everything that changes the rows a preview returns: dataset,
 * query-shaping definition keys, parameter values and declarations.
 */
export function queryShapeHash(input: {
  datasetId: string
  definition: ReportDefinition
  params?: Record<string, unknown>
  parameters?: unknown[]
}): string {
  return fnv1a64(
    stableStringify({
      datasetId: input.datasetId,
      shape: queryShapeOf(input.definition),
      params: input.params ?? {},
      parameters: input.parameters ?? [],
    }),
  )
}
