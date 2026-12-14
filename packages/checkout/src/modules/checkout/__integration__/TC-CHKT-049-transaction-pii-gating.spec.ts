import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createOrganizationFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
  setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  createCustomerData,
  createFixedTemplateInput,
  createLinkFixture,
  listCheckoutTransactions,
  submitPayLink,
} from './helpers/fixtures'

export const integrationMeta = { dependsOnModules: ['checkout', 'search', 'entities'] }

type GlobalSearchResponse = {
  results?: Array<{
    entityId?: string
    recordId?: string
    presenter?: { title?: string; subtitle?: string } | null
  }>
}

test.describe('TC-CHKT-049: Checkout transaction PII gating across search and relation options', () => {
  test('blocks payer PII exposure and search oracles for checkout.view callers without checkout.viewPii', async ({ request }) => {
    test.setTimeout(60_000)
    let superadminToken: string | null = null
    let adminToken: string | null = null
    let linkId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    let foreignOrganizationId: string | null = null
    let foreignUserId: string | null = null
    let fixtureScope: ReturnType<typeof getTokenContext> | null = null

    try {
      superadminToken = await getAuthToken(request, 'superadmin')
      adminToken = await getAuthToken(request, 'admin')
      fixtureScope = getTokenContext(adminToken)
      const { organizationId } = fixtureScope

      const suffix = randomUUID().slice(0, 8)
      const uniqueFirstName = `Jan${suffix}`
      const uniqueLastName = `Kowalski${suffix}`
      const uniqueEmail = `jan.kowalski.${suffix}@example.test`

      roleId = await createRoleFixture(request, superadminToken, { name: `checkout-nopii-${suffix}` })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['checkout.view', 'search.global', 'entities.definitions.view'],
      })

      const viewerEmail = `checkout-nopii-${suffix}@example.test`
      const viewerPassword = `Test-${randomUUID()}!`
      userId = await createUserFixture(request, superadminToken, {
        email: viewerEmail,
        password: viewerPassword,
        organizationId,
        roles: [roleId],
      })
      const viewerToken = await getAuthToken(request, viewerEmail, viewerPassword)

      const link = await createLinkFixture(
        request,
        adminToken,
        createFixedTemplateInput({ status: 'active' }),
      )
      linkId = link.id

      const submitResponse = await submitPayLink(request, link.slug, {
        customerData: createCustomerData({
          firstName: uniqueFirstName,
          lastName: uniqueLastName,
          email: uniqueEmail,
        }),
        acceptedLegalConsents: {},
        amount: 49.99,
      })
      expect(submitResponse.status()).toBe(201)
      const submitBody = (await readJsonSafe<{ transactionId?: string }>(submitResponse)) ?? {}
      const transactionId = submitBody.transactionId
      expect(typeof transactionId === 'string' && transactionId.length > 0).toBeTruthy()

      // Wait until the transaction is indexed so negative assertions for the non-PII user cannot pass vacuously.
      await expect
        .poll(
          async () => {
            const params = new URLSearchParams({
              q: uniqueLastName,
              entityTypes: 'checkout:checkout_transaction',
              limit: '10',
            })
            const response = await apiRequest(request, 'GET', `/api/search/search/global?${params.toString()}`, {
              token: adminToken!,
            })
            if (!response.ok()) return `status:${response.status()}`
            const body = (await readJsonSafe<GlobalSearchResponse>(response)) ?? {}
            const match = body.results?.find(
              (item) => item.entityId === 'checkout:checkout_transaction' && item.recordId === transactionId,
            )
            return match ? 'indexed' : 'pending'
          },
          { timeout: 30_000 },
        )
        .toBe('indexed')

      // 1. Global search must not return checkout_transaction results or payer PII without checkout.viewPii.
      for (const query of [uniqueLastName, uniqueEmail]) {
        const params = new URLSearchParams({ q: query, limit: '20' })
        const response = await apiRequest(request, 'GET', `/api/search/search/global?${params.toString()}`, {
          token: viewerToken,
        })
        expect(response.status()).toBe(200)
        const body = (await readJsonSafe<GlobalSearchResponse>(response)) ?? {}
        const results = body.results ?? []
        expect(results.some((item) => item.entityId === 'checkout:checkout_transaction')).toBe(false)
        expect(JSON.stringify(results)).not.toContain(uniqueEmail)
        expect(JSON.stringify(results)).not.toContain(uniqueLastName)
      }

      const explicitEntitySearch = await apiRequest(
        request,
        'GET',
        `/api/search/search/global?${new URLSearchParams({ q: uniqueLastName, entityTypes: 'checkout:checkout_transaction' }).toString()}`,
        { token: viewerToken },
      )
      expect(explicitEntitySearch.status()).toBe(200)
      const explicitBody = (await readJsonSafe<GlobalSearchResponse>(explicitEntitySearch)) ?? {}
      expect(explicitBody.results ?? []).toEqual([])

      // 2. Transactions list search must work for PII-authorized callers and refuse PII search oracles for non-PII callers.
      const adminListByEmail = await listCheckoutTransactions(
        request,
        adminToken,
        new URLSearchParams({ search: uniqueEmail }).toString(),
      )
      expect(adminListByEmail.canViewPii).toBe(true)
      expect(adminListByEmail.items.some((item) => item.id === transactionId && item.email === uniqueEmail)).toBe(true)

      for (const piiQuery of [uniqueEmail, uniqueLastName, uniqueFirstName]) {
        const viewerList = await listCheckoutTransactions(
          request,
          viewerToken,
          new URLSearchParams({ search: piiQuery }).toString(),
        )
        expect(viewerList.canViewPii).toBe(false)
        expect(viewerList.total).toBe(0)
        expect(viewerList.items).toEqual([])
      }

      const viewerListById = await listCheckoutTransactions(
        request,
        viewerToken,
        new URLSearchParams({ search: transactionId! }).toString(),
      )
      expect(viewerListById.canViewPii).toBe(false)
      expect(viewerListById.total).toBe(1)
      expect(viewerListById.items[0]).toMatchObject({
        id: transactionId,
        email: null,
        firstName: null,
        lastName: null,
        phone: null,
        customerData: null,
      })

      foreignOrganizationId = await createOrganizationFixture(request, superadminToken, {
        tenantId: fixtureScope.tenantId,
        name: `checkout-pii-foreign-${suffix}`,
      })
      const foreignEmail = `checkout-pii-foreign-${suffix}@example.test`
      const foreignPassword = `Test-${randomUUID()}!`
      foreignUserId = await createUserFixture(request, superadminToken, {
        email: foreignEmail,
        password: foreignPassword,
        organizationId: foreignOrganizationId,
        roles: [],
      })
      await setUserAclVisibility(request, superadminToken, {
        userId: foreignUserId,
        organizations: [foreignOrganizationId],
        features: ['checkout.view', 'checkout.viewPii', 'entities.definitions.view'],
      })
      const foreignToken = await getAuthToken(request, foreignEmail, foreignPassword)
      expect(getTokenContext(foreignToken).organizationId).toBe(foreignOrganizationId)

      for (const search of [transactionId!, uniqueEmail]) {
        const foreignListResponse = await apiRequest(
          request,
          'GET',
          `/api/checkout/transactions?${new URLSearchParams({ search }).toString()}`,
          { token: foreignToken, headers: { Cookie: `om_selected_org=${foreignOrganizationId}` } },
        )
        expect(foreignListResponse.status()).toBe(200)
        await expect(readJsonSafe(foreignListResponse)).resolves.toMatchObject({
          canViewPii: true,
          total: 0,
          items: [],
        })
      }
      const foreignRelationResponse = await apiRequest(
        request,
        'GET',
        `/api/entities/relations/options?${new URLSearchParams({
          entityId: 'checkout:checkout_transaction',
          ids: transactionId!,
        }).toString()}`,
        { token: foreignToken, headers: { Cookie: `om_selected_org=${foreignOrganizationId}` } },
      )
      expect(foreignRelationResponse.status()).toBe(200)
      await expect(foreignRelationResponse.json()).resolves.toEqual({ items: [] })

      // 3. Relation options must reject email label extraction and fall back to non-PII id only.
      const relationEmailResponse = await apiRequest(
        request,
        'GET',
        `/api/entities/relations/options?${new URLSearchParams({
          entityId: 'checkout:checkout_transaction',
          labelField: 'email',
          ids: transactionId!,
        }).toString()}`,
        { token: viewerToken },
      )
      expect(relationEmailResponse.status()).toBe(400)

      const relationDefaultResponse = await apiRequest(
        request,
        'GET',
        `/api/entities/relations/options?${new URLSearchParams({
          entityId: 'checkout:checkout_transaction',
          ids: transactionId!,
        }).toString()}`,
        { token: viewerToken },
      )
      expect(relationDefaultResponse.status()).toBe(200)
      await expect(relationDefaultResponse.json()).resolves.toEqual({
        items: [{ value: transactionId, label: transactionId }],
      })
    } finally {
      try {
        if (linkId && fixtureScope) {
          const { tenantId, organizationId } = fixtureScope
          try {
            await drainIntegrationQueue('events')
          } finally {
            await withClient(async (client) => {
              const { rows: transactions } = await client.query<{ id: string }>(
                'SELECT id FROM checkout_transactions WHERE link_id = $1 AND tenant_id = $2 AND organization_id = $3',
                [linkId, tenantId, organizationId],
              )
              const transactionIds = transactions.map((transaction) => transaction.id)
              const { rows: gateways } = await client.query<{ id: string }>(
                'SELECT id FROM gateway_transactions WHERE payment_id = ANY($1::uuid[]) AND tenant_id = $2 AND organization_id = $3',
                [transactionIds, tenantId, organizationId],
              )
              const gatewayIds = gateways.map((gateway) => gateway.id)
              const gatewayScope = [gatewayIds, tenantId, organizationId]
              await client.query(
                'DELETE FROM gateway_session_initializations WHERE gateway_transaction_id = ANY($1::uuid[]) AND tenant_id = $2 AND organization_id = $3',
                gatewayScope,
              )
              await client.query(
                'DELETE FROM gateway_payment_operations WHERE transaction_id = ANY($1::uuid[]) AND tenant_id = $2 AND organization_id = $3',
                gatewayScope,
              )
              await client.query(
                'DELETE FROM gateway_transactions WHERE id = ANY($1::uuid[]) AND tenant_id = $2 AND organization_id = $3',
                gatewayScope,
              )
              const indexScope = [[linkId, ...transactionIds], tenantId, organizationId]
              await client.query(
                'DELETE FROM entity_indexes WHERE entity_type IN ($4, $5) AND entity_id = ANY($1::text[]) AND tenant_id = $2 AND organization_id = $3',
                [...indexScope, 'checkout:checkout_link', 'checkout:checkout_transaction'],
              )
              for (const tableName of ['search_tokens', 'search_tokens_v2', 'search_tokens_legacy'] as const) {
                const { rows: [table] } = await client.query<{ name: string | null }>(
                  'SELECT to_regclass($1)::text AS name',
                  [tableName],
                )
                if (!table?.name) continue
                await client.query(
                  `DELETE FROM ${tableName} WHERE entity_id::text = ANY($1::text[]) AND tenant_id = $2 AND organization_id = $3`,
                  indexScope,
                )
              }
              await client.query(
                'DELETE FROM checkout_transactions WHERE id = ANY($1::uuid[]) AND link_id = $4 AND tenant_id = $2 AND organization_id = $3',
                [transactionIds, tenantId, organizationId, linkId],
              )
              await client.query(
                'DELETE FROM checkout_links WHERE id = $1 AND tenant_id = $2 AND organization_id = $3',
                [linkId, tenantId, organizationId],
              )
            })
          }
        }
      } finally {
        try {
          try {
            await deleteUserIfExists(request, superadminToken, foreignUserId)
          } finally {
            await deleteOrganizationIfExists(request, superadminToken, foreignOrganizationId)
          }
        } finally {
          try {
            await deleteUserIfExists(request, superadminToken, userId)
          } finally {
            await deleteRoleIfExists(request, superadminToken, roleId)
          }
        }
      }
    }
  })
})
