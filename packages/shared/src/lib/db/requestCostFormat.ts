export const REQUEST_COST_HEADER = 'x-om-request-cost'
export const REQUEST_COST_TABLES_HEADER = 'x-om-request-cost-tables'

const MAX_TABLES_HEADER_LENGTH = 2048

export type RequestCost = {
  statements: number
  containers: number
  schemaProbes: number
  byTable: Record<string, number>
}

export function formatRequestCost(cost: RequestCost): string {
  return `statements=${cost.statements};containers=${cost.containers};schemaProbes=${cost.schemaProbes}`
}

export function sortRequestCostTables(byTable: Record<string, number>): Array<[string, number]> {
  return Object.entries(byTable).sort(([leftTable, leftCount], [rightTable, rightCount]) =>
    rightCount - leftCount || leftTable.localeCompare(rightTable),
  )
}

export function formatRequestCostTables(byTable: Record<string, number>): string {
  let formatted = ''
  for (const [table, count] of sortRequestCostTables(byTable)) {
    const entry = `${table}=${count}`
    const next = formatted ? `${formatted},${entry}` : entry
    if (next.length > MAX_TABLES_HEADER_LENGTH) break
    formatted = next
  }
  return formatted
}

function readCount(fields: Map<string, string>, name: string): number | null {
  const field = fields.get(name)
  if (field === undefined || !/^\d+$/.test(field)) return null
  const value = Number(field)
  return Number.isSafeInteger(value) ? value : null
}

/** Parse the cost headers an integration-mode server attaches; `null` when they are absent or malformed. */
export function parseRequestCost(costHeader: string | null | undefined, tablesHeader?: string | null): RequestCost | null {
  if (!costHeader) return null
  const fields = new Map(
    costHeader.split(';').map((field) => {
      const [name, value = ''] = field.split('=')
      return [name.trim(), value.trim()] as [string, string]
    }),
  )
  const statements = readCount(fields, 'statements')
  const containers = readCount(fields, 'containers')
  const schemaProbes = readCount(fields, 'schemaProbes')
  if (statements === null || containers === null || schemaProbes === null) return null
  const byTable: Record<string, number> = {}
  for (const entry of (tablesHeader ?? '').split(',')) {
    const separator = entry.lastIndexOf('=')
    if (separator <= 0) continue
    const count = Number(entry.slice(separator + 1))
    if (Number.isInteger(count) && count > 0) byTable[entry.slice(0, separator)] = count
  }
  return { statements, containers, schemaProbes, byTable }
}
