export type EncryptionMapRow = {
  entity_id: string
  tenant_id: string | null
  organization_id: string | null
  fields_json: unknown
}

export type EncryptionMapRead = {
  /** `entity`: one entity's policy; `batch`: listed entities; `scope`: every entity of one scope. */
  kind: 'entity' | 'batch' | 'scope'
  entityIds: string[] | null
  tenantId: string | null
  organizationId: string | null
  /** A tenant-wide read: every organization of the tenant, not one organization. */
  allOrganizations: boolean
}

/** Decode the parameters of a `TenantDataEncryptionService` read of `encryption_maps`. */
export function parseEncryptionMapRead(sql: string, params: readonly unknown[] = []): EncryptionMapRead {
  let entityIds: string[] | null = null
  let scope = params
  let kind: EncryptionMapRead['kind'] = 'scope'
  const batch = /entity_id in \(([^)]*)\)/.exec(sql)
  if (batch) {
    const count = batch[1].split(',').length
    entityIds = params.slice(0, count).map(String)
    scope = params.slice(count)
    kind = 'batch'
  } else if (/entity_id = \?/.test(sql)) {
    entityIds = [String(params[0])]
    scope = params.slice(1)
    kind = 'entity'
  }
  const hasTenantParam = /tenant_id (?:=|is not distinct from) \?/.test(sql)
  const hasOrgParam = /organization_id = \?/.test(sql)
  let index = 0
  const tenantId = hasTenantParam ? ((scope[index++] ?? null) as string | null) : null
  const organizationId = hasOrgParam ? ((scope[index++] ?? null) as string | null) : null
  const allOrganizations = !hasOrgParam
  return {
    kind,
    entityIds,
    tenantId,
    organizationId,
    allOrganizations,
  }
}

/** The rows a read returns, with the scope filter of the real statement, in table order. */
export function selectEncryptionMapRows<Row extends EncryptionMapRow>(rows: readonly Row[], read: EncryptionMapRead): Row[] {
  return rows.filter((row) => {
    if (read.entityIds && !read.entityIds.includes(row.entity_id)) return false
    if (row.tenant_id === null && row.organization_id === null) return true
    if (row.tenant_id !== read.tenantId) return false
    if (read.allOrganizations) return true
    return row.organization_id === null || row.organization_id === read.organizationId
  })
}

/** An `execute` that answers every `encryption_maps` read the service issues from `readRows()`. */
export function createEncryptionMapsExecutor<Row extends EncryptionMapRow>(readRows: () => readonly Row[]) {
  return async (sql: string, params: readonly unknown[] = []): Promise<Row[]> =>
    selectEncryptionMapRows(readRows(), parseEncryptionMapRead(sql, params))
}
