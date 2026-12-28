import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  createCurrencyFixture,
  deleteCurrenciesEntityIfExists,
  generateUniqueCurrencyCode,
} from '@open-mercato/core/helpers/integration/currenciesFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

test.describe('TC-CUR-13899: Currencies options & fetch endpoints isolate home org A from role limited to org B', () => {
  test('returns only org B currencies and fetch configs when actor home is A and role is limited to B', async ({ request }) => {
    test.setTimeout(120_000)

    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await withCredentialIsolatedRequest((login) => getAuthToken(login, 'admin'))
    const { tenantId } = getTokenContext(adminToken)
    const stamp = randomUUID().slice(0, 8)
    const cleanups: Array<() => Promise<void>> = []
    const orgCookie = (orgId: string) => ({ Cookie: `om_selected_org=${orgId}` })

    try {
      const orgA = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA Cur 13899 Org A ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superadminToken, orgA))

      const orgB = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA Cur 13899 Org B ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superadminToken, orgB))

      const codeA = generateUniqueCurrencyCode()
      const codeB = generateUniqueCurrencyCode()

      const curAId = await createCurrencyFixture(request, adminToken, {
        organizationId: orgA,
        tenantId,
        code: codeA,
        name: `Org A Currency ${stamp}`,
        headers: orgCookie(orgA),
      })
      cleanups.push(() =>
        deleteCurrenciesEntityIfExists(request, adminToken, '/api/currencies/currencies', curAId, {
          headers: orgCookie(orgA),
        }),
      )

      const curBId = await createCurrencyFixture(request, adminToken, {
        organizationId: orgB,
        tenantId,
        code: codeB,
        name: `Org B Currency ${stamp}`,
        headers: orgCookie(orgB),
      })
      cleanups.push(() =>
        deleteCurrenciesEntityIfExists(request, adminToken, '/api/currencies/currencies', curBId, {
          headers: orgCookie(orgB),
        }),
      )

      const roleId = await createRoleFixture(request, superadminToken, {
        tenantId,
        name: `qa-cur-13899-orgb-${stamp}`,
      })
      cleanups.push(() => deleteRoleIfExists(request, superadminToken, roleId))
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['currencies.view', 'currencies.rates.view', 'currencies.fetch.view'],
        organizations: [orgB],
      })

      const email = `qa-cur-13899-${stamp}@example.com`
      const password = `Qa1!${randomUUID()}`
      const userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: orgA,
        roles: [roleId],
      })
      cleanups.push(() => deleteUserIfExists(request, superadminToken, userId))

      const actorToken = await withCredentialIsolatedRequest((login) => getAuthToken(login, email, password))

      for (const [label, headers] of [
        ['with org B selected', orgCookie(orgB)],
        ['with no org cookie selected', undefined],
      ] as const) {
        const optionsRes = await apiRequest(request, 'GET', '/api/currencies/currencies/options?limit=100', {
          token: actorToken,
          headers,
        })
        expect(optionsRes.status(), `options ${label}`).toBe(200)
        const optionsBody = await readJsonSafe<{ items?: Array<{ value: string }> }>(optionsRes)
        const optionCodes = (optionsBody?.items ?? []).map((item) => item.value)
        expect(optionCodes, `options should contain org B currency (${label})`).toContain(codeB)
        expect(optionCodes, `options must never leak home org A currency (${label})`).not.toContain(codeA)

        const listRes = await apiRequest(request, 'GET', '/api/currencies/currencies?pageSize=100', {
          token: actorToken,
          headers,
        })
        expect(listRes.status(), `currencies list ${label}`).toBe(200)
        const listBody = await readJsonSafe<{ items?: Array<{ code: string }> }>(listRes)
        const listCodes = (listBody?.items ?? []).map((item) => item.code)
        expect(listCodes, `list should contain org B currency (${label})`).toContain(codeB)
        expect(listCodes, `list must never leak home org A currency (${label})`).not.toContain(codeA)

        const fetchConfigsRes = await apiRequest(request, 'GET', '/api/currencies/fetch-configs', {
          token: actorToken,
          headers,
        })
        expect(fetchConfigsRes.status(), `fetch-configs ${label}`).toBe(200)
        const fetchBody = await readJsonSafe<{ configs?: Array<{ organizationId: string }> }>(fetchConfigsRes)
        for (const config of fetchBody?.configs ?? []) {
          expect(config.organizationId, `fetch config must belong to org B (${label})`).toBe(orgB)
        }
      }

      // Selecting unauthorized home org A must be rejected (403 outsideScope or 422 selectionRejected).
      const rejectedOptions = await apiRequest(request, 'GET', '/api/currencies/currencies/options', {
        token: actorToken,
        headers: orgCookie(orgA),
      })
      expect([403, 422], 'selecting unauthorized home org A on options must be rejected').toContain(rejectedOptions.status())
    } finally {
      for (const cleanup of cleanups.reverse()) {
        await cleanup()
      }
    }
  })
})
