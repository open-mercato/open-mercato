import { randomInt } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
  setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { ORGANIZATION_OUTSIDE_SCOPE_CODE } from '@open-mercato/shared/lib/access/effectiveOrganization';

export const integrationMeta = {
  dependsOnModules: ['perspectives'],
};

type PerspectiveDto = {
  id?: string;
  name?: string;
};

type RolePerspectiveDto = {
  id?: string;
  roleId?: string;
  name?: string;
  organizationId?: string | null;
};

type PerspectivesStateResponse = {
  perspectives?: PerspectiveDto[];
  rolePerspectives?: RolePerspectiveDto[];
  canApplyToRoles?: boolean;
};

type SavePerspectiveResponse = {
  perspective?: PerspectiveDto;
  rolePerspectives?: RolePerspectiveDto[];
  clearedRoleIds?: string[];
};

async function fetchRolePerspectivesForRole(
  request: APIRequestContext,
  token: string,
  selectedOrgId: string,
  tableId: string,
  roleId: string,
): Promise<RolePerspectiveDto[]> {
  const response = await apiRequestWithSelectedOrg(
    request,
    'GET',
    `/api/perspectives/${encodeURIComponent(tableId)}`,
    { token, selectedOrgId },
  );
  expect(response.status(), 'GET /api/perspectives/[tableId] should return 200').toBe(200);
  const body = await readJsonSafe<PerspectivesStateResponse>(response);
  return (body?.rolePerspectives ?? []).filter((entry) => entry.roleId === roleId);
}

/**
 * TC-PERSP-ORG-SCOPE-001 (#14623): Perspectives API routes enforce the authorized request
 * organization scope rather than raw JWT home `auth.orgId`.
 *
 * A non-superadmin user whose home organization is Org A, with `perspectives.use` across
 * Org A and Org B and `perspectives.role_defaults` scoped ONLY to Org B, must NOT be able
 * to clear or mutate Org A role perspectives by selecting Org B, and must have all reads,
 * personal saves/deletes, and role perspective writes/clears isolated to the selected
 * authorized organization. Outside-scope organization selections must fail closed with 422.
 */
test.describe('TC-PERSP-ORG-SCOPE-001: perspectives routes enforce authorized organization scope (#14623)', () => {
  test('isolates role and personal perspectives across organizations and rejects outside-scope selection', async ({ request }) => {
    test.slow();
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`;
    const password = 'StrongSecret123!';
    const tableId = `qa-persp-org-scope-001-${stamp}`;

    const superadminToken = await getAuthToken(request, 'superadmin');
    const adminToken = await getAuthToken(request, 'admin');
    const { organizationId: parentOrganizationId, tenantId } = getTokenContext(adminToken);
    expectId(parentOrganizationId, 'admin token should include organizationId');
    expectId(tenantId, 'admin token should include tenantId');

    let orgAId: string | null = null;
    let orgBId: string | null = null;
    let orgOutsideId: string | null = null;
    let targetRoleId: string | null = null;
    let useBothOrgsRoleId: string | null = null;
    let orgBDefaultsRoleId: string | null = null;
    let scopedUserId: string | null = null;
    let orgAMemberId: string | null = null;
    let orgBMemberId: string | null = null;
    let adminPersonalOrgAId: string | null = null;
    let adminPersonalOrgBId: string | null = null;
    let scopedPersonalOrgAId: string | null = null;
    let scopedPersonalOrgBId: string | null = null;
    let scopedUserToken: string | null = null;
    let primaryError: unknown = null;

    try {
      orgAId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-PERSP-ORG-SCOPE-001 Org A ${stamp}`,
        tenantId,
        parentId: parentOrganizationId,
      });
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-PERSP-ORG-SCOPE-001 Org B ${stamp}`,
        tenantId,
        parentId: parentOrganizationId,
      });
      orgOutsideId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-PERSP-ORG-SCOPE-001 Org C ${stamp}`,
        tenantId,
        parentId: parentOrganizationId,
      });

      targetRoleId = await createRoleFixture(request, superadminToken, {
        name: `TC-PERSP-ORG-SCOPE-001 Target ${stamp}`,
        tenantId,
      });
      useBothOrgsRoleId = await createRoleFixture(request, superadminToken, {
        name: `TC-PERSP-ORG-SCOPE-001 UseBoth ${stamp}`,
        tenantId,
      });
      orgBDefaultsRoleId = await createRoleFixture(request, superadminToken, {
        name: `TC-PERSP-ORG-SCOPE-001 DefaultsOrgB ${stamp}`,
        tenantId,
      });

      await setRoleAclFeatures(request, superadminToken, {
        roleId: useBothOrgsRoleId,
        features: ['perspectives.use'],
        organizations: [orgAId, orgBId],
      });
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgBDefaultsRoleId,
        features: ['perspectives.use', 'perspectives.role_defaults', 'auth.roles.list'],
        organizations: [orgBId],
      });

      const scopedEmail = `qa-persp-org-scope-actor-${stamp}@example.com`;
      const orgAMemberEmail = `qa-persp-org-scope-a-${stamp}@example.com`;
      const orgBMemberEmail = `qa-persp-org-scope-b-${stamp}@example.com`;

      scopedUserId = await createUserFixture(request, superadminToken, {
        email: scopedEmail,
        password,
        organizationId: orgAId,
        roles: [useBothOrgsRoleId, orgBDefaultsRoleId],
      });
      orgAMemberId = await createUserFixture(request, superadminToken, {
        email: orgAMemberEmail,
        password,
        organizationId: orgAId,
        roles: [targetRoleId],
      });
      orgBMemberId = await createUserFixture(request, superadminToken, {
        email: orgBMemberEmail,
        password,
        organizationId: orgBId,
        roles: [targetRoleId],
      });

      await setUserAclVisibility(request, superadminToken, {
        userId: orgAMemberId,
        features: ['perspectives.use'],
        organizations: [orgAId],
      });
      await setUserAclVisibility(request, superadminToken, {
        userId: orgBMemberId,
        features: ['perspectives.use'],
        organizations: [orgBId],
      });

      scopedUserToken = await getAuthToken(request, scopedEmail, password);
      const orgAMemberToken = await getAuthToken(request, orgAMemberEmail, password);
      const orgBMemberToken = await getAuthToken(request, orgBMemberEmail, password);

      // Seed distinct role default perspectives for targetRole in Org A and Org B.
      const seedOrgA = await apiRequestWithSelectedOrg(
        request,
        'POST',
        `/api/perspectives/${encodeURIComponent(tableId)}`,
        {
          token: adminToken,
          selectedOrgId: orgAId,
          data: {
            name: `Org A Default ${stamp}`,
            settings: { pageSize: 15 },
            applyToRoles: [targetRoleId],
            setRoleDefault: true,
          },
        },
      );
      expect(seedOrgA.status(), 'seed Org A role perspective').toBe(200);
      adminPersonalOrgAId = (await readJsonSafe<SavePerspectiveResponse>(seedOrgA))?.perspective?.id ?? null;

      const seedOrgB = await apiRequestWithSelectedOrg(
        request,
        'POST',
        `/api/perspectives/${encodeURIComponent(tableId)}`,
        {
          token: adminToken,
          selectedOrgId: orgBId,
          data: {
            name: `Org B Default ${stamp}`,
            settings: { pageSize: 25 },
            applyToRoles: [targetRoleId],
            setRoleDefault: true,
          },
        },
      );
      expect(seedOrgB.status(), 'seed Org B role perspective').toBe(200);
      adminPersonalOrgBId = (await readJsonSafe<SavePerspectiveResponse>(seedOrgB))?.perspective?.id ?? null;

      expect(
        (await fetchRolePerspectivesForRole(request, orgAMemberToken, orgAId, tableId, targetRoleId)).map((entry) => entry.name),
        'Org A member sees seeded Org A role perspective',
      ).toContain(`Org A Default ${stamp}`);
      expect(
        (await fetchRolePerspectivesForRole(request, orgBMemberToken, orgBId, tableId, targetRoleId)).map((entry) => entry.name),
        'Org B member sees seeded Org B role perspective',
      ).toContain(`Org B Default ${stamp}`);

      // In home Org A, scopedUser lacks perspectives.role_defaults -> GET reports canApplyToRoles=false,
      // POST applyToRoles and DELETE role both fail with 403.
      const getOrgA = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/perspectives/${encodeURIComponent(tableId)}`,
        { token: scopedUserToken, selectedOrgId: orgAId },
      );
      expect(getOrgA.status()).toBe(200);
      expect((await readJsonSafe<PerspectivesStateResponse>(getOrgA))?.canApplyToRoles).toBe(false);

      const getOrgB = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/perspectives/${encodeURIComponent(tableId)}`,
        { token: scopedUserToken, selectedOrgId: orgBId },
      );
      expect(getOrgB.status()).toBe(200);
      expect((await readJsonSafe<PerspectivesStateResponse>(getOrgB))?.canApplyToRoles).toBe(true);

      const deleteRoleInOrgA = await apiRequestWithSelectedOrg(
        request,
        'DELETE',
        `/api/perspectives/${encodeURIComponent(tableId)}/roles/${encodeURIComponent(targetRoleId)}`,
        { token: scopedUserToken, selectedOrgId: orgAId },
      );
      expect(deleteRoleInOrgA.status(), 'DELETE role perspective in Org A must be 403').toBe(403);

      const postRoleInOrgA = await apiRequestWithSelectedOrg(
        request,
        'POST',
        `/api/perspectives/${encodeURIComponent(tableId)}`,
        {
          token: scopedUserToken,
          selectedOrgId: orgAId,
          data: {
            name: `Blocked Org A Role Save ${stamp}`,
            settings: { pageSize: 10 },
            applyToRoles: [targetRoleId],
          },
        },
      );
      expect(postRoleInOrgA.status(), 'POST applyToRoles in Org A must be 403').toBe(403);

      const postClearRoleInOrgA = await apiRequestWithSelectedOrg(
        request,
        'POST',
        `/api/perspectives/${encodeURIComponent(tableId)}`,
        {
          token: scopedUserToken,
          selectedOrgId: orgAId,
          data: {
            name: `Blocked Org A Role Clear ${stamp}`,
            settings: { pageSize: 10 },
            clearRoleIds: [targetRoleId],
          },
        },
      );
      expect(postClearRoleInOrgA.status(), 'POST clearRoleIds in Org A must be 403').toBe(403);

      // Selecting Org B passes dispatcher RBAC on DELETE role perspective, but must ONLY clear Org B —
      // Org A's seeded role perspective must remain intact.
      const deleteRoleInOrgB = await apiRequestWithSelectedOrg(
        request,
        'DELETE',
        `/api/perspectives/${encodeURIComponent(tableId)}/roles/${encodeURIComponent(targetRoleId)}`,
        { token: scopedUserToken, selectedOrgId: orgBId },
      );
      expect(deleteRoleInOrgB.status(), 'DELETE role perspective in authorized Org B succeeds').toBe(200);

      expect(
        await fetchRolePerspectivesForRole(request, orgBMemberToken, orgBId, tableId, targetRoleId),
        'Org B role perspective was cleared',
      ).toHaveLength(0);
      expect(
        (await fetchRolePerspectivesForRole(request, orgAMemberToken, orgAId, tableId, targetRoleId)).map((entry) => entry.name),
        'Org A role perspective must remain untouched when Org B is selected',
      ).toEqual([`Org A Default ${stamp}`]);

      // POST with applyToRoles while Org B is selected must write ONLY to Org B, leaving Org A untouched.
      const saveRoleInOrgB = await apiRequestWithSelectedOrg(
        request,
        'POST',
        `/api/perspectives/${encodeURIComponent(tableId)}`,
        {
          token: scopedUserToken,
          selectedOrgId: orgBId,
          data: {
            name: `Scoped Org B Role View ${stamp}`,
            settings: { pageSize: 50 },
            applyToRoles: [targetRoleId],
            setRoleDefault: true,
          },
        },
      );
      expect(saveRoleInOrgB.status(), 'POST applyToRoles in Org B succeeds').toBe(200);
      scopedPersonalOrgBId = (await readJsonSafe<SavePerspectiveResponse>(saveRoleInOrgB))?.perspective?.id ?? null;

      expect(
        (await fetchRolePerspectivesForRole(request, orgBMemberToken, orgBId, tableId, targetRoleId)).map((entry) => entry.name),
        'Org B receives the newly applied role perspective',
      ).toEqual([`Scoped Org B Role View ${stamp}`]);
      expect(
        (await fetchRolePerspectivesForRole(request, orgAMemberToken, orgAId, tableId, targetRoleId)).map((entry) => entry.name),
        'Org A still has only its original role perspective',
      ).toEqual([`Org A Default ${stamp}`]);

      // POST with clearRoleIds while Org B is selected clears ONLY Org B, leaving Org A untouched.
      const clearRoleInOrgB = await apiRequestWithSelectedOrg(
        request,
        'POST',
        `/api/perspectives/${encodeURIComponent(tableId)}`,
        {
          token: scopedUserToken,
          selectedOrgId: orgBId,
          data: {
            name: `Scoped Org B Role View ${stamp}`,
            settings: { pageSize: 55 },
            clearRoleIds: [targetRoleId],
          },
        },
      );
      expect(clearRoleInOrgB.status(), 'POST clearRoleIds in Org B succeeds').toBe(200);
      expect(
        await fetchRolePerspectivesForRole(request, orgBMemberToken, orgBId, tableId, targetRoleId),
        'Org B role perspective was cleared via clearRoleIds',
      ).toHaveLength(0);
      expect(
        (await fetchRolePerspectivesForRole(request, orgAMemberToken, orgAId, tableId, targetRoleId)).map((entry) => entry.name),
        'Org A role perspective still untouched after Org B clearRoleIds',
      ).toEqual([`Org A Default ${stamp}`]);

      // Personal perspectives are also isolated by selected organization.
      const savePersonalOrgA = await apiRequestWithSelectedOrg(
        request,
        'POST',
        `/api/perspectives/${encodeURIComponent(tableId)}`,
        {
          token: scopedUserToken,
          selectedOrgId: orgAId,
          data: { name: `Scoped Personal Org A ${stamp}`, settings: { pageSize: 12 } },
        },
      );
      expect(savePersonalOrgA.status()).toBe(200);
      scopedPersonalOrgAId = (await readJsonSafe<SavePerspectiveResponse>(savePersonalOrgA))?.perspective?.id ?? null;
      expectId(scopedPersonalOrgAId, 'personal Org A perspective should have an id');

      // Deleting the Org A personal perspective while Org B is selected must not remove the Org A row.
      const deletePersonalWrongOrg = await apiRequestWithSelectedOrg(
        request,
        'DELETE',
        `/api/perspectives/${encodeURIComponent(tableId)}/${encodeURIComponent(scopedPersonalOrgAId!)}`,
        { token: scopedUserToken, selectedOrgId: orgBId },
      );
      expect(deletePersonalWrongOrg.status()).toBe(200);

      const getPersonalOrgA = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/perspectives/${encodeURIComponent(tableId)}`,
        { token: scopedUserToken, selectedOrgId: orgAId },
      );
      expect(getPersonalOrgA.status()).toBe(200);
      const personalOrgAIds = ((await readJsonSafe<PerspectivesStateResponse>(getPersonalOrgA))?.perspectives ?? [])
        .map((entry) => entry.id);
      expect(personalOrgAIds, 'Org A personal perspective survives delete under Org B selection').toContain(scopedPersonalOrgAId);

      // Selecting an organization outside the caller's allowed set fails closed with 403/422.
      const allowedRejectionCodes = ['organization_selection_invalid', ORGANIZATION_OUTSIDE_SCOPE_CODE];
      const outsideGet = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/perspectives/${encodeURIComponent(tableId)}`,
        { token: scopedUserToken, selectedOrgId: orgOutsideId },
      );
      expect([403, 422], 'GET with outside-scope org fails closed').toContain(outsideGet.status());
      const outsideGetBody = await readJsonSafe<{ code?: string }>(outsideGet);
      expect(allowedRejectionCodes).toContain(outsideGetBody?.code);
      if (outsideGet.status() === 422) {
        expect(outsideGet.headers()['set-cookie'] ?? '').toContain('om_selected_org=;');
      }

      const outsidePost = await apiRequestWithSelectedOrg(
        request,
        'POST',
        `/api/perspectives/${encodeURIComponent(tableId)}`,
        {
          token: scopedUserToken,
          selectedOrgId: orgOutsideId,
          data: { name: `Outside Org ${stamp}`, settings: { pageSize: 10 } },
        },
      );
      expect([403, 422], 'POST with outside-scope org fails closed').toContain(outsidePost.status());
      const outsidePostBody = await readJsonSafe<{ code?: string }>(outsidePost);
      expect(allowedRejectionCodes).toContain(outsidePostBody?.code);
      expect(outsidePost.headers()['set-cookie'] ?? '').not.toContain('om_selected_org=;');

      const outsideDeletePersonal = await apiRequestWithSelectedOrg(
        request,
        'DELETE',
        `/api/perspectives/${encodeURIComponent(tableId)}/${encodeURIComponent(scopedPersonalOrgAId!)}`,
        { token: scopedUserToken, selectedOrgId: orgOutsideId },
      );
      expect([403, 422], 'DELETE personal perspective with outside-scope org fails closed').toContain(outsideDeletePersonal.status());
      const outsideDeletePersonalBody = await readJsonSafe<{ code?: string }>(outsideDeletePersonal);
      expect(allowedRejectionCodes).toContain(outsideDeletePersonalBody?.code);
      expect(outsideDeletePersonal.headers()['set-cookie'] ?? '').not.toContain('om_selected_org=;');

      const outsideDeleteRole = await apiRequestWithSelectedOrg(
        request,
        'DELETE',
        `/api/perspectives/${encodeURIComponent(tableId)}/roles/${encodeURIComponent(targetRoleId)}`,
        { token: scopedUserToken, selectedOrgId: orgOutsideId },
      );
      expect([403, 422], 'DELETE role perspective with outside-scope org fails closed').toContain(outsideDeleteRole.status());
      expect(outsideDeleteRole.headers()['set-cookie'] ?? '').not.toContain('om_selected_org=;');
    } catch (error) {
      primaryError = error;
      throw error;
    } finally {
      const cleanupErrors: string[] = [];
      const deletePerspectiveFixture = async (
        label: string,
        path: string,
        token: string,
        selectedOrgId: string,
      ) => {
        try {
          const response = await apiRequestWithSelectedOrg(request, 'DELETE', path, {
            token,
            selectedOrgId,
          });
          if (response.status() !== 200 && response.status() !== 404) {
            let details = '';
            try {
              details = (await response.text()).slice(0, 300);
            } catch (readError) {
              details = `[unreadable body: ${readError instanceof Error ? readError.message : String(readError)}]`;
            }
            cleanupErrors.push(`${label} returned HTTP ${response.status()}${details ? ` (${details})` : ''}`);
          }
        } catch (error) {
          cleanupErrors.push(`${label} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      };

      const runFixtureTeardown = async (label: string, teardown: () => Promise<void>) => {
        try {
          await teardown();
        } catch (error) {
          cleanupErrors.push(`${label} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      };

      if (scopedUserToken && scopedPersonalOrgAId && orgAId) {
        await deletePerspectiveFixture(
          'delete scoped personal perspective (Org A)',
          `/api/perspectives/${encodeURIComponent(tableId)}/${encodeURIComponent(scopedPersonalOrgAId)}`,
          scopedUserToken,
          orgAId,
        );
      }
      if (scopedUserToken && scopedPersonalOrgBId && orgBId) {
        await deletePerspectiveFixture(
          'delete scoped personal perspective (Org B)',
          `/api/perspectives/${encodeURIComponent(tableId)}/${encodeURIComponent(scopedPersonalOrgBId)}`,
          scopedUserToken,
          orgBId,
        );
      }
      if (adminPersonalOrgAId && orgAId) {
        await deletePerspectiveFixture(
          'delete admin personal perspective (Org A)',
          `/api/perspectives/${encodeURIComponent(tableId)}/${encodeURIComponent(adminPersonalOrgAId)}`,
          adminToken,
          orgAId,
        );
      }
      if (adminPersonalOrgBId && orgBId) {
        await deletePerspectiveFixture(
          'delete admin personal perspective (Org B)',
          `/api/perspectives/${encodeURIComponent(tableId)}/${encodeURIComponent(adminPersonalOrgBId)}`,
          adminToken,
          orgBId,
        );
      }
      if (targetRoleId && orgAId) {
        await deletePerspectiveFixture(
          'clear target role perspectives (Org A)',
          `/api/perspectives/${encodeURIComponent(tableId)}/roles/${encodeURIComponent(targetRoleId)}`,
          adminToken,
          orgAId,
        );
      }
      if (targetRoleId && orgBId) {
        await deletePerspectiveFixture(
          'clear target role perspectives (Org B)',
          `/api/perspectives/${encodeURIComponent(tableId)}/roles/${encodeURIComponent(targetRoleId)}`,
          adminToken,
          orgBId,
        );
      }
      await runFixtureTeardown('delete scoped user', () => deleteUserIfExists(request, superadminToken, scopedUserId));
      await runFixtureTeardown('delete Org A member', () => deleteUserIfExists(request, superadminToken, orgAMemberId));
      await runFixtureTeardown('delete Org B member', () => deleteUserIfExists(request, superadminToken, orgBMemberId));
      await runFixtureTeardown('delete target role', () => deleteRoleIfExists(request, superadminToken, targetRoleId));
      await runFixtureTeardown('delete use-both-orgs role', () => deleteRoleIfExists(request, superadminToken, useBothOrgsRoleId));
      await runFixtureTeardown('delete Org B defaults role', () => deleteRoleIfExists(request, superadminToken, orgBDefaultsRoleId));
      await runFixtureTeardown('delete Org A', () => deleteOrganizationIfExists(request, superadminToken, orgAId));
      await runFixtureTeardown('delete Org B', () => deleteOrganizationIfExists(request, superadminToken, orgBId));
      await runFixtureTeardown('delete outside Org C', () => deleteOrganizationIfExists(request, superadminToken, orgOutsideId));

      if (cleanupErrors.length > 0) {
        const message = `Fixture cleanup failures:\n- ${cleanupErrors.join('\n- ')}`;
        if (primaryError) {
          const primaryMessage = primaryError instanceof Error ? primaryError.message : String(primaryError);
          throw new Error(`${primaryMessage}\n\n${message}`, { cause: primaryError });
        }
        expect(cleanupErrors, message).toEqual([]);
      }
    }
  });
});
