import { gatedQuantile } from './stats.mjs'

export function escapeCell(value) {
  if (value === null || value === undefined || value === '') return '–'
  return String(value).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

export function markdownTable(headers, rows) {
  if (!rows.length) return '_No data._\n'
  const head = `| ${headers.map(escapeCell).join(' | ')} |`
  const divider = `|${headers.map(() => '---').join('|')}|`
  const body = rows.map((row) => `| ${row.map(escapeCell).join(' | ')} |`)
  return [head, divider, ...body].join('\n').concat('\n')
}

export function formatMs(value) {
  if (value === null || value === undefined || Number.isNaN(value)) return null
  if (value >= 10000) return `${(value / 1000).toFixed(1)} s`
  if (value >= 100) return `${Math.round(value)}`
  return value.toFixed(1)
}

export function formatMsUnit(value) {
  const text = formatMs(value)
  if (text === null) return null
  return text.endsWith(' s') ? text : `${text} ms`
}

export function formatCounts(counts) {
  const entries = Object.entries(counts ?? {})
  if (!entries.length) return null
  return entries.map(([key, count]) => `${key === '0' ? '0 (no response)' : key}×${count}`).join(', ')
}

export function formatPct(value, digits = 2) {
  if (value === null || value === undefined || Number.isNaN(value)) return null
  return `${(value * 100).toFixed(digits)}%`
}

export function formatDelta(value) {
  if (value === null || value === undefined || Number.isNaN(value)) return null
  const sign = value > 0 ? '+' : ''
  return `${sign}${(value * 100).toFixed(1)}%`
}

export function formatBytes(value) {
  if (value === null || value === undefined || Number.isNaN(value)) return null
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let amount = value
  let unit = 0
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024
    unit += 1
  }
  return `${amount.toFixed(unit ? 1 : 0)} ${units[unit]}`
}

export function formatUnit(value, unit) {
  if (value === null || value === undefined) return null
  if (unit === 'bytes') return formatBytes(value)
  if (unit === 'ratio') return formatPct(value, 1)
  if (unit === 'seconds') return formatMsUnit(value * 1000)
  if (unit === 'cores') return value.toFixed(2)
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

export function referenceMark(p95, referenceMs) {
  if (p95 === null || p95 === undefined || !referenceMs) return ''
  return p95 > referenceMs ? 'over ref' : ''
}

function tagNote(row, readP95Ms) {
  const notes = []
  if (row.group === 'read' && referenceMark(gatedQuantile(row, 'p95'), readP95Ms)) notes.push('over ref')
  if (row.censored) notes.push(`censored (${row.censoredCount ?? '≥1'} at the client timeout)`)
  if (row.failed > 0) notes.push(`failed ${row.failed}${row.failedP50 !== null && row.failedP50 !== undefined ? ` (p50 ${formatMsUnit(row.failedP50)})` : ''}: ${formatCounts(Object.fromEntries(Object.entries(row.statusCounts ?? {}).filter(([status]) => status !== '409'))) ?? 'status unknown'}`)
  return notes.join('; ')
}

export function tagTableRows(tagRows, { readP95Ms, serverRows = null } = {}) {
  const server = serverRows ? new Map(serverRows.map((row) => [`${row.name}\u0000${row.step}`, row])) : null
  return tagRows.map((row) => {
    const serverRow = server?.get(`${row.name}\u0000${row.step}`) ?? null
    return [
      row.name,
      row.group,
      row.step,
      row.count,
      formatMs(row.p50),
      formatMs(gatedQuantile(row, 'p95')),
      formatMs(gatedQuantile(row, 'p99')),
      formatMs(row.max),
      ...(server ? [formatMs(serverRow?.p50), formatMs(gatedQuantile(serverRow, 'p95')), serverRow?.count ?? null] : []),
      row.slow === undefined ? null : row.slow,
      formatPct(row.errorRate),
      formatPct(row.conflictRate),
      tagNote(row, readP95Ms),
    ]
  })
}

export const TAG_TABLE_HEADERS = ['Tag', 'Group', 'Step', 'n ok', 'p50 ms', 'p95 ms', 'p99 ms', 'Max ms', 'Slow > 10 s', 'Errors', 'Conflicts', 'Notes']

export function tagTableHeaders({ server = false } = {}) {
  if (!server) return TAG_TABLE_HEADERS
  return [...TAG_TABLE_HEADERS.slice(0, 8), 'Server p50 ms', 'Server p95 ms', 'Server n', ...TAG_TABLE_HEADERS.slice(8)]
}

export function stepTableRows(steps) {
  return steps.map((step) => [
    step.step,
    step.targetVus ?? null,
    step.observedMaxVus ?? step.vus,
    step.requests,
    step.throughput === null || step.throughput === undefined ? null : step.throughput.toFixed(1),
    formatMs(step.readP50),
    formatMs(step.readCount === undefined ? step.readP95 : gatedQuantile({ count: step.readCount, p95: step.readP95 }, 'p95')),
    formatPct(step.errorRate),
    formatCounts(step.statusCounts),
    step.startedAt,
  ])
}

export const STEP_TABLE_HEADERS = ['Step', 'Target VUs', 'Observed max VUs', 'Requests', 'Req/s', 'Read p50 ms', 'Read p95 ms', 'Errors', 'Failed and conflict statuses', 'Started']

export function resourceTableRows(resources) {
  const rows = []
  const windows = new Set((resources?.metrics ?? []).flatMap((metric) => metric.rows.map((row) => row.window)))
  const singleStep = [...windows].filter((name) => name.startsWith('step ')).length === 1
  for (const metric of resources?.metrics ?? []) {
    for (const row of metric.rows) {
      if (row.samples === 0) continue
      if (singleStep && row.window.startsWith('step ')) continue
      rows.push([metric.label, row.label, row.window, formatUnit(row.avg, metric.unit), formatUnit(row.max, metric.unit)])
    }
  }
  return rows
}

export const RESOURCE_TABLE_HEADERS = ['Metric', 'Series', 'Window', 'Avg', 'Peak']

export function statementRows(statements) {
  return statements.map((statement) => [
    statement.queryid,
    statement.calls,
    formatMs(statement.total_exec_time),
    formatMs(statement.mean_exec_time),
    statement.rows,
    statement.callsPerRequest === undefined || statement.callsPerRequest === null ? null : statement.callsPerRequest.toFixed(2),
    `\`${String(statement.query ?? '').replace(/\s+/g, ' ').slice(0, 160)}\``,
  ])
}

export const STATEMENT_TABLE_HEADERS = ['queryid', 'Calls', 'Total ms', 'Mean ms', 'Rows', 'Calls/req', 'Statement']
