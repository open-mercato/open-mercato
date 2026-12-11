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
    const channelCode = `ch_${suffix}`
    const channelName = `CompactChannel ${suffix}`

    let personId: string | null = null
    let companyId: string | null = null
    let channelId: string | null = null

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

      // 3. Create a sales channel to verify sales config `?search=` cutover (buildFieldSearchFilter)
      const channelRes = await apiRequest(request, 'POST', '/api/sales/channels', {
        token: adminToken,
        data: {
          name: channelName,
          code: channelCode,
          description: `Channel ${uniqueWord}`,
        },
      })
      expect(channelRes.status(), 'Create sales channel fixture').toBe(201)
      const channelBody = await readJsonSafe<{ id?: string }>(channelRes)
      channelId = channelBody?.id ?? null
      expect(channelId).toBeTruthy()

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
        expect(typeByColumn.get('field')).toBe('integer')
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

      // 8. Sales config route `?search=` (buildFieldSearchFilter) returns the channel
      await expect.poll(async () => {
        const res = await apiRequest(
          request,
          'GET',
          `/api/sales/channels?search=${encodeURIComponent(channelCode)}&pageSize=20`,
          { token: adminToken },
        )
        const body = await readJsonSafe<ListItemsResponse>(res)
        return (body?.items ?? []).map((item) => item.id)
      }, { timeout: 20_000 }).toContain(channelId)

      // 8b. Cross-domain HKDF check (#11995): when `customers:customer_entity.display_name` is encrypted
      //     for this tenant, `uniqueWord` in encrypted `display_name` vs plaintext `sales:sales_channel.description`
      //     must produce disjoint `token_hash` sets while sharing the same `key_version`.
      await expect.poll(async () => {
        return withClient(async (client) => {
          const result = await client.query<{ cnt: string }>(
            `select count(*)::text as cnt
               from search_tokens st
               join search_token_entity_types et on et.id = st.entity_type
               join search_token_fields f on f.id = st.field
              where et.name = 'sales:sales_channel'
                and f.name = 'description'
                and st.entity_id = $1::uuid
                and st.tenant_id = $2::uuid`,
            [channelId, tenantId],
          )
          return Number(result.rows[0]?.cnt ?? 0)
        })
      }, { timeout: 20_000, message: 'Wait for sales_channel description compact tokens' }).toBeGreaterThan(0)

      await withClient(async (client) => {
        const encMapRes = await client.query<{ fields_json: Array<{ field?: string }> | null }>(
          `select fields_json
             from encryption_maps
            where entity_id = 'customers:customer_entity'
              and tenant_id = $1::uuid
              and is_active = true
              and deleted_at is null`,
          [tenantId],
        )
        const displayNameEncrypted = encMapRes.rows.some((row) =>
          Array.isArray(row.fields_json) && row.fields_json.some((entry) => entry?.field === 'display_name'),
        )
        if (!displayNameEncrypted) return

        const [personHashesRes, channelHashesRes] = await Promise.all([
          client.query<{ token_hash: string; key_version: number }>(
            `select st.token_hash::text as token_hash, st.key_version
               from search_tokens st
               join search_token_entity_types et on et.id = st.entity_type
               join search_token_fields f on f.id = st.field
              where et.name = 'customers:customer_entity'
                and f.name = 'display_name'
                and st.entity_id = $1::uuid
                and st.tenant_id = $2::uuid`,
            [personId, tenantId],
          ),
          client.query<{ token_hash: string; key_version: number }>(
            `select st.token_hash::text as token_hash, st.key_version
               from search_tokens st
               join search_token_entity_types et on et.id = st.entity_type
               join search_token_fields f on f.id = st.field
              where et.name = 'sales:sales_channel'
                and f.name = 'description'
                and st.entity_id = $1::uuid
                and st.tenant_id = $2::uuid`,
            [channelId, tenantId],
          ),
        ])
        expect(personHashesRes.rows.length).toBeGreaterThan(0)
        expect(channelHashesRes.rows.length).toBeGreaterThan(0)
        const channelHashSet = new Set(channelHashesRes.rows.map((r) => r.token_hash))
        for (const row of personHashesRes.rows) {
          expect(channelHashSet.has(row.token_hash)).toBe(false)
        }
        const personVersions = new Set(personHashesRes.rows.map((r) => Number(r.key_version)))
        const channelVersions = new Set(channelHashesRes.rows.map((r) => Number(r.key_version)))
        expect(Array.from(personVersions)).toEqual(Array.from(channelVersions))
      })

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
      await deleteEntityIfExists(request, adminToken, '/api/sales/channels', channelId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/companies', companyId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
    }
  })
})
