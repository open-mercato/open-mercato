import { randomBytes } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api';
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';

export const integrationMeta = {
  dependsOnModules: ['planner', 'staff'],
};

const AVAILABILITY_WEEKLY_PATH = '/api/planner/availability-weekly';
const AVAILABILITY_RULE_PATH = '/api/planner/availability';
const AVAILABILITY_DATE_SPECIFIC_PATH = '/api/planner/availability-date-specific';
const AVAILABILITY_RULE_SETS_PATH = '/api/planner/availability-rule-sets';
const TIME_ENTRIES_PATH = '/api/staff/timesheets/time-entries';
const TEAM_MEMBERS_PATH = '/api/staff/team-members';

async function mintIsolatedToken(email: string, password: string): Promise<string> {
  return withCredentialIsolatedRequest((ctx) => getAuthToken(ctx, email, password));
}

async function listMemberRuleCount(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  memberId: string,
): Promise<number> {
  const response = await apiRequestWithSelectedOrg(
    request,
    'GET',
    `${AVAILABILITY_RULE_PATH}?subjectType=member&subjectIds=${encodeURIComponent(memberId)}`,
    { token, selectedOrgId: organizationId },
  );
  expect(response.status(), 'GET /api/planner/availability should return 200').toBe(200);
  const body = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(response);
  return Array.isArray(body?.items) ? body.items.length : 0;
}

async function listMemberTimeEntryCount(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  memberId: string,
): Promise<number> {
  const response = await apiRequestWithSelectedOrg(
    request,
    'GET',
    `${TIME_ENTRIES_PATH}?staffMemberId=${encodeURIComponent(memberId)}`,
    { token, selectedOrgId: organizationId },
  );
  expect(response.status(), 'GET /api/staff/timesheets/time-entries should return 200').toBe(200);
  const body = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(response);
  return Array.isArray(body?.items) ? body.items.length : 0;
}

test.describe('TC-PLAN-13928: target-organization permission checks for availability and time entries', () => {
  test('enforces target-org permissions when selected org differs from request body organizationId', async () => {
    const stamp = `${Date.now()}-${randomBytes(3).toString('hex')}`;
    let superadminToken: string | null = null;
    let tenantId = '';
    let orgA: string | null = null;
    let orgB: string | null = null;
    let employeeRoleId: string | null = null;
    let orgBPlannerRoleId: string | null = null;
    let dualRoleUserId: string | null = null;
    let onlyBUserId: string | null = null;
    let onlyEmployeeUserId: string | null = null;
    let memberA: string | null = null;
    let memberB: string | null = null;
    let createdOrgBRuleId: string | null = null;
    let createdOrgBRuleSetId: string | null = null;
    let createdOrgBTimeEntryId: string | null = null;

    await withCredentialIsolatedRequest(async (adminReq) => {
      try {
        superadminToken = await getAuthToken(adminReq, 'superadmin');
        const adminToken = await getAuthToken(adminReq, 'admin');
        tenantId = getTokenContext(adminToken).tenantId;
        expect(tenantId.length > 0, 'Admin token should carry tenantId').toBe(true);

        orgA = await createOrganizationFixture(adminReq, superadminToken, {
          name: `QA Org A 13928 ${stamp}`,
          tenantId,
        });
        orgB = await createOrganizationFixture(adminReq, superadminToken, {
          name: `QA Org B 13928 ${stamp}`,
          tenantId,
        });

        // Base role mirroring seeded employee: general org access + self-service features, no manage_all / manage_availability.
        employeeRoleId = await createRoleFixture(adminReq, superadminToken, {
          name: `qa-employee-13928-${stamp}`,
          tenantId,
        });
        await setRoleAclFeatures(adminReq, superadminToken, {
          roleId: employeeRoleId,
          features: [
            'planner.view',
            'staff.my_availability.view',
            'staff.my_availability.manage',
            'staff.timesheets.view',
            'staff.timesheets.manage_own',
          ],
          organizations: null,
        });

        // Role granting planner.manage_availability + staff.timesheets.manage_all ONLY in org B.
        orgBPlannerRoleId = await createRoleFixture(adminReq, superadminToken, {
          name: `qa-planner-b-13928-${stamp}`,
          tenantId,
        });
        await setRoleAclFeatures(adminReq, superadminToken, {
          roleId: orgBPlannerRoleId,
          features: [
            'planner.view',
            'planner.manage_availability',
            'staff.timesheets.view',
            'staff.timesheets.manage_own',
            'staff.timesheets.manage_all',
          ],
          organizations: [orgB],
        });

        const employeeRoleName = `qa-employee-13928-${stamp}`;
        const orgBPlannerRoleName = `qa-planner-b-13928-${stamp}`;
        const password = `QaPass!${stamp}`;

        const dualEmail = `qa-dual-13928-${stamp}@acme.com`;
        dualRoleUserId = await createUserFixture(adminReq, superadminToken, {
          email: dualEmail,
          password,
          organizationId: orgB,
          roles: [employeeRoleName, orgBPlannerRoleName],
          name: `QA Dual ${stamp}`,
        });

        const onlyBEmail = `qa-only-b-13928-${stamp}@acme.com`;
        onlyBUserId = await createUserFixture(adminReq, superadminToken, {
          email: onlyBEmail,
          password,
          organizationId: orgB,
          roles: [orgBPlannerRoleName],
          name: `QA OnlyB ${stamp}`,
        });

        const onlyEmployeeEmail = `qa-only-emp-13928-${stamp}@acme.com`;
        onlyEmployeeUserId = await createUserFixture(adminReq, superadminToken, {
          email: onlyEmployeeEmail,
          password,
          organizationId: orgA,
          roles: [employeeRoleName],
          name: `QA OnlyEmp ${stamp}`,
        });

        // Create colleague staff members in org A and org B.
        const memberAResp = await apiRequestWithSelectedOrg(adminReq, 'POST', TEAM_MEMBERS_PATH, {
          token: superadminToken,
          selectedOrgId: orgA,
          data: { displayName: `QA Member A ${stamp}` },
        });
        expect(memberAResp.status(), 'Creating team member in org A should return 201').toBe(201);
        memberA = expectId((await readJsonSafe<{ id?: string }>(memberAResp))?.id, 'memberA id');

        const memberBResp = await apiRequestWithSelectedOrg(adminReq, 'POST', TEAM_MEMBERS_PATH, {
          token: superadminToken,
          selectedOrgId: orgB,
          data: { displayName: `QA Member B ${stamp}` },
        });
        expect(memberBResp.status(), 'Creating team member in org B should return 201').toBe(201);
        memberB = expectId((await readJsonSafe<{ id?: string }>(memberBResp))?.id, 'memberB id');

        const dualToken = await mintIsolatedToken(dualEmail, password);
        const onlyBToken = await mintIsolatedToken(onlyBEmail, password);
        const onlyEmployeeToken = await mintIsolatedToken(onlyEmployeeEmail, password);

        const weeklyPayloadFor = (targetOrg: string, subjectId: string) => ({
          organizationId: targetOrg,
          tenantId,
          subjectType: 'member',
          subjectId,
          timezone: 'Europe/Warsaw',
          windows: [{ weekday: 1, start: '03:00', end: '04:00' }],
        });

        const singleRulePayloadFor = (targetOrg: string, subjectId: string) => ({
          organizationId: targetOrg,
          tenantId,
          subjectType: 'member',
          subjectId,
          timezone: 'Europe/Warsaw',
          rrule: 'DTSTART:20260601T030000Z\nDURATION:PT1H\nRRULE:FREQ=WEEKLY;BYDAY=MO',
          kind: 'availability',
        });

        const dateSpecificPayloadFor = (targetOrg: string, subjectId: string) => ({
          organizationId: targetOrg,
          tenantId,
          subjectType: 'member',
          subjectId,
          timezone: 'Europe/Warsaw',
          date: '2026-06-15',
          windows: [{ start: '03:00', end: '04:00' }],
        });

        const ruleSetPayloadFor = (targetOrg: string) => ({
          organizationId: targetOrg,
          tenantId,
          name: `QA RuleSet 13928 ${stamp}`,
          timezone: 'Europe/Warsaw',
        });

        const timeEntryPayloadFor = (targetOrg: string, staffMemberId: string) => ({
          organizationId: targetOrg,
          tenantId,
          staffMemberId,
          date: '2026-06-15',
          durationMinutes: 60,
          notes: `QA 13928 ${stamp}`,
        });

        await withCredentialIsolatedRequest(async (actorReq) => {
          // 1. Primary exploit: dual-role user has B selected, targets A in body -> ALL FIVE paths must return 403.
          const weeklyAttack = await apiRequestWithSelectedOrg(actorReq, 'POST', AVAILABILITY_WEEKLY_PATH, {
            token: dualToken,
            selectedOrgId: orgB!,
            data: weeklyPayloadFor(orgA!, memberA!),
          });
          expect(weeklyAttack.status(), 'POST /api/planner/availability-weekly for org A with org B selected must return 403').toBe(403);

          const ruleAttack = await apiRequestWithSelectedOrg(actorReq, 'POST', AVAILABILITY_RULE_PATH, {
            token: dualToken,
            selectedOrgId: orgB!,
            data: singleRulePayloadFor(orgA!, memberA!),
          });
          expect(ruleAttack.status(), 'POST /api/planner/availability for org A with org B selected must return 403').toBe(403);

          const dateSpecificAttack = await apiRequestWithSelectedOrg(actorReq, 'POST', AVAILABILITY_DATE_SPECIFIC_PATH, {
            token: dualToken,
            selectedOrgId: orgB!,
            data: dateSpecificPayloadFor(orgA!, memberA!),
          });
          expect(dateSpecificAttack.status(), 'POST /api/planner/availability-date-specific for org A with org B selected must return 403').toBe(403);

          const ruleSetAttack = await apiRequestWithSelectedOrg(actorReq, 'POST', AVAILABILITY_RULE_SETS_PATH, {
            token: dualToken,
            selectedOrgId: orgB!,
            data: ruleSetPayloadFor(orgA!),
          });
          expect(ruleSetAttack.status(), 'POST /api/planner/availability-rule-sets for org A with org B selected must return 403').toBe(403);

          const timeEntryAttack = await apiRequestWithSelectedOrg(actorReq, 'POST', TIME_ENTRIES_PATH, {
            token: dualToken,
            selectedOrgId: orgB!,
            data: timeEntryPayloadFor(orgA!, memberA!),
          });
          expect(timeEntryAttack.status(), 'POST /api/staff/timesheets/time-entries for org A with org B selected must return 403').toBe(403);

          // Confirm nothing was written to org A.
          expect(await listMemberRuleCount(adminReq, superadminToken!, orgA!, memberA!)).toBe(0);
          expect(await listMemberTimeEntryCount(adminReq, superadminToken!, orgA!, memberA!)).toBe(0);

          // 2. Controls from #13928:
          // Control A: dual-role user with A selected -> 403 across all 5 endpoints.
          for (const [path, data] of [
            [AVAILABILITY_WEEKLY_PATH, weeklyPayloadFor(orgA!, memberA!)],
            [AVAILABILITY_RULE_PATH, singleRulePayloadFor(orgA!, memberA!)],
            [AVAILABILITY_DATE_SPECIFIC_PATH, dateSpecificPayloadFor(orgA!, memberA!)],
            [AVAILABILITY_RULE_SETS_PATH, ruleSetPayloadFor(orgA!)],
            [TIME_ENTRIES_PATH, timeEntryPayloadFor(orgA!, memberA!)],
          ] as const) {
            const resp = await apiRequestWithSelectedOrg(actorReq, 'POST', path, {
              token: dualToken,
              selectedOrgId: orgA!,
              data,
            });
            expect(resp.status(), `Control (A selected) ${path} should return 403`).toBe(403);
          }

          // Control B: user with only the B role, B selected, targeting A -> 403 across all 5 endpoints.
          for (const [path, data] of [
            [AVAILABILITY_WEEKLY_PATH, weeklyPayloadFor(orgA!, memberA!)],
            [AVAILABILITY_RULE_PATH, singleRulePayloadFor(orgA!, memberA!)],
            [AVAILABILITY_DATE_SPECIFIC_PATH, dateSpecificPayloadFor(orgA!, memberA!)],
            [AVAILABILITY_RULE_SETS_PATH, ruleSetPayloadFor(orgA!)],
            [TIME_ENTRIES_PATH, timeEntryPayloadFor(orgA!, memberA!)],
          ] as const) {
            const resp = await apiRequestWithSelectedOrg(actorReq, 'POST', path, {
              token: onlyBToken,
              selectedOrgId: orgB!,
              data,
            });
            expect(resp.status(), `Control (only B role) ${path} should return 403`).toBe(403);
          }

          // Control C: user with only the employee role -> 403 across all 5 endpoints.
          for (const [path, data] of [
            [AVAILABILITY_WEEKLY_PATH, weeklyPayloadFor(orgA!, memberA!)],
            [AVAILABILITY_RULE_PATH, singleRulePayloadFor(orgA!, memberA!)],
            [AVAILABILITY_DATE_SPECIFIC_PATH, dateSpecificPayloadFor(orgA!, memberA!)],
            [AVAILABILITY_RULE_SETS_PATH, ruleSetPayloadFor(orgA!)],
            [TIME_ENTRIES_PATH, timeEntryPayloadFor(orgA!, memberA!)],
          ] as const) {
            const resp = await apiRequestWithSelectedOrg(actorReq, 'POST', path, {
              token: onlyEmployeeToken,
              selectedOrgId: orgA!,
              data,
            });
            expect(resp.status(), `Control (only employee role) ${path} should return 403`).toBe(403);
          }

          // 3. Positive control: dual-role user with B selected targeting B (where permissions ARE held) succeeds.
          const weeklyOk = await apiRequestWithSelectedOrg(actorReq, 'POST', AVAILABILITY_WEEKLY_PATH, {
            token: dualToken,
            selectedOrgId: orgB!,
            data: weeklyPayloadFor(orgB!, memberB!),
          });
          expect(weeklyOk.status(), 'Weekly availability in permitted org B should return 200').toBe(200);

          const ruleOk = await apiRequestWithSelectedOrg(actorReq, 'POST', AVAILABILITY_RULE_PATH, {
            token: dualToken,
            selectedOrgId: orgB!,
            data: singleRulePayloadFor(orgB!, memberB!),
          });
          expect(ruleOk.status(), 'Single availability rule in permitted org B should return 201').toBe(201);
          createdOrgBRuleId = (await readJsonSafe<{ id?: string }>(ruleOk))?.id ?? null;

          const dateSpecificOk = await apiRequestWithSelectedOrg(actorReq, 'POST', AVAILABILITY_DATE_SPECIFIC_PATH, {
            token: dualToken,
            selectedOrgId: orgB!,
            data: dateSpecificPayloadFor(orgB!, memberB!),
          });
          expect(dateSpecificOk.status(), 'Date-specific availability in permitted org B should return 200').toBe(200);

          const ruleSetOk = await apiRequestWithSelectedOrg(actorReq, 'POST', AVAILABILITY_RULE_SETS_PATH, {
            token: dualToken,
            selectedOrgId: orgB!,
            data: ruleSetPayloadFor(orgB!),
          });
          expect(ruleSetOk.status(), 'Availability rule set in permitted org B should return 201').toBe(201);
          createdOrgBRuleSetId = (await readJsonSafe<{ id?: string }>(ruleSetOk))?.id ?? null;

          const timeEntryOk = await apiRequestWithSelectedOrg(actorReq, 'POST', TIME_ENTRIES_PATH, {
            token: dualToken,
            selectedOrgId: orgB!,
            data: timeEntryPayloadFor(orgB!, memberB!),
          });
          expect(timeEntryOk.status(), 'Time entry in permitted org B should return 201').toBe(201);
          createdOrgBTimeEntryId = (await readJsonSafe<{ id?: string }>(timeEntryOk))?.id ?? null;
        });
      } finally {
        if (superadminToken) {
          if (orgB && createdOrgBTimeEntryId) {
            await apiRequestWithSelectedOrg(
              adminReq,
              'DELETE',
              `${TIME_ENTRIES_PATH}?id=${encodeURIComponent(createdOrgBTimeEntryId)}`,
              { token: superadminToken, selectedOrgId: orgB },
            ).catch(() => undefined);
          }
          if (orgB && createdOrgBRuleId) {
            await apiRequestWithSelectedOrg(
              adminReq,
              'DELETE',
              `${AVAILABILITY_RULE_PATH}?id=${encodeURIComponent(createdOrgBRuleId)}`,
              { token: superadminToken, selectedOrgId: orgB },
            ).catch(() => undefined);
          }
          if (orgB && createdOrgBRuleSetId) {
            await apiRequestWithSelectedOrg(
              adminReq,
              'DELETE',
              `${AVAILABILITY_RULE_SETS_PATH}?id=${encodeURIComponent(createdOrgBRuleSetId)}`,
              { token: superadminToken, selectedOrgId: orgB },
            ).catch(() => undefined);
          }
          if (orgB && memberB) {
            // Clear any weekly/date-specific rules created for memberB in orgB
            const rulesResp = await apiRequestWithSelectedOrg(
              adminReq,
              'GET',
              `${AVAILABILITY_RULE_PATH}?subjectType=member&subjectIds=${encodeURIComponent(memberB)}`,
              { token: superadminToken, selectedOrgId: orgB },
            ).catch(() => null);
            const rulesBody = rulesResp ? await readJsonSafe<{ items?: Array<{ id?: string }> }>(rulesResp) : null;
            for (const rule of rulesBody?.items ?? []) {
              if (!rule.id) continue;
              await apiRequestWithSelectedOrg(
                adminReq,
                'DELETE',
                `${AVAILABILITY_RULE_PATH}?id=${encodeURIComponent(rule.id)}`,
                { token: superadminToken, selectedOrgId: orgB },
              ).catch(() => undefined);
            }
            await apiRequestWithSelectedOrg(
              adminReq,
              'DELETE',
              `${TEAM_MEMBERS_PATH}?id=${encodeURIComponent(memberB)}`,
              { token: superadminToken, selectedOrgId: orgB },
            ).catch(() => undefined);
          }
          if (orgA && memberA) {
            await apiRequestWithSelectedOrg(
              adminReq,
              'DELETE',
              `${TEAM_MEMBERS_PATH}?id=${encodeURIComponent(memberA)}`,
              { token: superadminToken, selectedOrgId: orgA },
            ).catch(() => undefined);
          }
          await deleteUserIfExists(adminReq, superadminToken, dualRoleUserId);
          await deleteUserIfExists(adminReq, superadminToken, onlyBUserId);
          await deleteUserIfExists(adminReq, superadminToken, onlyEmployeeUserId);
          await deleteRoleIfExists(adminReq, superadminToken, orgBPlannerRoleId);
          await deleteRoleIfExists(adminReq, superadminToken, employeeRoleId);
          await deleteOrganizationIfExists(adminReq, superadminToken, orgB);
          await deleteOrganizationIfExists(adminReq, superadminToken, orgA);
        }
      }
    });
  });
});
