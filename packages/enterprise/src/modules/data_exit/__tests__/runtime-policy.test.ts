import { asValue, createContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { loadDataExitPlan } from '../lib/runtime'
import { readTableBatch } from '../lib/tableJsonExporter'

const ENTITY = 'contacts:contact'
const TENANT = '11111111-1111-4111-8111-111111111111'
const PARENT = '22222222-2222-4222-8222-222222222222'
const CHILD = '33333333-3333-4333-8333-333333333333'

jest.mock('@open-mercato/shared/lib/modules/registry', () => ({ getModules: () => [], tryGetModules: () => [] }))
jest.mock('@open-mercato/shared/modules/registry', () => ({
  getDefaultEncryptionMaps: () => [{
    entityId: 'contacts:contact',
    fields: [{ field: 'contact', hashField: 'defaultLookup' }],
  }],
}))
jest.mock('../lib/inventory', () => ({
  buildTableInventory: () => [{
    entityId: 'contacts:contact',
    moduleId: 'contacts',
    tableName: 'contacts',
    columns: ['id', 'tenant_id', 'organization_id', 'contact', 'contact_lookup', 'custom_index', 'default_lookup'],
    primaryKey: ['id'],
    relations: [],
  }],
  getCachedPhysicalSchema: jest.fn(),
  reconcileWithPhysicalSchema: (tables: unknown) => tables,
  listUnmappedTenantTables: () => [],
}))

it.each([
  { organizationId: PARENT, omitted: ['contact_lookup', 'default_lookup'] },
  { organizationId: null, omitted: ['contact_lookup', 'custom_index', 'default_lookup'] },
])('denies scoped persisted lookup hashes in both archive modes for $organizationId', async ({ organizationId, omitted }) => {
  const policies = [
    { entity_id: ENTITY, tenant_id: TENANT, organization_id: PARENT, fields_json: [{ field: 'contact', hashField: 'contactLookup' }] },
    { entity_id: ENTITY, tenant_id: TENANT, organization_id: CHILD, fields_json: [{ field: 'contact', hashField: 'customIndex' }] },
  ]
  const em = {
    execute: async (sql: string, params: unknown[]) => {
      if (sql.includes('select distinct')) {
        return policies
          .filter((policy) => !organizationId || policy.organization_id === organizationId)
          .map((policy) => ({ entityId: ENTITY, organizationId: policy.organization_id }))
      }
      return policies.filter((policy) => params.length === 2 || policy.organization_id === params[2])
    },
    getConnection: () => ({}),
  } as unknown as EntityManager
  const tenantEncryptionService = new TenantDataEncryptionService(em, { defaultEncryptionMaps: [] })
  const container = createContainer().register({ em: asValue(em), tenantEncryptionService: asValue(tenantEncryptionService) })
  const scope = { tenantId: TENANT, organizationId }
  const { plan, encryptionMaps } = await loadDataExitPlan(container, { scope })
  const planned = plan.items.find((item) => item.kind === 'table' && item.entityId === ENTITY)
  if (planned?.kind !== 'table') throw new Error('[internal] Expected contacts in the export plan')
  expect(plan.omittedColumns[ENTITY]).toEqual(omitted)
  expect(encryptionMaps.maps).toContainEqual({ entityId: ENTITY, organizationId: PARENT, keyScope: 'tenant', fields: ['contact'] })
  if (!organizationId) {
    expect(encryptionMaps.maps).toContainEqual({ entityId: ENTITY, organizationId: CHILD, keyScope: 'tenant', fields: ['contact'] })
  }
  expect(JSON.stringify(encryptionMaps)).not.toMatch(/contactLookup|customIndex|defaultLookup/)
  for (const mode of ['plain', 'encrypted'] as const) {
    const exec = jest.fn(async (_sql: string) => [{
      id: 'test', tenant_id: TENANT, organization_id: PARENT, contact: 'contact',
      contact_lookup: 'forbidden', custom_index: 'other-organization', default_lookup: 'forbidden',
    }])
    const batch = await readTableBatch({
      exec, plan: planned.plan, scope, mode, after: null, limit: 10, decrypt: async (_entityId, row) => row,
    })
    for (const column of omitted) {
      expect(exec.mock.calls[0][0]).not.toContain(`"${column}"`)
      expect(batch.rows[0]).not.toHaveProperty(column)
    }
  }
})
