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
const START_TIMER_PATH = '/api/staff/timesheets/time-entries/start-timer';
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

type TimeEntryListRow = {
  id?: string;
  notes?: string | null;
  duration_minutes?: number | null;
  started_at?: string | null;
  ended_at?: string | null;
};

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

async function getTimeEntryById(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  entryId: string,
): Promise<TimeEntryListRow | null> {
  const response = await apiRequestWithSelectedOrg(
    request,
    'GET',
    `${TIME_ENTRIES_PATH}?ids=${encodeURIComponent(entryId)}`,
    { token, selectedOrgId: organizationId },
  );
  expect(response.status(), 'GET /api/staff/timesheets/time-entries?ids=... should return 200').toBe(200);
  const body = await readJsonSafe<{ items?: TimeEntryListRow[] }>(response);
  return body?.items?.find((item) => item.id === entryId) ?? null;
}

test.describe('TC-PLAN-13928: target-organization permission checks for availability and time entries', () => {
  test('enforces target-org permissions when selected org differs from request body organizationId', async () => {
    const stamp = `${Date.now()}-${randomBytes(3).toString('hex')}`;
    let superadminToken: string | null = null;
    let tenantId = '';
    let orgA: string | null = null;
    let orgB: string | null = null;
    let employeeRoleId: string | null = null;
    let viewerRoleId: string | null = null;
    let orgBPlannerRoleId: string | null = null;
    let dualRoleUserId: string | null = null;
    let onlyBUserId: string | null = null;
    let onlyEmployeeUserId: string | null = null;
    let crossOrgSelfUserId: string | null = null;
    let memberA: string | null = null;
    let memberB: string | null = null;
    let crossOrgSelfMemberA: string | null = null;
    let seededOrgAEntryId: string | null = null;
    let createdOrgBRuleId: string | null = null;
    let createdOrgBRuleSetId: string | null = null;
    let createdOrgBTimeEntryId: string | null = null;
    let createdOrgBTimerEntryId: string | null = null;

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

        // View-only role across all orgs (grants org visibility to org A without staff.timesheets.manage_own).
        viewerRoleId = await createRoleFixture(adminReq, superadminToken, {
          name: `qa-viewer-13928-${stamp}`,
          tenantId,
        });
        await setRoleAclFeatures(adminReq, superadminToken, {
          roleId: viewerRoleId,
          features: [
            'planner.view',
            'staff.timesheets.view',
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
        const viewerRoleName = `qa-viewer-13928-${stamp}`;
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

        // User whose home org is org A (view-only) with manage_own/manage_all ONLY in org B, plus a self staff member in org A.
        const crossOrgSelfEmail = `qa-self-b-13928-${stamp}@acme.com`;
        crossOrgSelfUserId = await createUserFixture(adminReq, superadminToken, {
          email: crossOrgSelfEmail,
          password,
          organizationId: orgA,
          roles: [viewerRoleName, orgBPlannerRoleName],
          name: `QA SelfB ${stamp}`,
        });

        // Create colleague staff members in org A and org B, plus crossOrgSelfUser's own staff member in org A.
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

        const crossOrgSelfMemberAResp = await apiRequestWithSelectedOrg(adminReq, 'POST', TEAM_MEMBERS_PATH, {
          token: superadminToken,
          selectedOrgId: orgA,
          data: { displayName: `QA Self Member A ${stamp}`, userId: crossOrgSelfUserId },
        });
        expect(crossOrgSelfMemberAResp.status(), 'Creating linked self member in org A should return 201').toBe(201);
        crossOrgSelfMemberA = expectId(
          (await readJsonSafe<{ id?: string }>(crossOrgSelfMemberAResp))?.id,
          'crossOrgSelfMemberA id',
        );

        const dualToken = await mintIsolatedToken(dualEmail, password);
        const onlyBToken = await mintIsolatedToken(onlyBEmail, password);
        const onlyEmployeeToken = await mintIsolatedToken(onlyEmployeeEmail, password);
        const crossOrgSelfToken = await mintIsolatedToken(crossOrgSelfEmail, password);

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

        const startTimerPayloadFor = (targetOrg: string, staffMemberId: string) => ({
          organizationId: targetOrg,
          tenantId,
          staffMemberId,
          date: '2026-06-15',
          notes: `QA Timer 13928 ${stamp}`,
        });

        await withCredentialIsolatedRequest(async (actorReq) => {
          // 1. Primary exploit: dual-role user has B selected, targets A in body -> ALL SIX paths must return 403.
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

          const startTimerAttack = await apiRequestWithSelectedOrg(actorReq, 'POST', START_TIMER_PATH, {
            token: dualToken,
            selectedOrgId: orgB!,
            data: startTimerPayloadFor(orgA!, memberA!),
          });
          expect(startTimerAttack.status(), 'POST /api/staff/timesheets/time-entries/start-timer for org A with org B selected must return 403').toBe(403);

          // Cross-org manage_own denial: actor has a linked self staff member in org A and manage_own ONLY in selected org B.
          const crossOrgSelfCreateAttack = await apiRequestWithSelectedOrg(actorReq, 'POST', TIME_ENTRIES_PATH, {
            token: crossOrgSelfToken,
            selectedOrgId: orgB!,
            data: timeEntryPayloadFor(orgA!, crossOrgSelfMemberA!),
          });
          expect(
            crossOrgSelfCreateAttack.status(),
            'POST /api/staff/timesheets/time-entries for own member in org A without manage_own in org A must return 403',
          ).toBe(403);

          const crossOrgSelfStartTimerAttack = await apiRequestWithSelectedOrg(actorReq, 'POST', START_TIMER_PATH, {
            token: crossOrgSelfToken,
            selectedOrgId: orgB!,
            data: startTimerPayloadFor(orgA!, crossOrgSelfMemberA!),
          });
          expect(
            crossOrgSelfStartTimerAttack.status(),
            'POST /api/staff/timesheets/time-entries/start-timer for own member in org A without manage_own in org A must return 403',
          ).toBe(403);

          // Confirm nothing was written to org A.
          expect(await listMemberRuleCount(adminReq, superadminToken!, orgA!, memberA!)).toBe(0);
          expect(await listMemberTimeEntryCount(adminReq, superadminToken!, orgA!, memberA!)).toBe(0);
          expect(await listMemberTimeEntryCount(adminReq, superadminToken!, orgA!, crossOrgSelfMemberA!)).toBe(0);

          // 2. Controls from #13928:
          // Control A: dual-role user with A selected -> 403 across all 6 endpoints.
          for (const [path, data] of [
            [AVAILABILITY_WEEKLY_PATH, weeklyPayloadFor(orgA!, memberA!)],
            [AVAILABILITY_RULE_PATH, singleRulePayloadFor(orgA!, memberA!)],
            [AVAILABILITY_DATE_SPECIFIC_PATH, dateSpecificPayloadFor(orgA!, memberA!)],
            [AVAILABILITY_RULE_SETS_PATH, ruleSetPayloadFor(orgA!)],
            [TIME_ENTRIES_PATH, timeEntryPayloadFor(orgA!, memberA!)],
            [START_TIMER_PATH, startTimerPayloadFor(orgA!, memberA!)],
          ] as const) {
            const resp = await apiRequestWithSelectedOrg(actorReq, 'POST', path, {
              token: dualToken,
              selectedOrgId: orgA!,
              data,
            });
            expect(resp.status(), `Control (A selected) ${path} should return 403`).toBe(403);
          }

          // Control B: user with only the B role, B selected, targeting A -> 403 across all 6 endpoints.
          for (const [path, data] of [
            [AVAILABILITY_WEEKLY_PATH, weeklyPayloadFor(orgA!, memberA!)],
            [AVAILABILITY_RULE_PATH, singleRulePayloadFor(orgA!, memberA!)],
            [AVAILABILITY_DATE_SPECIFIC_PATH, dateSpecificPayloadFor(orgA!, memberA!)],
            [AVAILABILITY_RULE_SETS_PATH, ruleSetPayloadFor(orgA!)],
            [TIME_ENTRIES_PATH, timeEntryPayloadFor(orgA!, memberA!)],
            [START_TIMER_PATH, startTimerPayloadFor(orgA!, memberA!)],
          ] as const) {
            const resp = await apiRequestWithSelectedOrg(actorReq, 'POST', path, {
              token: onlyBToken,
              selectedOrgId: orgB!,
              data,
            });
            expect(resp.status(), `Control (only B role) ${path} should return 403`).toBe(403);
          }

          // Control C: user with only the employee role -> 403 across all 6 endpoints.
          for (const [path, data] of [
            [AVAILABILITY_WEEKLY_PATH, weeklyPayloadFor(orgA!, memberA!)],
            [AVAILABILITY_RULE_PATH, singleRulePayloadFor(orgA!, memberA!)],
            [AVAILABILITY_DATE_SPECIFIC_PATH, dateSpecificPayloadFor(orgA!, memberA!)],
            [AVAILABILITY_RULE_SETS_PATH, ruleSetPayloadFor(orgA!)],
            [TIME_ENTRIES_PATH, timeEntryPayloadFor(orgA!, memberA!)],
            [START_TIMER_PATH, startTimerPayloadFor(orgA!, memberA!)],
          ] as const) {
            const resp = await apiRequestWithSelectedOrg(actorReq, 'POST', path, {
              token: onlyEmployeeToken,
              selectedOrgId: orgA!,
              data,
            });
            expect(resp.status(), `Control (only employee role) ${path} should return 403`).toBe(403);
          }

          // 2b. Update & Delete denials for an existing colleague entry in org A:
          // dualRoleUser's home org is org B (where manage_all IS granted), so selecting org A
          // must still evaluate manage_all against the entry's org A and deny update/delete with 403.
          const originalOrgANotes = `QA Seeded Org A ${stamp}`;
          const seededOrgAEntryResp = await apiRequestWithSelectedOrg(adminReq, 'POST', TIME_ENTRIES_PATH, {
            token: superadminToken!,
            selectedOrgId: orgA!,
            data: {
              organizationId: orgA!,
              tenantId,
              staffMemberId: memberA!,
              date: '2026-06-15',
              durationMinutes: 45,
              notes: originalOrgANotes,
            },
          });
          expect(seededOrgAEntryResp.status(), 'Seeding colleague time entry in org A should return 201').toBe(201);
          seededOrgAEntryId = expectId(
            (await readJsonSafe<{ id?: string }>(seededOrgAEntryResp))?.id,
            'seededOrgAEntryId',
          );

          const updateDeniedDual = await apiRequestWithSelectedOrg(actorReq, 'PUT', TIME_ENTRIES_PATH, {
            token: dualToken,
            selectedOrgId: orgA!,
            data: { id: seededOrgAEntryId, notes: `Tampered dual ${stamp}` },
          });
          expect(
            updateDeniedDual.status(),
            'PUT /api/staff/timesheets/time-entries on org A colleague entry must return 403 when manage_all is only held in org B',
          ).toBe(403);

          const updateDeniedEmployee = await apiRequestWithSelectedOrg(actorReq, 'PUT', TIME_ENTRIES_PATH, {
            token: onlyEmployeeToken,
            selectedOrgId: orgA!,
            data: { id: seededOrgAEntryId, notes: `Tampered emp ${stamp}` },
          });
          expect(
            updateDeniedEmployee.status(),
            'PUT /api/staff/timesheets/time-entries on org A colleague entry by employee-only actor must return 403',
          ).toBe(403);

          const deleteDeniedDual = await apiRequestWithSelectedOrg(
            actorReq,
            'DELETE',
            `${TIME_ENTRIES_PATH}?id=${encodeURIComponent(seededOrgAEntryId)}`,
            { token: dualToken, selectedOrgId: orgA! },
          );
          expect(
            deleteDeniedDual.status(),
            'DELETE /api/staff/timesheets/time-entries on org A colleague entry must return 403 when manage_all is only held in org B',
          ).toBe(403);

          const deleteDeniedEmployee = await apiRequestWithSelectedOrg(
            actorReq,
            'DELETE',
            `${TIME_ENTRIES_PATH}?id=${encodeURIComponent(seededOrgAEntryId)}`,
            { token: onlyEmployeeToken, selectedOrgId: orgA! },
          );
          expect(
            deleteDeniedEmployee.status(),
            'DELETE /api/staff/timesheets/time-entries on org A colleague entry by employee-only actor must return 403',
          ).toBe(403);

          // Confirm the seeded org A entry remained intact and untouched.
          const intactOrgAEntry = await getTimeEntryById(adminReq, superadminToken!, orgA!, seededOrgAEntryId);
          expect(intactOrgAEntry?.notes, 'Seeded org A time entry notes must remain untouched after denied writes').toBe(originalOrgANotes);
          expect(await listMemberTimeEntryCount(adminReq, superadminToken!, orgA!, memberA!)).toBe(1);

          // 3. Positive controls: dual-role user with B selected targeting B (where permissions ARE held) succeeds.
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
          expect(timeEntryOk.status(), 'Time entry create in permitted org B should return 201').toBe(201);
          createdOrgBTimeEntryId = expectId(
            (await readJsonSafe<{ id?: string }>(timeEntryOk))?.id,
            'createdOrgBTimeEntryId',
          );

          const startTimerOk = await apiRequestWithSelectedOrg(actorReq, 'POST', START_TIMER_PATH, {
            token: dualToken,
            selectedOrgId: orgB!,
            data: startTimerPayloadFor(orgB!, memberB!),
          });
          expect(startTimerOk.status(), 'Start timer in permitted org B should return 201').toBe(201);
          createdOrgBTimerEntryId = expectId(
            (await readJsonSafe<{ id?: string }>(startTimerOk))?.id,
            'createdOrgBTimerEntryId',
          );
          const startedOrgBTimer = await getTimeEntryById(adminReq, superadminToken!, orgB!, createdOrgBTimerEntryId);
          expect(startedOrgBTimer?.started_at, 'Started timer entry in org B should carry started_at').toBeTruthy();

          const updatedOrgBNotes = `Updated Org B ${stamp}`;
          const updateOk = await apiRequestWithSelectedOrg(actorReq, 'PUT', TIME_ENTRIES_PATH, {
            token: dualToken,
            selectedOrgId: orgB!,
            data: { id: createdOrgBTimeEntryId, durationMinutes: 90, notes: updatedOrgBNotes },
          });
          expect(updateOk.status(), 'Time entry update in permitted org B should return 200').toBe(200);
          const updatedOrgBEntry = await getTimeEntryById(adminReq, superadminToken!, orgB!, createdOrgBTimeEntryId);
          expect(updatedOrgBEntry?.notes, 'Updated org B time entry should persist new notes').toBe(updatedOrgBNotes);
          expect(updatedOrgBEntry?.duration_minutes, 'Updated org B time entry should persist new duration').toBe(90);

          const deleteOk = await apiRequestWithSelectedOrg(
            actorReq,
            'DELETE',
            `${TIME_ENTRIES_PATH}?id=${encodeURIComponent(createdOrgBTimeEntryId)}`,
            { token: dualToken, selectedOrgId: orgB! },
          );
          expect(deleteOk.status(), 'Time entry delete in permitted org B should return 200').toBe(200);
          expect(
            await getTimeEntryById(adminReq, superadminToken!, orgB!, createdOrgBTimeEntryId),
            'Deleted org B time entry should no longer be returned',
          ).toBeNull();
          createdOrgBTimeEntryId = null;
        });
      } finally {
        if (superadminToken) {
          if (orgA && seededOrgAEntryId) {
            await apiRequestWithSelectedOrg(
              adminReq,
              'DELETE',
              `${TIME_ENTRIES_PATH}?id=${encodeURIComponent(seededOrgAEntryId)}`,
              { token: superadminToken, selectedOrgId: orgA },
            ).catch(() => undefined);
          }
          if (orgB && createdOrgBTimerEntryId) {
            await apiRequestWithSelectedOrg(
              adminReq,
              'DELETE',
              `${TIME_ENTRIES_PATH}?id=${encodeURIComponent(createdOrgBTimerEntryId)}`,
              { token: superadminToken, selectedOrgId: orgB },
            ).catch(() => undefined);
          }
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
          if (orgA && crossOrgSelfMemberA) {
            await apiRequestWithSelectedOrg(
              adminReq,
              'DELETE',
              `${TEAM_MEMBERS_PATH}?id=${encodeURIComponent(crossOrgSelfMemberA)}`,
              { token: superadminToken, selectedOrgId: orgA },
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
          await deleteUserIfExists(adminReq, superadminToken, crossOrgSelfUserId);
          await deleteUserIfExists(adminReq, superadminToken, dualRoleUserId);
          await deleteUserIfExists(adminReq, superadminToken, onlyBUserId);
          await deleteUserIfExists(adminReq, superadminToken, onlyEmployeeUserId);
          await deleteRoleIfExists(adminReq, superadminToken, orgBPlannerRoleId);
          await deleteRoleIfExists(adminReq, superadminToken, viewerRoleId);
          await deleteRoleIfExists(adminReq, superadminToken, employeeRoleId);
          await deleteOrganizationIfExists(adminReq, superadminToken, orgB);
          await deleteOrganizationIfExists(adminReq, superadminToken, orgA);
        }
      }
    });
  });
});
