import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createCompanyFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['query_index', 'customers', 'sales', 'search', 'auth'] }

type ListItemsResponse = {
  items?: Array<{ id?: string; email?: string; displayName?: string; name?: string }>
}

type GlobalSearchResponse = {
  results?: Array<{ entityId?: string; recordId?: string; url?: string }>
}

test.describe('TC-QIDX-11831: compact search_tokens parity, policy filtering, and schema invariants', () => {
  test('verifies compact schema types, keyed HMAC key_version, policy omissions, cross-source & folded search, sales config search, and superadmin user search', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId, organizationId } = getTokenContext(adminToken)

    const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
    const uniqueWord = `ZephyrCompact${suffix}`
    const longTextWord = `HyperbolicArchitecture${suffix}`
    const paymentCode = `pay_${suffix}`
    const paymentName = `CompactPay ${suffix}`

    let personId: string | null = null
    let companyId: string | null = null
    let paymentMethodId: string | null = null

    try {
      // 1. Create a person with Azerbaijani Əli + cross-source display_name/first_name/last_name
      personId = await createPersonFixture(request, adminToken, {
        firstName: `Əli${suffix}`,
        lastName: `Pricing${suffix}`,
        displayName: `Discuss ${uniqueWord}`,
      })

      // 2. Create a company and attach a long-text description
      companyId = await createCompanyFixture(request, adminToken, `CompactCorp ${suffix}`)
      const updateCompanyRes = await apiRequest(request, 'PUT', '/api/customers/companies', {
        token: adminToken,
        data: {
          id: companyId,
          description: `Enterprise ${longTextWord} summary`,
        },
      })
      expect(updateCompanyRes.ok(), 'Update company fixture description').toBeTruthy()

      // 3. Create a sales payment method to verify sales config `?search=` cutover (buildFieldSearchFilter)
      const paymentRes = await apiRequest(request, 'POST', '/api/sales/payment-methods', {
        token: adminToken,
        data: {
          name: paymentName,
          code: paymentCode,
          description: `Gateway ${uniqueWord}`,
        },
      })
      expect(paymentRes.status(), 'Create sales payment method fixture').toBe(201)
      const paymentBody = await readJsonSafe<{ id?: string }>(paymentRes)
      paymentMethodId = paymentBody?.id ?? null
      expect(paymentMethodId).toBeTruthy()

      // 4. Verify compact schema column types in PostgreSQL
      await withClient(async (client) => {
        const columns = await client.query<{ column_name: string; data_type: string }>(
          `select column_name, data_type
             from information_schema.columns
            where table_schema = current_schema() and table_name = 'search_tokens'
            order by ordinal_position`,
        )
        const typeByColumn = new Map(columns.rows.map((r) => [r.column_name, r.data_type]))
        expect(typeByColumn.get('token_hash')).toBe('bigint')
        expect(typeByColumn.get('entity_id')).toBe('uuid')
        expect(typeByColumn.get('entity_type')).toBe('smallint')
        expect(typeByColumn.get('field')).toBe('smallint')
        expect(typeByColumn.get('key_version')).toBe('smallint')
      })

      // 5. Wait for person & company compact search tokens to be indexed and verify key_version > 0 & policy omissions
      await expect.poll(async () => {
        return withClient(async (client) => {
          const result = await client.query<{ field: string; key_version: number }>(
            `select distinct f.name as field, st.key_version
               from search_tokens st
               join search_token_entity_types et on et.id = st.entity_type
               join search_token_fields f on f.id = st.field
              where et.name = 'customers:customer_entity'
                and st.entity_id = $1::uuid
                and st.tenant_id = $2::uuid
                and st.organization_id = $3::uuid`,
            [personId, tenantId, organizationId],
          )
          return result.rows
        })
      }, { timeout: 30_000, message: 'Wait for compact person search_tokens' }).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ field: 'display_name', key_version: expect.any(Number) }),
        ]),
      )

      await withClient(async (client) => {
        const personTokens = await client.query<{ field: string; key_version: number }>(
          `select distinct f.name as field, st.key_version
             from search_tokens st
             join search_token_entity_types et on et.id = st.entity_type
             join search_token_fields f on f.id = st.field
            where et.name in ('customers:customer_entity', 'customers:customer_person_profile')
              and st.entity_id = $1::uuid
              and st.tenant_id = $2::uuid`,
          [personId, tenantId],
        )
        const fields = personTokens.rows.map((r) => r.field)
        expect(fields).not.toContain('search_text')
        expect(fields).not.toContain('status')
        expect(fields).not.toContain('icon')
        expect(fields).not.toContain('color')
        for (const row of personTokens.rows) {
          expect(Number(row.key_version)).toBeGreaterThan(0)
        }
      })

      // 6. Cross-source multi-word search ("Discuss Pricing<suffix>") + Azerbaijani Ə -> e folding ("Eli<suffix>")
      await expect.poll(async () => {
        const res = await apiRequest(
          request,
          'GET',
          `/api/customers/people?search=${encodeURIComponent(`Discuss Pricing${suffix}`)}&pageSize=20`,
          { token: adminToken },
        )
        const body = await readJsonSafe<ListItemsResponse>(res)
        return (body?.items ?? []).map((item) => item.id)
      }, { timeout: 20_000 }).toContain(personId)

      await expect.poll(async () => {
        const res = await apiRequest(
          request,
          'GET',
          `/api/customers/people?search=${encodeURIComponent(`Eli${suffix}`)}&pageSize=20`,
          { token: adminToken },
        )
        const body = await readJsonSafe<ListItemsResponse>(res)
        return (body?.items ?? []).map((item) => item.id)
      }, { timeout: 20_000 }).toContain(personId)

      // 7. Global token search (TokenSearchStrategy 3-arm UNION ALL) finds the company by full long-text word
      await expect.poll(async () => {
        const params = new URLSearchParams({
          q: longTextWord,
          strategies: 'tokens',
          limit: '20',
        })
        const res = await apiRequest(request, 'GET', `/api/search/search?${params.toString()}`, {
          token: adminToken,
        })
        const body = await readJsonSafe<GlobalSearchResponse>(res)
        return (body?.results ?? []).some(
          (item) => item.recordId === companyId || (typeof item.url === 'string' && companyId != null && item.url.includes(companyId)),
        )
      }, { timeout: 20_000 }).toBe(true)

      // 8. Sales config route `?search=` (buildFieldSearchFilter) returns the payment method
      await expect.poll(async () => {
        const res = await apiRequest(
          request,
          'GET',
          `/api/sales/payment-methods?search=${encodeURIComponent(paymentCode)}&pageSize=20`,
          { token: adminToken },
        )
        const body = await readJsonSafe<ListItemsResponse>(res)
        return (body?.items ?? []).map((item) => item.id)
      }, { timeout: 20_000 }).toContain(paymentMethodId)

      // 9. Superadmin cross-tenant user search works on compact search_tokens
      const usersRes = await apiRequest(
        request,
        'GET',
        `/api/auth/users?search=${encodeURIComponent('admin')}&pageSize=10`,
        { token: superadminToken },
      )
      expect(usersRes.status()).toBe(200)
      const usersBody = await readJsonSafe<ListItemsResponse>(usersRes)
      expect((usersBody?.items ?? []).length).toBeGreaterThan(0)
    } finally {
      await deleteEntityIfExists(request, adminToken, '/api/sales/payment-methods', paymentMethodId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/companies', companyId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
    }
  })
})
