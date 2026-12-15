import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'

export type PgQueryClient = {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>
}

export interface RetainedRowAllowlistRule {
  table: string
  rowId: string
  retentionReason: string
  column: string
  /**
   * Required for jsonb/json columns (and optional for JSON-in-text columns).
   * Every leaf path containing the marker MUST be in this exact allowlist.
   */
  allowedLeafPaths?: readonly string[]
}

export interface OperationalTableException {
  table: string
  retentionSpec: string
  windowDays: number
  justification: string
}

export interface ResidueHit {
  table: string
  column: string
  dataType: string
  rowId: string
  matchedLeafPaths: string[]
  disallowedLeafPaths: string[]
  classification: 'disallowed' | 'allowlisted_retained' | 'operational_exception'
  ruleNote?: string
}

export interface ResidueScanResult {
  marker: string
  scannedTables: string[]
  scannedColumnCount: number
  hits: ResidueHit[]
  violations: ResidueHit[]
  allowlistedHits: ResidueHit[]
  operationalHits: ResidueHit[]
}

export interface ResidueScanOptions {
  marker: string
  allowlist?: readonly RetainedRowAllowlistRule[]
  operationalExceptions?: readonly OperationalTableException[]
  client?: PgQueryClient
}

/**
 * VAT Directive 2006/112/EC Art. 226 buyer-block leaf paths retained on commercial
 * sales orders under `legal_retention` (mirrors `sales/lib/privacy.ts`).
 */
export const VAT_ART226_CUSTOMER_SNAPSHOT_LEAF_PATHS = [
  'customer.displayName',
  'customer.firstName',
  'customer.lastName',
  'customer.personProfile.firstName',
  'customer.personProfile.lastName',
  'customer.companyProfile.legalName',
  'customer.legalName',
] as const

export const VAT_ART226_ADDRESS_SNAPSHOT_LEAF_PATHS = [
  'name',
  'companyName',
  'addressLine1',
  'addressLine2',
  'line1',
  'line2',
  'buildingNumber',
  'flatNumber',
  'city',
  'region',
  'postalCode',
  'country',
] as const

export const VAT_ART226_DOCUMENT_ADDRESS_COLUMNS = [
  'name',
  'company_name',
  'address_line1',
  'address_line2',
  'building_number',
  'flat_number',
  'city',
  'region',
  'postal_code',
  'country',
] as const

const SCANNABLE_DATA_TYPES = ['text', 'character varying', 'jsonb', 'json'] as const
const STRUCTURED_DATA_TYPES = new Set<string>(['jsonb', 'json'])

/**
 * Safely quotes a PostgreSQL identifier (schema, table, or column name).
 */
export function quotePgIdent(identifier: string): string {
  if (!identifier || identifier.includes('\0')) {
    throw new Error(`Invalid PostgreSQL identifier: ${JSON.stringify(identifier)}`)
  }
  return `"${identifier.replaceAll('"', '""')}"`
}

/**
 * Escapes LIKE/ILIKE metacharacters (`\`, `%`, `_`) so marker matching is exact.
 */
export function escapeLikePattern(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
}

/**
 * Recursively collects every leaf dot-path (and object key) inside a parsed JSON value
 * whose string representation contains `marker` (case-insensitive).
 */
export function collectMatchingLeafPaths(value: unknown, marker: string, prefix = ''): string[] {
  const markerLower = marker.toLowerCase()
  const matches: string[] = []

  const visit = (node: unknown, currentPath: string): void => {
    if (node === null || node === undefined) return
    if (typeof node === 'string') {
      if (node.toLowerCase().includes(markerLower)) {
        matches.push(currentPath || '$')
      }
      return
    }
    if (typeof node === 'number' || typeof node === 'boolean') {
      if (String(node).toLowerCase().includes(markerLower)) {
        matches.push(currentPath || '$')
      }
      return
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        visit(node[i], currentPath ? `${currentPath}[${i}]` : `[${i}]`)
      }
      return
    }
    if (typeof node === 'object') {
      for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
        const nextPath = currentPath ? `${currentPath}.${key}` : key
        if (key.toLowerCase().includes(markerLower)) {
          matches.push(`${nextPath}.<key>`)
        }
        visit(child, nextPath)
      }
    }
  }

  visit(value, prefix)
  return Array.from(new Set(matches)).sort()
}

export function validateStructuredLeafPaths(
  rawValue: unknown,
  marker: string,
  allowedLeafPaths: readonly string[],
): { matchedLeafPaths: string[]; disallowedLeafPaths: string[]; parseError?: string } {
  let parsed: unknown = rawValue
  if (typeof rawValue === 'string') {
    try {
      parsed = JSON.parse(rawValue)
    } catch {
      return {
        matchedLeafPaths: ['$'],
        disallowedLeafPaths: ['$'],
        parseError: 'Value could not be parsed as structured JSON',
      }
    }
  }

  const matchedLeafPaths = collectMatchingLeafPaths(parsed, marker)
  const allowedSet = new Set(allowedLeafPaths)
  const disallowedLeafPaths = matchedLeafPaths.filter((leafPath) => !allowedSet.has(leafPath))
  return { matchedLeafPaths, disallowedLeafPaths }
}

type ColumnInfo = {
  tableName: string
  columnName: string
  dataType: string
}

async function discoverPublicColumns(client: PgQueryClient): Promise<Map<string, ColumnInfo[]>> {
  const result = await client.query<{
    table_name: string
    column_name: string
    data_type: string
  }>(
    `select c.table_name, c.column_name, c.data_type
       from information_schema.columns c
       inner join information_schema.tables t
         on t.table_schema = c.table_schema
        and t.table_name = c.table_name
      where c.table_schema = 'public'
        and t.table_type = 'BASE TABLE'
        and c.data_type = any($1::text[])
      order by c.table_name asc, c.ordinal_position asc`,
    [Array.from(SCANNABLE_DATA_TYPES)],
  )

  const byTable = new Map<string, ColumnInfo[]>()
  for (const row of result.rows) {
    const list = byTable.get(row.table_name) ?? []
    list.push({
      tableName: row.table_name,
      columnName: row.column_name,
      dataType: row.data_type,
    })
    byTable.set(row.table_name, list)
  }
  return byTable
}

async function discoverPrimaryKeyColumns(client: PgQueryClient): Promise<Map<string, string[]>> {
  const result = await client.query<{
    table_name: string
    column_name: string
  }>(
    `select cls.relname as table_name, att.attname as column_name
       from pg_constraint con
       inner join pg_class cls on cls.oid = con.conrelid
       inner join pg_namespace nsp on nsp.oid = cls.relnamespace
       inner join unnest(con.conkey) with ordinality as key_col(attnum, ord) on true
       inner join pg_attribute att on att.attrelid = cls.oid and att.attnum = key_col.attnum
      where nsp.nspname = 'public'
        and con.contype = 'p'
      order by cls.relname asc, key_col.ord asc`,
  )

  const pkMap = new Map<string, string[]>()
  for (const row of result.rows) {
    const cols = pkMap.get(row.table_name) ?? []
    cols.push(row.column_name)
    pkMap.set(row.table_name, cols)
  }
  return pkMap
}

function extractRowId(row: Record<string, unknown>, pkColumns: readonly string[]): string {
  if (pkColumns.length === 0) {
    return `ctid=${String(row.__om_scan_ctid__ ?? 'unknown')}`
  }
  if (pkColumns.length === 1) {
    return String(row[pkColumns[0]] ?? 'null')
  }
  return pkColumns.map((col) => `${col}=${String(row[col] ?? 'null')}`).join(',')
}

function classifyHit(
  table: string,
  column: string,
  dataType: string,
  rowId: string,
  rawValue: unknown,
  marker: string,
  allowlist: readonly RetainedRowAllowlistRule[],
  operationalExceptions: readonly OperationalTableException[],
): ResidueHit {
  const isStructured = STRUCTURED_DATA_TYPES.has(dataType)
  const matchingRules = allowlist.filter(
    (rule) => rule.table === table && rule.rowId === rowId && rule.column === column,
  )

  if (matchingRules.length > 0) {
    const mergedLeafPaths = matchingRules.flatMap((rule) => rule.allowedLeafPaths ?? [])
    const requiresStructuredCheck =
      isStructured || matchingRules.some((rule) => rule.allowedLeafPaths !== undefined)

    if (requiresStructuredCheck) {
      if (mergedLeafPaths.length === 0) {
        const matchedLeafPaths = collectMatchingLeafPaths(rawValue, marker)
        return {
          table,
          column,
          dataType,
          rowId,
          matchedLeafPaths: matchedLeafPaths.length > 0 ? matchedLeafPaths : ['$'],
          disallowedLeafPaths: matchedLeafPaths.length > 0 ? matchedLeafPaths : ['$'],
          classification: 'disallowed',
          ruleNote: 'Structured column allowlist rule omitted allowedLeafPaths',
        }
      }
      const checked = validateStructuredLeafPaths(rawValue, marker, mergedLeafPaths)
      const matched = checked.matchedLeafPaths.length > 0 ? checked.matchedLeafPaths : ['$']
      if (!checked.parseError && checked.disallowedLeafPaths.length === 0 && checked.matchedLeafPaths.length > 0) {
        return {
          table,
          column,
          dataType,
          rowId,
          matchedLeafPaths: matched,
          disallowedLeafPaths: [],
          classification: 'allowlisted_retained',
          ruleNote: matchingRules.map((r) => r.retentionReason).join(','),
        }
      }
      return {
        table,
        column,
        dataType,
        rowId,
        matchedLeafPaths: matched,
        disallowedLeafPaths: checked.disallowedLeafPaths.length > 0 ? checked.disallowedLeafPaths : matched,
        classification: 'disallowed',
        ruleNote: checked.parseError ?? `Disallowed structured leaf path(s) on retained row (${matchingRules.map((r) => r.retentionReason).join(',')})`,
      }
    }

    return {
      table,
      column,
      dataType,
      rowId,
      matchedLeafPaths: [],
      disallowedLeafPaths: [],
      classification: 'allowlisted_retained',
      ruleNote: matchingRules.map((r) => r.retentionReason).join(','),
    }
  }

  const operationalException = operationalExceptions.find((entry) => entry.table === table)
  if (operationalException) {
    const matchedLeafPaths = isStructured ? collectMatchingLeafPaths(rawValue, marker) : []
    return {
      table,
      column,
      dataType,
      rowId,
      matchedLeafPaths,
      disallowedLeafPaths: [],
      classification: 'operational_exception',
      ruleNote: `${operationalException.retentionSpec} (${operationalException.windowDays}d): ${operationalException.justification}`,
    }
  }

  const matchedLeafPaths = isStructured ? collectMatchingLeafPaths(rawValue, marker) : []
  return {
    table,
    column,
    dataType,
    rowId,
    matchedLeafPaths,
    disallowedLeafPaths: isStructured ? (matchedLeafPaths.length > 0 ? matchedLeafPaths : ['$']) : [],
    classification: 'disallowed',
  }
}

async function runScanWithClient(
  client: PgQueryClient,
  options: Omit<ResidueScanOptions, 'client'>,
): Promise<ResidueScanResult> {
  const marker = options.marker.trim()
  if (!marker) {
    throw new Error('scanPublicSchemaResidue requires a non-empty per-run marker')
  }
  const allowlist = options.allowlist ?? []
  const operationalExceptions = options.operationalExceptions ?? []
  const likeParam = `%${escapeLikePattern(marker)}%`
  const markerLower = marker.toLowerCase()

  const [columnsByTable, pkByTable] = await Promise.all([
    discoverPublicColumns(client),
    discoverPrimaryKeyColumns(client),
  ])

  const scannedTables = Array.from(columnsByTable.keys()).sort()
  let scannedColumnCount = 0
  const hits: ResidueHit[] = []

  for (const tableName of scannedTables) {
    const columns = columnsByTable.get(tableName) ?? []
    if (columns.length === 0) continue
    scannedColumnCount += columns.length

    const pkColumns = pkByTable.get(tableName) ?? []
    const selectParts: string[] = []
    const selectedColumnNames = new Set<string>()

    if (pkColumns.length === 0) {
      selectParts.push('ctid::text as "__om_scan_ctid__"')
    } else {
      for (const pkCol of pkColumns) {
        if (!selectedColumnNames.has(pkCol)) {
          selectedColumnNames.add(pkCol)
          selectParts.push(`${quotePgIdent(pkCol)}`)
        }
      }
    }

    const whereClauses: string[] = []
    for (const col of columns) {
      const quotedCol = quotePgIdent(col.columnName)
      if (!selectedColumnNames.has(col.columnName)) {
        selectedColumnNames.add(col.columnName)
        selectParts.push(quotedCol)
      }
      whereClauses.push(`${quotedCol}::text ILIKE $1 ESCAPE '\\'`)
    }

    const sql = `select ${selectParts.join(', ')} from ${quotePgIdent('public')}.${quotePgIdent(tableName)} where ${whereClauses.join(' or ')}`
    const rows = (await client.query<Record<string, unknown>>(sql, [likeParam])).rows

    for (const row of rows) {
      const rowId = extractRowId(row, pkColumns)
      for (const col of columns) {
        const rawValue = row[col.columnName]
        if (rawValue === null || rawValue === undefined) continue

        const isStructured = STRUCTURED_DATA_TYPES.has(col.dataType)
        let containsMarker = false
        if (isStructured) {
          const serialized = typeof rawValue === 'string' ? rawValue : JSON.stringify(rawValue)
          containsMarker = typeof serialized === 'string' && serialized.toLowerCase().includes(markerLower)
        } else {
          containsMarker = String(rawValue).toLowerCase().includes(markerLower)
        }

        if (!containsMarker) continue
        hits.push(
          classifyHit(
            tableName,
            col.columnName,
            col.dataType,
            rowId,
            rawValue,
            marker,
            allowlist,
            operationalExceptions,
          ),
        )
      }
    }
  }

  return {
    marker,
    scannedTables,
    scannedColumnCount,
    hits,
    violations: hits.filter((hit) => hit.classification === 'disallowed'),
    allowlistedHits: hits.filter((hit) => hit.classification === 'allowlisted_retained'),
    operationalHits: hits.filter((hit) => hit.classification === 'operational_exception'),
  }
}

export async function scanPublicSchemaResidue(options: ResidueScanOptions): Promise<ResidueScanResult> {
  if (options.client) {
    return runScanWithClient(options.client, options)
  }
  return withClient((client) => runScanWithClient(client, options))
}

export function formatResidueViolations(result: ResidueScanResult): string {
  if (result.violations.length === 0) {
    return `Zero disallowed residue hits for marker "${result.marker}" across ${result.scannedTables.length} public tables (${result.scannedColumnCount} columns).`
  }

  const lines = [
    `Schema-wide residue scan found ${result.violations.length} disallowed hit(s) for marker "${result.marker}" across ${result.scannedTables.length} public tables (${result.scannedColumnCount} columns):`,
  ]
  for (const hit of result.violations) {
    const leafSuffix =
      hit.disallowedLeafPaths.length > 0
        ? ` disallowed leaf path(s): ${hit.disallowedLeafPaths.join(', ')}`
        : ''
    const noteSuffix = hit.ruleNote ? ` [${hit.ruleNote}]` : ''
    lines.push(
      `  - table=${hit.table} column=${hit.column} (${hit.dataType}) row=${hit.rowId}${leafSuffix}${noteSuffix}`,
    )
  }
  return lines.join('\n')
}

export function assertZeroResidueViolations(result: ResidueScanResult): void {
  if (result.violations.length > 0) {
    throw new Error(formatResidueViolations(result))
  }
}
