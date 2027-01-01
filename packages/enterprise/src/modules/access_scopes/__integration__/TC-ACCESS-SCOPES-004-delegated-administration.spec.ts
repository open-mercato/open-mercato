import { expect, test } from '@playwright/test'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { expectOperation, redoOk, skipIfUndoTestsDisabled, undoByToken, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'
import { ALL_ORGANIZATIONS, AccessScopeFixtures, listIds, readErrorCode } from './helpers/accessScopes'

/**
 * TC-ACCESS-SCOPES-004: a delegated administrator limits a scope and cannot escalate.
 *
 * Spec: .ai/specs/enterprise/2026-11-20-enterprise-access-scopes.md (Phase 3 integration tests).
 * The scope administrator manages grants and reaches deals in the home company and company A only.
 * Limiting a coordinator's deals to company A takes effect immediately; granting company B, which
 * the administrator does not reach, is rejected with 403 ACCESS_SCOPE_ESCALATION. So is a wildcard
 * pattern, which covers features the administrator does not hold. The administrator undoes and
 * redoes a limit within that reach, but cannot undo one whose removal would reopen company B.
 *
 * Requires OM_ENABLE_ENTERPRISE_MODULES=true and OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=true.
 */
test.describe('TC-ACCESS-SCOPES-004: delegated administration', () => {
  test('limits an assignment scope and rejects escalation', async ({ request, playwright, baseURL }) => {
    test.setTimeout(120_000)
    const fixtures = await AccessScopeFixtures.create(request)
    const api = await playwright.request.newContext({ baseURL })
    try {
      const home = fixtures.homeOrganizationId
      const companyA = await fixtures.organization('A')
      const companyB = await fixtures.organization('B')
      const dealHome = await fixtures.deal(home, 'home')
      const dealA = await fixtures.deal(companyA, 'A')
      const dealB = await fixtures.deal(companyB, 'B')
      const deals = [dealHome, dealA, dealB]

      const dealFeatures = ['customers.deals.view', 'customers.deals.manage']
      const coordinatorRole = await fixtures.role('coordinator', dealFeatures, null)
      const coordinator = await fixtures.user('coordinator', [coordinatorRole])
      const scopeAdminRole = await fixtures.role(
        'scope-admin',
        [
          'access_scopes.grants.view',
          'access_scopes.grants.manage',
          'auth.users.view',
          'auth.users.edit',
          'customers.deals.view',
          'customers.deals.manage',
        ],
        [home, companyA],
      )
      const scopeAdmin = await fixtures.user('scope-admin', [scopeAdminRole])

      const unlimited = await listIds(api, '/api/customers/deals', coordinator.token, deals, { cookie: ALL_ORGANIZATIONS })
      expect(unlimited.status).toBe(200)
      expect(unlimited.ids, 'the coordinator role reaches every company').toEqual([...deals].sort())

      const assignment = await fixtures.assignmentSubject(coordinator.id, coordinatorRole, scopeAdmin.token)

      const escalation = await fixtures.postGrant({
        subjectKind: 'role_assignment',
        ...assignment,
        featurePatterns: dealFeatures,
        organizationIds: [companyA, companyB],
      }, scopeAdmin.token)
      expect(escalation.status(), 'granting a company the administrator does not reach').toBe(403)
      expect(await readErrorCode(escalation)).toBe('ACCESS_SCOPE_ESCALATION')

      const allCompanies = await fixtures.postGrant({
        subjectKind: 'role_assignment',
        ...assignment,
        featurePatterns: dealFeatures,
        organizationIds: ['__all__'],
      }, scopeAdmin.token)
      expect(allCompanies.status(), 'granting all companies beyond the administrator reach').toBe(403)
      expect(await readErrorCode(allCompanies)).toBe('ACCESS_SCOPE_ESCALATION')

      const wildcard = await fixtures.postGrant({
        subjectKind: 'role_assignment',
        ...assignment,
        featurePatterns: ['customers.deals.*'],
        organizationIds: [companyA],
      }, scopeAdmin.token)
      expect(wildcard.status(), 'a wildcard also covers deal features the administrator does not hold').toBe(403)
      expect(await readErrorCode(wildcard)).toBe('ACCESS_SCOPE_ESCALATION')

      const limited = await fixtures.postGrant({
        subjectKind: 'role_assignment',
        ...assignment,
        featurePatterns: dealFeatures,
        organizationIds: [companyA],
      }, scopeAdmin.token)
      const limitedBody = await readJsonSafe(limited)
      expect(limited.status(), `limit within reach: ${JSON.stringify(limitedBody)}`).toBe(201)

      const after = await listIds(api, '/api/customers/deals', coordinator.token, deals, { cookie: ALL_ORGANIZATIONS })
      expect(after.status).toBe(200)
      expect(after.ids, 'the limit takes effect on the next request').toEqual([dealA])
    } finally {
      await api.dispose()
      await fixtures.cleanup()
    }
  })

  test('replays own changes only within the administrator reach', async ({ request, playwright, baseURL }) => {
    skipIfUndoTestsDisabled()
    test.setTimeout(120_000)
    const fixtures = await AccessScopeFixtures.create(request)
    const api = await playwright.request.newContext({ baseURL })
    try {
      const home = fixtures.homeOrganizationId
      const companyA = await fixtures.organization('A')
      const companyB = await fixtures.organization('B')
      const dealHome = await fixtures.deal(home, 'home')
      const dealA = await fixtures.deal(companyA, 'A')
      const dealB = await fixtures.deal(companyB, 'B')
      const deals = [dealHome, dealA, dealB]
      const visibleDeals = async (token: string) => {
        const visible = new Set<string>()
        for (const organizationId of [home, companyA, companyB]) {
          const listed = await listIds(api, '/api/customers/deals', token, deals, { cookie: organizationId })
          expect([200, 422], 'an unreachable company is refused').toContain(listed.status)
          listed.ids.forEach((id) => visible.add(id))
        }
        return [...visible].sort()
      }

      const dealFeatures = ['customers.deals.view', 'customers.deals.manage']
      const localRole = await fixtures.role('local-coordinator', dealFeatures, [home, companyA])
      const local = await fixtures.user('local-coordinator', [localRole])
      const broadRole = await fixtures.role('broad-coordinator', dealFeatures, null)
      const broad = await fixtures.user('broad-coordinator', [broadRole])
      const scopeAdminRole = await fixtures.role(
        'scope-admin',
        [
          'access_scopes.grants.view',
          'access_scopes.grants.manage',
          'auth.users.view',
          'auth.users.edit',
          'audit_logs.view_self',
          'audit_logs.undo_self',
          'audit_logs.redo_self',
          ...dealFeatures,
        ],
        [home, companyA],
      )
      const scopeAdmin = await fixtures.user('scope-admin', [scopeAdminRole])
      const limitToCompanyA = async (userId: string, roleId: string) => {
        const response = await fixtures.postGrant({
          subjectKind: 'role_assignment',
          ...await fixtures.assignmentSubject(userId, roleId, scopeAdmin.token),
          featurePatterns: dealFeatures,
          organizationIds: [companyA],
        }, scopeAdmin.token)
        expect(response.status(), await response.text()).toBe(201)
        return expectOperation(response, 'grant creation')
      }

      expect(await visibleDeals(local.token), 'the role reaches home and company A').toEqual([dealHome, dealA].sort())
      const localLimit = await limitToCompanyA(local.id, localRole)
      expect(await visibleDeals(local.token)).toEqual([dealA])
      const undoneLogId = await undoOk(request, scopeAdmin.token, localLimit.undoToken, 'a limit within reach')
      expect(await visibleDeals(local.token), 'undo restores the role scope').toEqual([dealHome, dealA].sort())
      await redoOk(request, scopeAdmin.token, undoneLogId, 'a limit within reach')
      expect(await visibleDeals(local.token), 'redo limits it again').toEqual([dealA])

      const broadLimit = await limitToCompanyA(broad.id, broadRole)
      expect(await visibleDeals(broad.token)).toEqual([dealA])
      const widening = await undoByToken(request, scopeAdmin.token, broadLimit.undoToken)
      expect(widening.status(), `undo would reopen company B: ${await widening.text()}`).toBe(403)
      expect(await visibleDeals(broad.token), 'the refused undo changes nothing').toEqual([dealA])
    } finally {
      await api.dispose()
      await fixtures.cleanup()
    }
  })
})
