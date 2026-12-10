import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCustomerData,
  createFixedTemplateInput,
  createLinkFixture,
  deleteCheckoutEntityIfExists,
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

    try {
      superadminToken = await getAuthToken(request, 'superadmin')
      adminToken = await getAuthToken(request, 'admin')
      const { organizationId } = getTokenContext(adminToken)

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
      await deleteCheckoutEntityIfExists(request, adminToken, 'links', linkId)
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, roleId)
    }
  })
})
