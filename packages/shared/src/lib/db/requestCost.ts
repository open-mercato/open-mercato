import { parseBooleanToken } from '../boolean'
import { getRequestScopeSlot } from '../di/request-scope'
import {
  REQUEST_COST_HEADER,
  REQUEST_COST_TABLES_HEADER,
  formatRequestCost,
  formatRequestCostTables,
  type RequestCost,
} from './requestCostFormat'

export { REQUEST_COST_HEADER, REQUEST_COST_TABLES_HEADER, parseRequestCost, type RequestCost } from './requestCostFormat'

type RequestCostTally = {
  statements: number
  containers: number
  schemaProbes: number
  byTable: Map<string, number>
}

const REQUEST_COST_SLOT = Symbol.for('open-mercato.db.requestCost')
const SCHEMA_PROBE_PATTERN = /\b(?:information_schema|pg_catalog)\b/i
const STATEMENT_TABLE_PATTERN = /\b(?:from|into|update|join)\s+(?:"?[\w$]+"?\s*\.\s*)?"?([\w$]+)"?/i
const LEADING_KEYWORD_PATTERN = /^\s*([a-z]+)/i

/**
 * Per-request statement and container accounting for the request budgets in the integration
 * suite (#8993). On only when `OM_INTEGRATION_TEST` is set, so normal deployments never count
 * anything or expose the headers. It records table names, never SQL text or parameter values.
 */
export function isRequestCostTrackingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBooleanToken(env.OM_INTEGRATION_TEST) === true
}

function currentTally(): RequestCostTally | null {
  if (!isRequestCostTrackingEnabled()) return null
  return getRequestScopeSlot<RequestCostTally>(REQUEST_COST_SLOT, () => ({
    statements: 0,
    containers: 0,
    schemaProbes: 0,
    byTable: new Map(),
  }))
}

/** The table a statement reads or writes first, or its leading keyword in parentheses (`(begin)`). */
export function resolveStatementTable(sql: string): string {
  const table = STATEMENT_TABLE_PATTERN.exec(sql)?.[1]
  if (table) return table.toLowerCase()
  const keyword = LEADING_KEYWORD_PATTERN.exec(sql)?.[1]
  return keyword ? `(${keyword.toLowerCase()})` : '(unknown)'
}

export function recordRequestStatement(sql: string): void {
  const tally = currentTally()
  if (!tally) return
  tally.statements += 1
  if (SCHEMA_PROBE_PATTERN.test(sql)) tally.schemaProbes += 1
  const table = resolveStatementTable(sql)
  tally.byTable.set(table, (tally.byTable.get(table) ?? 0) + 1)
}

export function recordRequestContainer(): void {
  const tally = currentTally()
  if (tally) tally.containers += 1
}

export function readRequestCost(): RequestCost | null {
  const tally = currentTally()
  if (!tally) return null
  return {
    statements: tally.statements,
    containers: tally.containers,
    schemaProbes: tally.schemaProbes,
    byTable: Object.fromEntries(tally.byTable),
  }
}

/** Report the current request's cost on its response; a no-op unless tracking is enabled. */
export function attachRequestCostHeaders(response: Response): Response {
  const cost = readRequestCost()
  if (!cost) return response
  const headers: Array<[string, string]> = [
    [REQUEST_COST_HEADER, formatRequestCost(cost)],
    [REQUEST_COST_TABLES_HEADER, formatRequestCostTables(cost.byTable)],
  ]
  try {
    for (const [name, value] of headers) response.headers.set(name, value)
    return response
  } catch {
    const copied = new Headers(response.headers)
    for (const [name, value] of headers) copied.set(name, value)
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers: copied })
  }
}

type QueryableClient = { query: (...args: unknown[]) => unknown }
type ClientSource = { on(event: 'connect', listener: (client: object) => void): unknown }

const COUNTED_CLIENT = Symbol.for('open-mercato.db.requestCost.countedClient')

function readStatementText(args: unknown[]): string | null {
  const [first] = args
  if (typeof first === 'string') return first
  if (first && typeof first === 'object' && typeof (first as { text?: unknown }).text === 'string') {
    return (first as { text: string }).text
  }
  return null
}

/** Count every statement a pool's clients run toward the request that runs it. */
export function countPoolStatementsPerRequest(pool: ClientSource): void {
  if (!isRequestCostTrackingEnabled()) return
  pool.on('connect', (client) => {
    const marked = client as QueryableClient & { [COUNTED_CLIENT]?: true }
    if (marked[COUNTED_CLIENT] || typeof marked.query !== 'function') return
    marked[COUNTED_CLIENT] = true
    const query = marked.query
    marked.query = function countedQuery(this: unknown, ...args: unknown[]) {
      const text = readStatementText(args)
      if (text !== null) recordRequestStatement(text)
      return query.apply(this, args)
    }
  })
}
