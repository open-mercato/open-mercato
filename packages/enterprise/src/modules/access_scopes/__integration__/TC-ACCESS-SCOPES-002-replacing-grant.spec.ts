import { expect, test } from '@playwright/test'
import { ALL_ORGANIZATIONS, AccessScopeFixtures, listIds, scopedRequest } from './helpers/accessScopes'

/**
 * TC-ACCESS-SCOPES-002: a replacing grant hides the home company only for the features it covers.
 *
 * Spec: .ai/specs/enterprise/2026-11-20-enterprise-access-scopes.md (Phase 2 integration tests).
 * CRM deals stand in for the spec's "transport" area; CRM people stay governed by the general scope.
 * The user holds deals and people in the home company through the role, and a user grant adds deals
 * in company A. Marking that grant as replacing removes the home company from deals while people
 * keep it.
 *
 * Requires OM_ENABLE_ENTERPRISE_MODULES=true and OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=true.
 */
test.describe('TC-ACCESS-SCOPES-002: replacing grant', () => {
  test('replaces the home company for covered features only', async ({ request, playwright, baseURL }) => {
    test.setTimeout(120_000)
    const fixtures = await AccessScopeFixtures.create(request)
    const api = await playwright.request.newContext({ baseURL })
    try {
      const home = fixtures.homeOrganizationId
      const companyA = await fixtures.organization('A')
      const dealHome = await fixtures.deal(home, 'home')
      const dealA = await fixtures.deal(companyA, 'A')
      const personHome = await fixtures.person(home, 'home')
      const deals = [dealHome, dealA]

      const roleId = await fixtures.role('general', ['customers.deals.view', 'customers.people.view'], [home])
      const user = await fixtures.user('replacing', [roleId])

      const grant = await fixtures.grant({
        subjectKind: 'user',
        subjectId: user.id,
        featurePatterns: ['customers.deals.view'],
        organizationIds: [companyA],
        replacesGeneral: false,
      })

      const additive = await listIds(api, '/api/customers/deals', user.token, deals, { cookie: ALL_ORGANIZATIONS })
      expect(additive.status).toBe(200)
      expect(additive.ids, 'a non-replacing grant adds company A to the home company').toEqual([dealHome, dealA].sort())

      await fixtures.updateGrant(grant.id, { replacesGeneral: true })

      const replaced = await listIds(api, '/api/customers/deals', user.token, deals, { cookie: ALL_ORGANIZATIONS })
      expect(replaced.status).toBe(200)
      expect(replaced.ids, 'the replacing grant removes the home company from deals').toEqual([dealA])

      const homeDeals = await listIds(api, '/api/customers/deals', user.token, deals, { cookie: home })
      expect(homeDeals.status).toBe(200)
      expect(homeDeals.adjusted, 'the home company is no longer a deal company').toBe(true)
      expect(homeDeals.ids).toEqual([dealA])

      const homeDetail = await scopedRequest(api, 'GET', `/api/customers/deals/${dealHome}`, user.token, { header: home })
      expect(homeDetail.status(), 'explicit home company for a deal detail').toBe(403)

      const people = await listIds(api, '/api/customers/people', user.token, [personHome], { cookie: home })
      expect(people.status).toBe(200)
      expect(people.adjusted, 'people keep the home company').toBe(false)
      expect(people.ids).toEqual([personHome])
    } finally {
      await api.dispose()
      await fixtures.cleanup()
    }
  })
})
