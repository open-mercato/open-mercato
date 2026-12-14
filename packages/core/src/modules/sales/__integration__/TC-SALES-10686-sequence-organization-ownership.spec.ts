import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

const documentCreates = [
  {
    path: '/api/sales/orders',
    data: { currencyCode: 'USD', lines: [{ name: 'QA 10686 line', currencyCode: 'USD', quantity: 1, unitPriceNet: 10, unitPriceGross: 10 }] },
  },
  { path: '/api/sales/quotes', data: { currencyCode: 'USD' } },
  { path: '/api/sales/invoices', data: { currencyCode: 'USD' } },
  { path: '/api/sales/credit-memos', data: { currencyCode: 'USD' } },
] as const

const documentLineTables = [
  'sales_order_lines',
  'sales_quote_lines',
  'sales_invoice_lines',
  'sales_credit_memo_lines',
] as const

const documentTables = ['sales_orders', 'sales_quotes', 'sales_invoices', 'sales_credit_memos'] as const

async function countSequenceRegistryRows(organizationId: string): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query<{ total: number }>(
      'select count(*)::int as total from sales_document_sequences where organization_id = $1',
      [organizationId],
    )
    return result.rows[0]?.total ?? 0
  })
}

async function countDocuments(organizationId: string): Promise<number> {
  return withClient(async (client) => {
    let total = 0
    for (const table of documentTables) {
      const result = await client.query<{ total: number }>(
        `select count(*)::int as total from ${table} where organization_id = $1`,
        [organizationId],
      )
      total += result.rows[0]?.total ?? 0
    }
    return total
  })
}

async function removeNumberingState(organizationIds: string[]): Promise<void> {
  await withClient(async (client) => {
    const removed = await client.query<{ id: string }>(
      'delete from sales_document_sequences where organization_id = any($1::uuid[]) returning id',
      [organizationIds],
    )
    for (const row of removed.rows) {
      await client.query(`drop sequence if exists "sales_docseq_${row.id.replace(/-/g, '').toLowerCase()}"`)
    }
    for (const table of [...documentLineTables, ...documentTables]) {
      await client.query(`delete from ${table} where organization_id = any($1::uuid[])`, [organizationIds])
    }
  })
}

/**
 * TC-SALES-10686: a sales document-number sequence is initialized only for a live organization of
 * the requested tenant. A superadmin passes the command-level organization scope check for any
 * organization id, so the generator's ownership check is the only guard on these paths: each
 * create must answer 403 and leave no `sales_document_sequences` row (and no document) behind.
 */
test.describe('TC-SALES-10686: document-number sequences require a live organization of the tenant', () => {
  test('refuses unknown, foreign-tenant and deleted organizations without writing numbering state', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const tenantId = expectId(getTokenContext(await getAuthToken(request, 'admin')).tenantId, 'Fixture tenant ID')
    const fixture = randomUUID()
    const unknownOrganizationId = randomUUID()
    let foreignTenantId: string | null = null
    let foreignOrganizationId: string | null = null
    let deletedOrganizationId: string | null = null

    try {
      const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `QA 10686 Tenant ${fixture}` },
      })
      expect(tenantResponse.status(), 'foreign tenant fixture should be created').toBe(201)
      foreignTenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'Foreign tenant ID')
      foreignOrganizationId = await createOrganizationFixture(request, superadminToken, {
        tenantId: foreignTenantId,
        name: `QA 10686 Foreign ${fixture}`,
      })
      deletedOrganizationId = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA 10686 Deleted ${fixture}`,
      })
      const deleteResponse = await apiRequest(request, 'DELETE', `/api/directory/organizations?id=${deletedOrganizationId}`, {
        token: superadminToken,
      })
      expect(deleteResponse.ok(), 'organization fixture should be soft-deleted').toBeTruthy()

      const targets = [
        { label: 'unknown organization', organizationId: unknownOrganizationId },
        { label: 'organization of another tenant', organizationId: foreignOrganizationId },
        { label: 'deleted organization', organizationId: deletedOrganizationId },
      ]

      for (const target of targets) {
        for (const document of documentCreates) {
          const response = await apiRequest(request, 'POST', document.path, {
            token: superadminToken,
            data: { ...document.data, tenantId, organizationId: target.organizationId },
          })
          expect(response.status(), `${document.path} for the ${target.label}`).toBe(403)
        }
        expect(await countSequenceRegistryRows(target.organizationId), `no sequence for the ${target.label}`).toBe(0)
        expect(await countDocuments(target.organizationId), `no document for the ${target.label}`).toBe(0)
      }
    } finally {
      const organizationIds = [unknownOrganizationId, foreignOrganizationId, deletedOrganizationId].filter(
        (id): id is string => typeof id === 'string',
      )
      await removeNumberingState(organizationIds).catch(() => undefined)
      await deleteOrganizationIfExists(request, superadminToken, deletedOrganizationId)
      await deleteOrganizationIfExists(request, superadminToken, foreignOrganizationId)
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', foreignTenantId)
    }
  })
})
