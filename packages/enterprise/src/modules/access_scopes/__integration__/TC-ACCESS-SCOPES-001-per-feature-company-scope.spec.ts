import { expect, test } from '@playwright/test'
import {
  ALL_ORGANIZATIONS,
  AccessScopeFixtures,
  listIds,
  readErrorCode,
  scopedRequest,
} from './helpers/accessScopes'

/**
 * TC-ACCESS-SCOPES-001: per-feature company scope for a coordinator.
 *
 * Spec: .ai/specs/enterprise/2026-11-20-enterprise-access-scopes.md (Phase 2 + Phase 3 integration tests).
 * The spec's "transport coordinator" example has no transport module in this repository, so the
 * scenario uses CRM deals as the governed area (distinct `customers.deals.view` and
 * `customers.deals.manage` features) and CRM people as "everything else".
 *
 * The coordinator role grants deals view/manage and people view in the home company only. The
 * administrator then limits the role assignment: deals edited in companies A and B, deals viewed
 * in company C, everything else kept in the home company.
 *
 * Requires the app to run with OM_ENABLE_ENTERPRISE_MODULES=true and
 * OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=true (folder meta.ts).
 */
test.describe('TC-ACCESS-SCOPES-001: per-feature company scope', () => {
  test('edit in two companies, view in a third, home company everywhere else', async ({ request, playwright, baseURL }) => {
    test.setTimeout(120_000)
    const fixtures = await AccessScopeFixtures.create(request)
    const api = await playwright.request.newContext({ baseURL })
    try {
      const home = fixtures.homeOrganizationId
      const companyA = await fixtures.organization('A')
      const companyB = await fixtures.organization('B')
      const companyC = await fixtures.organization('C')
      const companyD = await fixtures.organization('D')

      const dealHome = await fixtures.deal(home, 'home')
      const dealA = await fixtures.deal(companyA, 'A')
      const dealB = await fixtures.deal(companyB, 'B')
      const dealC = await fixtures.deal(companyC, 'C')
      const dealD = await fixtures.deal(companyD, 'D')
      const personHome = await fixtures.person(home, 'home')
      const personA = await fixtures.person(companyA, 'A')
      const deals = [dealHome, dealA, dealB, dealC, dealD]
      const people = [personHome, personA]

      const roleId = await fixtures.role(
        'coordinator',
        ['customers.deals.view', 'customers.deals.manage', 'customers.people.view'],
        [home],
      )
      const coordinator = await fixtures.user('coordinator', [roleId])
      const token = coordinator.token

      const baseline = await listIds(api, '/api/customers/deals', token, deals, { cookie: ALL_ORGANIZATIONS })
      expect(baseline.status).toBe(200)
      expect(baseline.ids, 'before any grant the role reaches only the home company').toEqual([dealHome].sort())

      const assignment = await fixtures.assignmentSubject(coordinator.id, roleId)
      await fixtures.grant({
        subjectKind: 'role_assignment',
        ...assignment,
        featurePatterns: ['customers.deals.*'],
        organizationIds: [companyA, companyB],
      })
      await fixtures.grant({
        subjectKind: 'role_assignment',
        ...assignment,
        featurePatterns: ['customers.deals.view'],
        organizationIds: [companyC],
      })
      await fixtures.grant({
        subjectKind: 'role_assignment',
        ...assignment,
        featurePatterns: null,
        organizationIds: null,
      })

      const grantList = await fixtures.request.fetch(
        `/api/access_scopes/grants?subjectKind=role_assignment&subjectId=${assignment.subjectId}&roleId=${assignment.roleId}`,
        { headers: { Authorization: `Bearer ${fixtures.adminToken}` } },
      )
      expect(grantList.status()).toBe(200)
      expect(((await grantList.json()) as { items: unknown[] }).items).toHaveLength(3)

      const allDeals = await listIds(api, '/api/customers/deals', token, deals, { cookie: ALL_ORGANIZATIONS })
      expect(allDeals.status).toBe(200)
      expect(allDeals.ids, 'All organizations lists deals of every company where deals are viewable')
        .toEqual([dealHome, dealA, dealB, dealC].sort())
      expect(allDeals.adjusted).toBe(false)

      const allPeople = await listIds(api, '/api/customers/people', token, people, { cookie: ALL_ORGANIZATIONS })
      expect(allPeople.status).toBe(200)
      expect(allPeople.ids, 'people stay in the home company').toEqual([personHome])

      const viewOnlyCompany = await listIds(api, '/api/customers/deals', token, deals, { cookie: companyC })
      expect(viewOnlyCompany.status).toBe(200)
      expect(viewOnlyCompany.adjusted).toBe(false)
      expect(viewOnlyCompany.ids).toEqual([dealC])

      const outsideCompany = await listIds(api, '/api/customers/deals', token, deals, { cookie: companyD })
      expect(outsideCompany.status).toBe(200)
      expect(outsideCompany.adjusted, 'a preferred company outside the deal scope is adjusted').toBe(true)
      expect(outsideCompany.ids).toEqual([dealHome])

      const peopleInA = await listIds(api, '/api/customers/people', token, people, { cookie: companyA })
      expect(peopleInA.status).toBe(200)
      expect(peopleInA.adjusted, 'company A is outside the people scope').toBe(true)
      expect(peopleInA.ids).toEqual([personHome])

      const detailC = await scopedRequest(api, 'GET', `/api/customers/deals/${dealC}`, token, { cookie: ALL_ORGANIZATIONS })
      expect(detailC.status(), 'deal detail in the view-only company').toBe(200)
      const detailD = await scopedRequest(api, 'GET', `/api/customers/deals/${dealD}`, token, { cookie: ALL_ORGANIZATIONS })
      expect(detailD.status(), 'deal detail outside every grant is not found').toBe(404)

      const writeA = await scopedRequest(api, 'PUT', '/api/customers/deals', token, { cookie: companyA }, {
        id: dealA,
        title: `QA access scopes A edited ${fixtures.marker}`,
      })
      expect(writeA.status(), 'deal edit in an editable company').toBe(200)

      const adjustedWrite = await scopedRequest(api, 'PUT', '/api/customers/deals', token, { cookie: companyC }, {
        id: dealC,
        title: `QA access scopes C edited ${fixtures.marker}`,
      })
      expect(adjustedWrite.status(), 'write with a view-only preferred company').toBe(409)
      expect(await readErrorCode(adjustedWrite)).toBe('ORGANIZATION_SELECTION_ADJUSTED')

      const foreignWrite = await scopedRequest(api, 'PUT', '/api/customers/deals', token, { header: companyC }, {
        id: dealC,
        title: `QA access scopes C edited ${fixtures.marker}`,
      })
      expect(foreignWrite.status(), 'write with an explicit view-only company').toBe(403)
      expect(await readErrorCode(foreignWrite)).toBe('ORGANIZATION_OUTSIDE_SCOPE')

      const foreignRead = await scopedRequest(api, 'GET', `/api/customers/deals?ids=${dealD}`, token, { header: companyD })
      expect(foreignRead.status(), 'read with an explicit company outside the scope').toBe(403)
      expect(await readErrorCode(foreignRead)).toBe('ORGANIZATION_OUTSIDE_SCOPE')

      const explicitRead = await listIds(api, '/api/customers/deals', token, deals, { header: companyC })
      expect(explicitRead.status).toBe(200)
      expect(explicitRead.ids).toEqual([dealC])
    } finally {
      await api.dispose()
      await fixtures.cleanup()
    }
  })
})
