import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-PLAN-AUTHORIZED-ORG-SCOPE — Enforces authorized organization scope across
 * planner availability and rule-set API routes without falling back to the
 * caller's raw home `auth.orgId`.
 *
 * Covers:
 * - Cross-org read/write isolation (home org A vs authorized org B);
 * - Rejected/unavailable org selection -> 422 (`organization_selection_invalid`);
 * - Empty and unauthorized / feature-split org scopes -> 403;
 * - Explicit `om_selected_org=__all__` write rejection -> 400 (`organization_scope_required`).
 */

export const integrationMeta = {
  dependsOnModules: ['planner', 'staff'],
}

const AVAILABILITY_WEEKLY_PATH = '/api/planner/availability-weekly'
const AVAILABILITY_DATE_SPECIFIC_PATH = '/api/planner/availability-date-specific'
const AVAILABILITY_RULE_PATH = '/api/planner/availability'
const AVAILABILITY_RULE_SETS_PATH = '/api/planner/availability-rule-sets'
const TEAM_MEMBERS_PATH = '/api/staff/team-members'

async function mintIsolatedToken(email: string, password: string): Promise<string> {
  return withCredentialIsolatedRequest((ctx) => getAuthToken(ctx, email, password))
}

async function listRuleIds(
  request: APIRequestContext,
  token: string,
  selectedOrgId: string,
  query = '',
): Promise<Array<{ id?: string; organization_id?: string; note?: string | null }>> {
  const path = query ? `${AVAILABILITY_RULE_PATH}?${query}` : AVAILABILITY_RULE_PATH
  const response = await apiRequestWithSelectedOrg(request, 'GET', path, {
    token,
    selectedOrgId,
  })
  expect(response.status(), `GET ${path} should return 200`).toBe(200)
  const body = await readJsonSafe<{ items?: Array<{ id?: string; organization_id?: string; note?: string | null }> }>(response)
  return Array.isArray(body?.items) ? body.items : []
}

async function listRuleSets(
  request: APIRequestContext,
  token: string,
  selectedOrgId: string,
  query = '',
): Promise<Array<{ id?: string; organization_id?: string; name?: string | null }>> {
  const path = query ? `${AVAILABILITY_RULE_SETS_PATH}?${query}` : AVAILABILITY_RULE_SETS_PATH
  const response = await apiRequestWithSelectedOrg(request, 'GET', path, {
    token,
    selectedOrgId,
  })
  expect(response.status(), `GET ${path} should return 200`).toBe(200)
  const body = await readJsonSafe<{ items?: Array<{ id?: string; organization_id?: string; name?: string | null }> }>(response)
  return Array.isArray(body?.items) ? body.items : []
}

test.describe('TC-PLAN-AUTHORIZED-ORG-SCOPE: planner authorized organization scope', () => {
  test('enforces cross-org isolation, 422 rejected selection, 403 empty/unauthorized scope, and 400 __all__ write rejection', async () => {
    const stamp = `${Date.now()}-${randomBytes(3).toString('hex')}`
    const password = `QaPlanOrgScope1!${stamp}`
    const staleOrgId = randomUUID()

    let superadminToken: string | null = null
    let tenantId = ''
    let orgA: string | null = null
    let orgB: string | null = null
    let roleAId: string | null = null
    let roleBId: string | null = null
    let emptyRoleId: string | null = null
    let orgBOnlyUserId: string | null = null
    let splitRoleUserId: string | null = null
    let emptyScopeUserId: string | null = null
    let memberAId: string | null = null
    let memberBId: string | null = null
    let seededRuleSetAId: string | null = null
    let seededRuleSetBId: string | null = null
    let seededRuleAId: string | null = null
    let seededRuleBId: string | null = null
    let createdRuleBId: string | null = null
    let createdRuleSetBId: string | null = null

    await withCredentialIsolatedRequest(async (adminReq) => {
      try {
        superadminToken = await getAuthToken(adminReq, 'superadmin')
        const adminToken = await getAuthToken(adminReq, 'admin')
        tenantId = getTokenContext(adminToken).tenantId
        expect(tenantId.length > 0, 'Admin token should carry tenantId').toBe(true)

        orgA = await createOrganizationFixture(adminReq, superadminToken, {
          name: `QA Planner Scope Home A ${stamp}`,
          tenantId,
        })
        orgB = await createOrganizationFixture(adminReq, superadminToken, {
          name: `QA Planner Scope Authz B ${stamp}`,
          tenantId,
        })

        const roleAName = `qa-planner-scope-a-${stamp}`
        roleAId = await createRoleFixture(adminReq, superadminToken, {
          name: roleAName,
          tenantId,
        })
        await setRoleAclFeatures(adminReq, superadminToken, {
          roleId: roleAId,
          features: ['customers.people.view'],
          organizations: [orgA],
        })

        const roleBName = `qa-planner-scope-b-${stamp}`
        roleBId = await createRoleFixture(adminReq, superadminToken, {
          name: roleBName,
          tenantId,
        })
        await setRoleAclFeatures(adminReq, superadminToken, {
          roleId: roleBId,
          features: [
            'planner.view',
            'planner.manage_availability',
            'staff.my_availability.view',
            'staff.my_availability.manage',
          ],
          organizations: [orgB],
        })

        const emptyRoleName = `qa-planner-scope-empty-${stamp}`
        emptyRoleId = await createRoleFixture(adminReq, superadminToken, {
          name: emptyRoleName,
          tenantId,
        })
        await setRoleAclFeatures(adminReq, superadminToken, {
          roleId: emptyRoleId,
          features: [
            'planner.view',
            'planner.manage_availability',
          ],
          organizations: [],
        })

        // All three test users have home org A so any raw auth.orgId fallback targets org A.
        const orgBOnlyEmail = `qa-planner-orgb-${stamp}@acme.com`
        orgBOnlyUserId = await createUserFixture(adminReq, superadminToken, {
          email: orgBOnlyEmail,
          password,
          organizationId: orgA,
          roles: [roleBName],
          name: `QA Planner OrgB Only ${stamp}`,
        })

        const splitRoleEmail = `qa-planner-split-${stamp}@acme.com`
        splitRoleUserId = await createUserFixture(adminReq, superadminToken, {
          email: splitRoleEmail,
          password,
          organizationId: orgA,
          roles: [roleAName, roleBName],
          name: `QA Planner Split ${stamp}`,
        })

        const emptyScopeEmail = `qa-planner-empty-${stamp}@acme.com`
        emptyScopeUserId = await createUserFixture(adminReq, superadminToken, {
          email: emptyScopeEmail,
          password,
          organizationId: orgA,
          roles: [emptyRoleName],
          name: `QA Planner Empty ${stamp}`,
        })

        // Seed members, rule sets, and rules in both org A and org B.
        const memberAResp = await apiRequestWithSelectedOrg(adminReq, 'POST', TEAM_MEMBERS_PATH, {
          token: superadminToken,
          selectedOrgId: orgA,
          data: { displayName: `QA Plan Member A ${stamp}` },
        })
        expect(memberAResp.status(), 'Seed org A team member').toBe(201)
        memberAId = expectId((await readJsonSafe<{ id?: string }>(memberAResp))?.id, 'memberAId')

        const memberBResp = await apiRequestWithSelectedOrg(adminReq, 'POST', TEAM_MEMBERS_PATH, {
          token: superadminToken,
          selectedOrgId: orgB,
          data: { displayName: `QA Plan Member B ${stamp}` },
        })
        expect(memberBResp.status(), 'Seed org B team member').toBe(201)
        memberBId = expectId((await readJsonSafe<{ id?: string }>(memberBResp))?.id, 'memberBId')

        const ruleSetAName = `QA Seed RuleSet A ${stamp}`
        const ruleSetAResp = await apiRequestWithSelectedOrg(adminReq, 'POST', AVAILABILITY_RULE_SETS_PATH, {
          token: superadminToken,
          selectedOrgId: orgA,
          data: { name: ruleSetAName, timezone: 'UTC' },
        })
        expect(ruleSetAResp.status(), 'Seed org A rule set').toBe(201)
        seededRuleSetAId = expectId((await readJsonSafe<{ id?: string }>(ruleSetAResp))?.id, 'seededRuleSetAId')

        const ruleSetBName = `QA Seed RuleSet B ${stamp}`
        const ruleSetBResp = await apiRequestWithSelectedOrg(adminReq, 'POST', AVAILABILITY_RULE_SETS_PATH, {
          token: superadminToken,
          selectedOrgId: orgB,
          data: { name: ruleSetBName, timezone: 'UTC' },
        })
        expect(ruleSetBResp.status(), 'Seed org B rule set').toBe(201)
        seededRuleSetBId = expectId((await readJsonSafe<{ id?: string }>(ruleSetBResp))?.id, 'seededRuleSetBId')

        const ruleANote = `Seed Rule A ${stamp}`
        const ruleAResp = await apiRequestWithSelectedOrg(adminReq, 'POST', AVAILABILITY_RULE_PATH, {
          token: superadminToken,
          selectedOrgId: orgA,
          data: {
            subjectType: 'member',
            subjectId: memberAId,
            timezone: 'UTC',
            rrule: 'DTSTART:20260601T090000Z\nDURATION:PT4H\nRRULE:FREQ=WEEKLY;BYDAY=MO',
            kind: 'availability',
            note: ruleANote,
          },
        })
        expect(ruleAResp.status(), 'Seed org A availability rule').toBe(201)
        seededRuleAId = expectId((await readJsonSafe<{ id?: string }>(ruleAResp))?.id, 'seededRuleAId')

        const ruleBResp = await apiRequestWithSelectedOrg(adminReq, 'POST', AVAILABILITY_RULE_PATH, {
          token: superadminToken,
          selectedOrgId: orgB,
          data: {
            subjectType: 'member',
            subjectId: memberBId,
            timezone: 'UTC',
            rrule: 'DTSTART:20260601T090000Z\nDURATION:PT4H\nRRULE:FREQ=WEEKLY;BYDAY=TU',
            kind: 'availability',
            note: `Seed Rule B ${stamp}`,
          },
        })
        expect(ruleBResp.status(), 'Seed org B availability rule').toBe(201)
        seededRuleBId = expectId((await readJsonSafe<{ id?: string }>(ruleBResp))?.id, 'seededRuleBId')

        const orgBOnlyToken = await mintIsolatedToken(orgBOnlyEmail, password)
        const splitRoleToken = await mintIsolatedToken(splitRoleEmail, password)
        const emptyScopeToken = await mintIsolatedToken(emptyScopeEmail, password)

        await withCredentialIsolatedRequest(async (actorReq) => {
          // 1. Cross-org read isolation under __all__ and org B: orgBOnlyUser never sees org A data.
          const rulesUnderAll = await listRuleIds(
            actorReq,
            orgBOnlyToken,
            '__all__',
            `subjectType=member&subjectIds=${encodeURIComponent(`${memberAId},${memberBId}`)}`,
          )
          expect(rulesUnderAll.some((r) => r.id === seededRuleBId)).toBe(true)
          expect(rulesUnderAll.some((r) => r.id === seededRuleAId || r.organization_id === orgA)).toBe(false)

          const ruleSetsUnderAll = await listRuleSets(
            actorReq,
            orgBOnlyToken,
            '__all__',
            `ids=${encodeURIComponent(`${seededRuleSetAId},${seededRuleSetBId}`)}`,
          )
          expect(ruleSetsUnderAll.some((rs) => rs.id === seededRuleSetBId)).toBe(true)
          expect(ruleSetsUnderAll.some((rs) => rs.id === seededRuleSetAId || rs.organization_id === orgA)).toBe(false)

          // 2. Explicit __all__ write rejection -> 400 organization_scope_required (never falls back to home org A).
          const allWriteChecks: Array<[string, 'POST' | 'PUT' | 'DELETE', string, unknown?]> = [
            [
              'POST weekly under __all__',
              'POST',
              AVAILABILITY_WEEKLY_PATH,
              {
                subjectType: 'member',
                subjectId: memberBId,
                timezone: 'UTC',
                windows: [{ weekday: 1, start: '09:00', end: '12:00' }],
              },
            ],
            [
              'POST date-specific under __all__',
              'POST',
              AVAILABILITY_DATE_SPECIFIC_PATH,
              {
                subjectType: 'member',
                subjectId: memberBId,
                timezone: 'UTC',
                date: '2026-07-01',
                windows: [{ start: '09:00', end: '12:00' }],
              },
            ],
            [
              'POST availability rule under __all__',
              'POST',
              AVAILABILITY_RULE_PATH,
              {
                subjectType: 'member',
                subjectId: memberBId,
                timezone: 'UTC',
                rrule: 'DTSTART:20260701T090000Z\nDURATION:PT2H\nRRULE:FREQ=WEEKLY;BYDAY=WE',
              },
            ],
            [
              'PUT availability rule under __all__',
              'PUT',
              AVAILABILITY_RULE_PATH,
              { id: seededRuleBId, note: 'Should fail under __all__' },
            ],
            [
              'DELETE availability rule under __all__',
              'DELETE',
              `${AVAILABILITY_RULE_PATH}?id=${encodeURIComponent(seededRuleBId!)}`,
            ],
            [
              'POST rule set under __all__',
              'POST',
              AVAILABILITY_RULE_SETS_PATH,
              { name: `All Blocked ${stamp}`, timezone: 'UTC' },
            ],
            [
              'PUT rule set under __all__',
              'PUT',
              AVAILABILITY_RULE_SETS_PATH,
              { id: seededRuleSetBId, name: `All Updated ${stamp}` },
            ],
            [
              'DELETE rule set under __all__',
              'DELETE',
              `${AVAILABILITY_RULE_SETS_PATH}?id=${encodeURIComponent(seededRuleSetBId!)}`,
            ],
          ]

          for (const [label, method, path, data] of allWriteChecks) {
            const resp = await apiRequestWithSelectedOrg(actorReq, method, path, {
              token: orgBOnlyToken,
              selectedOrgId: '__all__',
              ...(data !== undefined ? { data } : {}),
            })
            expect(resp.status(), `${label} (orgBOnlyUser) must return 400`).toBe(400)
            const body = await readJsonSafe<{ code?: string }>(resp)
            expect(body?.code, `${label} must return organization_scope_required`).toBe('organization_scope_required')
          }

          // Superadmin under explicit __all__ must also receive 400 organization_scope_required on writes.
          for (const [label, path, data] of [
            [
              'Superadmin POST weekly under __all__',
              AVAILABILITY_WEEKLY_PATH,
              {
                subjectType: 'member',
                subjectId: memberBId,
                timezone: 'UTC',
                windows: [{ weekday: 1, start: '09:00', end: '12:00' }],
              },
            ],
            [
              'Superadmin POST date-specific under __all__',
              AVAILABILITY_DATE_SPECIFIC_PATH,
              {
                subjectType: 'member',
                subjectId: memberBId,
                timezone: 'UTC',
                date: '2026-07-02',
                windows: [{ start: '09:00', end: '12:00' }],
              },
            ],
            [
              'Superadmin POST availability under __all__',
              AVAILABILITY_RULE_PATH,
              {
                subjectType: 'member',
                subjectId: memberBId,
                timezone: 'UTC',
                rrule: 'DTSTART:20260701T090000Z\nDURATION:PT2H\nRRULE:FREQ=WEEKLY;BYDAY=TH',
              },
            ],
            [
              'Superadmin POST rule set under __all__',
              AVAILABILITY_RULE_SETS_PATH,
              { name: `Superadmin All Blocked ${stamp}`, timezone: 'UTC' },
            ],
          ] as const) {
            const resp = await apiRequestWithSelectedOrg(actorReq, 'POST', path, {
              token: superadminToken!,
              selectedOrgId: '__all__',
              data,
            })
            expect(resp.status(), `${label} must return 400`).toBe(400)
            const body = await readJsonSafe<{ code?: string }>(resp)
            expect(body?.code, `${label} must return organization_scope_required`).toBe('organization_scope_required')
          }

          // 3. Rejected / stale org selection -> 422 organization_selection_invalid.
          for (const [label, method, path, data] of [
            [
              'POST weekly with stale org',
              'POST',
              AVAILABILITY_WEEKLY_PATH,
              {
                subjectType: 'member',
                subjectId: memberBId,
                timezone: 'UTC',
                windows: [{ weekday: 1, start: '09:00', end: '12:00' }],
              },
            ],
            [
              'POST date-specific with stale org',
              'POST',
              AVAILABILITY_DATE_SPECIFIC_PATH,
              {
                subjectType: 'member',
                subjectId: memberBId,
                timezone: 'UTC',
                date: '2026-07-03',
                windows: [{ start: '09:00', end: '12:00' }],
              },
            ],
            [
              'POST availability with stale org',
              'POST',
              AVAILABILITY_RULE_PATH,
              {
                subjectType: 'member',
                subjectId: memberBId,
                timezone: 'UTC',
                rrule: 'DTSTART:20260701T090000Z\nDURATION:PT2H\nRRULE:FREQ=WEEKLY;BYDAY=FR',
              },
            ],
            [
              'PUT availability with stale org',
              'PUT',
              AVAILABILITY_RULE_PATH,
              { id: seededRuleBId, note: 'Stale org tamper' },
            ],
            [
              'DELETE availability with stale org',
              'DELETE',
              `${AVAILABILITY_RULE_PATH}?id=${encodeURIComponent(seededRuleBId!)}`,
            ],
            [
              'POST rule set with stale org',
              'POST',
              AVAILABILITY_RULE_SETS_PATH,
              { name: `Stale Org RuleSet ${stamp}`, timezone: 'UTC' },
            ],
          ] as Array<[string, 'POST' | 'PUT' | 'DELETE', string, unknown?]>) {
            const resp = await apiRequestWithSelectedOrg(actorReq, method, path, {
              token: orgBOnlyToken,
              selectedOrgId: staleOrgId,
              ...(data !== undefined ? { data } : {}),
            })
            expect(resp.status(), `${label} must return 422`).toBe(422)
            const body = await readJsonSafe<{ code?: string }>(resp)
            expect(body?.code, `${label} must return organization_selection_invalid`).toBe('organization_selection_invalid')
          }

          // 4. Empty organization scope -> 403 across all write endpoints.
          for (const [label, path, data] of [
            [
              'emptyScopeUser POST weekly',
              AVAILABILITY_WEEKLY_PATH,
              {
                subjectType: 'member',
                subjectId: memberAId,
                timezone: 'UTC',
                windows: [{ weekday: 1, start: '09:00', end: '12:00' }],
              },
            ],
            [
              'emptyScopeUser POST date-specific',
              AVAILABILITY_DATE_SPECIFIC_PATH,
              {
                subjectType: 'member',
                subjectId: memberAId,
                timezone: 'UTC',
                date: '2026-07-04',
                windows: [{ start: '09:00', end: '12:00' }],
              },
            ],
            [
              'emptyScopeUser POST availability',
              AVAILABILITY_RULE_PATH,
              {
                subjectType: 'member',
                subjectId: memberAId,
                timezone: 'UTC',
                rrule: 'DTSTART:20260701T090000Z\nDURATION:PT2H\nRRULE:FREQ=WEEKLY;BYDAY=MO',
              },
            ],
            [
              'emptyScopeUser POST rule set',
              AVAILABILITY_RULE_SETS_PATH,
              { name: `Empty Scope RuleSet ${stamp}`, timezone: 'UTC' },
            ],
          ] as const) {
            const resp = await apiRequestWithSelectedOrg(actorReq, 'POST', path, {
              token: emptyScopeToken,
              selectedOrgId: '__all__',
              data,
            })
            expect(resp.status(), `${label} must return 403`).toBe(403)
          }

          // 5. Split-role user selecting org A (lacks planner.* in org A) -> 403 across read & write endpoints.
          const splitGetResp = await apiRequestWithSelectedOrg(actorReq, 'GET', AVAILABILITY_RULE_PATH, {
            token: splitRoleToken,
            selectedOrgId: orgA!,
          })
          expect(splitGetResp.status(), 'splitRoleUser GET availability in org A must return 403').toBe(403)

          for (const [label, path, data] of [
            [
              'splitRoleUser POST weekly in org A',
              AVAILABILITY_WEEKLY_PATH,
              {
                subjectType: 'member',
                subjectId: memberAId,
                timezone: 'UTC',
                windows: [{ weekday: 1, start: '09:00', end: '12:00' }],
              },
            ],
            [
              'splitRoleUser POST date-specific in org A',
              AVAILABILITY_DATE_SPECIFIC_PATH,
              {
                subjectType: 'member',
                subjectId: memberAId,
                timezone: 'UTC',
                date: '2026-07-05',
                windows: [{ start: '09:00', end: '12:00' }],
              },
            ],
            [
              'splitRoleUser POST availability in org A',
              AVAILABILITY_RULE_PATH,
              {
                subjectType: 'member',
                subjectId: memberAId,
                timezone: 'UTC',
                rrule: 'DTSTART:20260701T090000Z\nDURATION:PT2H\nRRULE:FREQ=WEEKLY;BYDAY=MO',
              },
            ],
            [
              'splitRoleUser POST rule set in org A',
              AVAILABILITY_RULE_SETS_PATH,
              { name: `Split Org A Blocked ${stamp}`, timezone: 'UTC' },
            ],
          ] as const) {
            const resp = await apiRequestWithSelectedOrg(actorReq, 'POST', path, {
              token: splitRoleToken,
              selectedOrgId: orgA!,
              data,
            })
            expect(resp.status(), `${label} must return 403`).toBe(403)
          }

          // 6. Cross-org body / record-id tamper by orgBOnlyUser with org B selected -> denied, org A untouched.
          for (const [label, path, data] of [
            [
              'orgBOnlyUser POST weekly targeting org A in body',
              AVAILABILITY_WEEKLY_PATH,
              {
                organizationId: orgA,
                subjectType: 'member',
                subjectId: memberAId,
                timezone: 'UTC',
                windows: [{ weekday: 1, start: '09:00', end: '12:00' }],
              },
            ],
            [
              'orgBOnlyUser POST date-specific targeting org A in body',
              AVAILABILITY_DATE_SPECIFIC_PATH,
              {
                organizationId: orgA,
                subjectType: 'member',
                subjectId: memberAId,
                timezone: 'UTC',
                date: '2026-07-06',
                windows: [{ start: '09:00', end: '12:00' }],
              },
            ],
            [
              'orgBOnlyUser POST availability targeting org A in body',
              AVAILABILITY_RULE_PATH,
              {
                organizationId: orgA,
                subjectType: 'member',
                subjectId: memberAId,
                timezone: 'UTC',
                rrule: 'DTSTART:20260701T090000Z\nDURATION:PT2H\nRRULE:FREQ=WEEKLY;BYDAY=MO',
              },
            ],
            [
              'orgBOnlyUser POST rule set targeting org A in body',
              AVAILABILITY_RULE_SETS_PATH,
              { organizationId: orgA, name: `Cross Org Body ${stamp}`, timezone: 'UTC' },
            ],
          ] as const) {
            const resp = await apiRequestWithSelectedOrg(actorReq, 'POST', path, {
              token: orgBOnlyToken,
              selectedOrgId: orgB!,
              data,
            })
            expect(resp.status(), `${label} must return 403`).toBe(403)
          }

          const crossOrgPutRule = await apiRequestWithSelectedOrg(actorReq, 'PUT', AVAILABILITY_RULE_PATH, {
            token: orgBOnlyToken,
            selectedOrgId: orgB!,
            data: { id: seededRuleAId, note: 'Cross-org tamper' },
          })
          expect(crossOrgPutRule.status(), 'Cross-org PUT availability rule must not succeed').toBe(404)

          const crossOrgPutRuleSet = await apiRequestWithSelectedOrg(actorReq, 'PUT', AVAILABILITY_RULE_SETS_PATH, {
            token: orgBOnlyToken,
            selectedOrgId: orgB!,
            data: { id: seededRuleSetAId, name: 'Cross-org tamper' },
          })
          expect(crossOrgPutRuleSet.status(), 'Cross-org PUT rule set must not succeed').toBe(404)

          const crossOrgDeleteRuleSet = await apiRequestWithSelectedOrg(
            actorReq,
            'DELETE',
            `${AVAILABILITY_RULE_SETS_PATH}?id=${encodeURIComponent(seededRuleSetAId!)}`,
            { token: orgBOnlyToken, selectedOrgId: orgB! },
          )
          expect(crossOrgDeleteRuleSet.status(), 'Cross-org DELETE rule set must not succeed').toBe(404)

          // 7. Positive controls: orgBOnlyUser with org B selected writes strictly to org B (never home org A).
          const weeklyOk = await apiRequestWithSelectedOrg(actorReq, 'POST', AVAILABILITY_WEEKLY_PATH, {
            token: orgBOnlyToken,
            selectedOrgId: orgB!,
            data: {
              subjectType: 'member',
              subjectId: memberBId,
              timezone: 'UTC',
              windows: [{ weekday: 3, start: '09:00', end: '17:00' }],
            },
          })
          expect(weeklyOk.status(), 'orgBOnlyUser POST weekly in org B should return 200').toBe(200)

          const dateSpecificOk = await apiRequestWithSelectedOrg(actorReq, 'POST', AVAILABILITY_DATE_SPECIFIC_PATH, {
            token: orgBOnlyToken,
            selectedOrgId: orgB!,
            data: {
              subjectType: 'member',
              subjectId: memberBId,
              timezone: 'UTC',
              date: '2026-07-10',
              windows: [{ start: '10:00', end: '15:00' }],
            },
          })
          expect(dateSpecificOk.status(), 'orgBOnlyUser POST date-specific in org B should return 200').toBe(200)

          const ruleCreateOk = await apiRequestWithSelectedOrg(actorReq, 'POST', AVAILABILITY_RULE_PATH, {
            token: orgBOnlyToken,
            selectedOrgId: orgB!,
            data: {
              subjectType: 'member',
              subjectId: memberBId,
              timezone: 'UTC',
              rrule: 'DTSTART:20260711T090000Z\nDURATION:PT2H\nRRULE:FREQ=WEEKLY;BYDAY=SA',
              note: `Org B Created ${stamp}`,
            },
          })
          expect(ruleCreateOk.status(), 'orgBOnlyUser POST availability in org B should return 201').toBe(201)
          createdRuleBId = expectId((await readJsonSafe<{ id?: string }>(ruleCreateOk))?.id, 'createdRuleBId')

          const createdRulesInB = await listRuleIds(
            adminReq,
            superadminToken!,
            orgB!,
            `subjectType=member&subjectIds=${encodeURIComponent(memberBId!)}`,
          )
          const createdRuleRow = createdRulesInB.find((row) => row.id === createdRuleBId)
          expect(createdRuleRow?.organization_id, 'Created availability rule must belong to org B, never home org A').toBe(orgB)

          const ruleUpdateOk = await apiRequestWithSelectedOrg(actorReq, 'PUT', AVAILABILITY_RULE_PATH, {
            token: orgBOnlyToken,
            selectedOrgId: orgB!,
            data: { id: createdRuleBId, note: `Org B Updated ${stamp}` },
          })
          expect(ruleUpdateOk.status(), 'orgBOnlyUser PUT availability in org B should return 200').toBe(200)

          const ruleDeleteOk = await apiRequestWithSelectedOrg(
            actorReq,
            'DELETE',
            `${AVAILABILITY_RULE_PATH}?id=${encodeURIComponent(createdRuleBId)}`,
            { token: orgBOnlyToken, selectedOrgId: orgB! },
          )
          expect(ruleDeleteOk.status(), 'orgBOnlyUser DELETE availability in org B should return 200').toBe(200)
          createdRuleBId = null

          const ruleSetCreateOk = await apiRequestWithSelectedOrg(actorReq, 'POST', AVAILABILITY_RULE_SETS_PATH, {
            token: orgBOnlyToken,
            selectedOrgId: orgB!,
            data: { name: `Org B RuleSet ${stamp}`, timezone: 'UTC' },
          })
          expect(ruleSetCreateOk.status(), 'orgBOnlyUser POST rule set in org B should return 201').toBe(201)
          createdRuleSetBId = expectId((await readJsonSafe<{ id?: string }>(ruleSetCreateOk))?.id, 'createdRuleSetBId')

          const createdRuleSetsInB = await listRuleSets(
            adminReq,
            superadminToken!,
            orgB!,
            `ids=${encodeURIComponent(createdRuleSetBId)}`,
          )
          expect(createdRuleSetsInB[0]?.organization_id, 'Created rule set must belong to org B, never home org A').toBe(orgB)

          const ruleSetUpdateOk = await apiRequestWithSelectedOrg(actorReq, 'PUT', AVAILABILITY_RULE_SETS_PATH, {
            token: orgBOnlyToken,
            selectedOrgId: orgB!,
            data: { id: createdRuleSetBId, name: `Org B RuleSet Updated ${stamp}` },
          })
          expect(ruleSetUpdateOk.status(), 'orgBOnlyUser PUT rule set in org B should return 200').toBe(200)

          const ruleSetDeleteOk = await apiRequestWithSelectedOrg(
            actorReq,
            'DELETE',
            `${AVAILABILITY_RULE_SETS_PATH}?id=${encodeURIComponent(createdRuleSetBId)}`,
            { token: orgBOnlyToken, selectedOrgId: orgB! },
          )
          expect(ruleSetDeleteOk.status(), 'orgBOnlyUser DELETE rule set in org B should return 200').toBe(200)
          createdRuleSetBId = null

          // Verify org A seeded records remain completely intact.
          const intactOrgARules = await listRuleIds(
            adminReq,
            superadminToken!,
            orgA!,
            `subjectType=member&subjectIds=${encodeURIComponent(memberAId!)}`,
          )
          expect(intactOrgARules.some((row) => row.id === seededRuleAId && row.note === ruleANote)).toBe(true)

          const intactOrgARuleSets = await listRuleSets(
            adminReq,
            superadminToken!,
            orgA!,
            `ids=${encodeURIComponent(seededRuleSetAId!)}`,
          )
          expect(intactOrgARuleSets.some((row) => row.id === seededRuleSetAId && row.name === ruleSetAName)).toBe(true)
        })
      } finally {
        if (superadminToken) {
          if (orgB && createdRuleBId) {
            await apiRequestWithSelectedOrg(
              adminReq,
              'DELETE',
              `${AVAILABILITY_RULE_PATH}?id=${encodeURIComponent(createdRuleBId)}`,
              { token: superadminToken, selectedOrgId: orgB },
            ).catch(() => undefined)
          }
          if (orgB && createdRuleSetBId) {
            await apiRequestWithSelectedOrg(
              adminReq,
              'DELETE',
              `${AVAILABILITY_RULE_SETS_PATH}?id=${encodeURIComponent(createdRuleSetBId)}`,
              { token: superadminToken, selectedOrgId: orgB },
            ).catch(() => undefined)
          }
          if (orgB && memberBId) {
            const rulesInB = await apiRequestWithSelectedOrg(
              adminReq,
              'GET',
              `${AVAILABILITY_RULE_PATH}?subjectType=member&subjectIds=${encodeURIComponent(memberBId)}`,
              { token: superadminToken, selectedOrgId: orgB },
            ).catch(() => null)
            const body = rulesInB ? await readJsonSafe<{ items?: Array<{ id?: string }> }>(rulesInB) : null
            for (const item of body?.items ?? []) {
              if (!item.id) continue
              await apiRequestWithSelectedOrg(
                adminReq,
                'DELETE',
                `${AVAILABILITY_RULE_PATH}?id=${encodeURIComponent(item.id)}`,
                { token: superadminToken, selectedOrgId: orgB },
              ).catch(() => undefined)
            }
          }
          if (orgA && seededRuleAId) {
            await apiRequestWithSelectedOrg(
              adminReq,
              'DELETE',
              `${AVAILABILITY_RULE_PATH}?id=${encodeURIComponent(seededRuleAId)}`,
              { token: superadminToken, selectedOrgId: orgA },
            ).catch(() => undefined)
          }
          if (orgB && seededRuleSetBId) {
            await apiRequestWithSelectedOrg(
              adminReq,
              'DELETE',
              `${AVAILABILITY_RULE_SETS_PATH}?id=${encodeURIComponent(seededRuleSetBId)}`,
              { token: superadminToken, selectedOrgId: orgB },
            ).catch(() => undefined)
          }
          if (orgA && seededRuleSetAId) {
            await apiRequestWithSelectedOrg(
              adminReq,
              'DELETE',
              `${AVAILABILITY_RULE_SETS_PATH}?id=${encodeURIComponent(seededRuleSetAId)}`,
              { token: superadminToken, selectedOrgId: orgA },
            ).catch(() => undefined)
          }
          if (orgB && memberBId) {
            await apiRequestWithSelectedOrg(
              adminReq,
              'DELETE',
              `${TEAM_MEMBERS_PATH}?id=${encodeURIComponent(memberBId)}`,
              { token: superadminToken, selectedOrgId: orgB },
            ).catch(() => undefined)
          }
          if (orgA && memberAId) {
            await apiRequestWithSelectedOrg(
              adminReq,
              'DELETE',
              `${TEAM_MEMBERS_PATH}?id=${encodeURIComponent(memberAId)}`,
              { token: superadminToken, selectedOrgId: orgA },
            ).catch(() => undefined)
          }
          await deleteUserIfExists(adminReq, superadminToken, emptyScopeUserId)
          await deleteUserIfExists(adminReq, superadminToken, splitRoleUserId)
          await deleteUserIfExists(adminReq, superadminToken, orgBOnlyUserId)
          await deleteRoleIfExists(adminReq, superadminToken, emptyRoleId)
          await deleteRoleIfExists(adminReq, superadminToken, roleBId)
          await deleteRoleIfExists(adminReq, superadminToken, roleAId)
          await deleteOrganizationIfExists(adminReq, superadminToken, orgB)
          await deleteOrganizationIfExists(adminReq, superadminToken, orgA)
        }
      }
    })
  })
})
