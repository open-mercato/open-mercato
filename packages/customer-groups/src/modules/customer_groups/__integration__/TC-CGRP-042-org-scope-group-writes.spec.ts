import { expect, test } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures';
import {
  createCustomerGroupFixture,
  createCustomerGroupMembershipFixture,
  deleteCustomerGroupIfExists,
  deleteCustomerGroupMembershipIfExists,
} from '@open-mercato/core/helpers/integration/customerGroupsFixtures';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { cleanupScopedActor, createScopedActor, type ScopedActor } from './creditAccountFixtures';
import {
  CUSTOMER_GROUPS_FEATURES,
  cleanupSecondTenantActor,
  createSecondTenantActor,
  uniqueStamp,
  type SecondTenantActor,
} from './helpers';

export const integrationMeta = { dependsOnModules: ['customer_groups', 'customers', 'directory', 'auth'] };

/**
 * TC-CGRP-042: Organization-scoped write protection on shared customer groups (#13883).
 *
 * Customer groups are shared across a tenant, so one group can contain customers from
 * multiple organizations. An admin restricted to Organization B MUST NOT:
 * - change commercial terms, details, or order of any group holding members in Organization A
 *   (directly or via a descendant group) -> 409 Conflict;
 * - create, edit, delete, or change terms of the tenant default group -> 403 Forbidden;
 * - change group priority via update or reorder -> 403 Forbidden (or 409 when cross-org members exist);
 * - adopt tenant-wide orphaned group references -> 403 Forbidden.
 *
 * Control paths:
 * - DELETE on a group with Org-A members still answers 409 with the expected message;
 * - POST /memberships adding Org-A's customer still answers 400;
 * - Org-B admin can still create, update details, set terms on, and delete a non-default
 *   group that only has Org-B members;
 * - An unrestricted admin (all organizations) can still perform every write even when
 *   working with `om_selected_org=orgB`.
 */
const GROUPS_PATH = '/api/customer_groups/customer-groups';
const MEMBERSHIPS_PATH = `${GROUPS_PATH}/memberships`;
const REORDER_PATH = `${GROUPS_PATH}/reorder`;
const ADOPT_PATH = `${GROUPS_PATH}/reconcile/adopt`;
const ALL_FEATURES = [
  ...CUSTOMER_GROUPS_FEATURES,
  'customer_groups.terms.view',
  'customer_groups.terms.manage',
  'customers.people.view',
  'customers.people.manage',
];

test.describe('TC-CGRP-042: customer groups org-scoped write protection (#13883)', () => {
  test('blocks cross-org group writes (409) and default/priority/adopt writes (403) while preserving controls', async ({
    request,
  }) => {
    test.slow();
    const superadminToken = await getAuthToken(request, 'superadmin');
    const stamp = uniqueStamp();

    let tenantAdmin: SecondTenantActor | null = null;
    let orgBId: string | null = null;
    let orgBAdmin: ScopedActor | null = null;
    let customerAId: string | null = null;
    let customerBId: string | null = null;
    let parentGroupId: string | null = null;
    let sharedGroupId: string | null = null;
    let defaultGroupId: string | null = null;
    let orgBGroupId: string | null = null;
    let orgBCreatedGroupId: string | null = null;
    let membershipAId: string | null = null;
    let membershipBId: string | null = null;

    try {
      // Isolated tenant with Org A (tenantAdmin.organizationId) and Org B (orgBId).
      tenantAdmin = await createSecondTenantActor(request, superadminToken, stamp, ALL_FEATURES);
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA CGRP 042 Org B ${stamp}`,
        tenantId: tenantAdmin.tenantId,
      });
      orgBAdmin = await createScopedActor(request, superadminToken, {
        tenantId: tenantAdmin.tenantId,
        organizationId: orgBId,
        features: ALL_FEATURES,
        label: 'org-b-admin',
        stamp,
      });

      // Seed one customer in Org A and one customer in Org B.
      customerAId = await createPersonFixture(request, tenantAdmin.token, {
        firstName: 'OrgA',
        lastName: `Customer ${stamp}`,
        displayName: `OrgA Customer ${stamp}`,
      });
      const customerBRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
        token: orgBAdmin.token,
        selectedOrgId: orgBId,
        data: {
          firstName: 'OrgB',
          lastName: `Customer ${stamp}`,
          displayName: `OrgB Customer ${stamp}`,
        },
      });
      expect(customerBRes.status(), 'Org B customer creation should succeed').toBe(201);
      customerBId = (await readJsonSafe<{ id?: string }>(customerBRes))?.id ?? null;
      expect(customerBId).toBeTruthy();

      // Seed groups as unrestricted tenantAdmin:
      // - parentGroup (priority 10, no direct members) -> parent of sharedGroup
      // - sharedGroup (priority 20, member = customerA in Org A)
      // - defaultGroup (priority 30, isDefault = true, 0 direct members)
      // - orgBGroup (priority 40, member = customerB in Org B)
      parentGroupId = await createCustomerGroupFixture(request, tenantAdmin.token, {
        code: `qa-cgrp-042-parent-${stamp}`,
        name: `QA CGRP 042 Parent ${stamp}`,
        kind: 'b2b',
        priority: 10,
      });
      sharedGroupId = await createCustomerGroupFixture(request, tenantAdmin.token, {
        code: `qa-cgrp-042-shared-${stamp}`,
        name: `QA CGRP 042 Shared ${stamp}`,
        kind: 'b2b',
        parentId: parentGroupId,
        priority: 20,
      });
      defaultGroupId = await createCustomerGroupFixture(request, tenantAdmin.token, {
        code: `qa-cgrp-042-default-${stamp}`,
        name: `QA CGRP 042 Default ${stamp}`,
        kind: 'b2c',
        priority: 30,
        isDefault: true,
      });
      orgBGroupId = await createCustomerGroupFixture(request, tenantAdmin.token, {
        code: `qa-cgrp-042-orgb-${stamp}`,
        name: `QA CGRP 042 OrgB ${stamp}`,
        kind: 'b2b',
        priority: 40,
      });

      membershipAId = await createCustomerGroupMembershipFixture(request, tenantAdmin.token, {
        groupId: sharedGroupId,
        customerId: customerAId,
      });
      // `customerBId` belongs to Org B; create its membership under Org B scope so
      // `tenantAdmin`'s default home-org filter (Org A) does not reject it.
      membershipBId = await createCustomerGroupMembershipFixture(request, orgBAdmin.token, {
        groupId: orgBGroupId,
        customerId: customerBId!,
      });

      // === Exploit Step 1: Org-B admin tries to change terms of group with Org-A member -> 409 ===
      const putSharedTerms = await apiRequest(request, 'PUT', `${GROUPS_PATH}/${sharedGroupId}/terms`, {
        token: orgBAdmin.token,
        data: { allowPurchaseOnAccount: true, approvalRequiredAbove: null, defaultCreditLimit: '100000' },
      });
      expect(putSharedTerms.status(), 'Org-B admin PUT terms on shared group must return 409').toBe(409);

      // Verify terms remain unset when read by unrestricted admin.
      const readSharedTerms = await apiRequest(request, 'GET', `${GROUPS_PATH}/${sharedGroupId}/terms`, {
        token: tenantAdmin.token,
      });
      expect(readSharedTerms.status()).toBe(200);
      expect((await readJsonSafe<{ terms?: unknown }>(readSharedTerms))?.terms).toBeNull();

      // Parent of sharedGroup has 0 direct members but its child has Org-A's customer -> 409.
      const putParentTerms = await apiRequest(request, 'PUT', `${GROUPS_PATH}/${parentGroupId}/terms`, {
        token: orgBAdmin.token,
        data: { allowPurchaseOnAccount: true, defaultCreditLimit: '50000' },
      });
      expect(putParentTerms.status(), 'Org-B admin PUT terms on parent of shared group must return 409').toBe(409);

      // === Exploit Step 3a: Org-B admin tries to update group with Org-A member -> 409 ===
      const updateShared = await apiRequest(request, 'PUT', GROUPS_PATH, {
        token: orgBAdmin.token,
        data: { id: sharedGroupId, name: 'Hijacked Shared Name' },
      });
      expect(updateShared.status(), 'Org-B admin PUT update on shared group must return 409').toBe(409);

      const updateParent = await apiRequest(request, 'PUT', GROUPS_PATH, {
        token: orgBAdmin.token,
        data: { id: parentGroupId, name: 'Hijacked Parent Name' },
      });
      expect(updateParent.status(), 'Org-B admin PUT update on parent of shared group must return 409').toBe(409);

      // === Exploit Step 3b: Org-B admin tries to reorder group with Org-A member -> 409 ===
      const reorderShared = await apiRequest(request, 'POST', REORDER_PATH, {
        token: orgBAdmin.token,
        data: { ids: [orgBGroupId, sharedGroupId] },
      });
      expect(reorderShared.status(), 'Org-B admin POST reorder including shared group must return 409').toBe(409);

      // Verify sharedGroup was completely untouched.
      const verifyShared = await apiRequest(request, 'GET', `${GROUPS_PATH}?id=${encodeURIComponent(sharedGroupId)}`, {
        token: tenantAdmin.token,
      });
      expect(verifyShared.status()).toBe(200);
      const sharedRow = (await readJsonSafe<{ items?: Array<{ name: string; priority: number }> }>(verifyShared))?.items?.[0];
      expect(sharedRow).toMatchObject({ name: `QA CGRP 042 Shared ${stamp}`, priority: 20 });

      // === Existing Controls ===
      const deleteShared = await apiRequest(request, 'DELETE', `${GROUPS_PATH}?id=${encodeURIComponent(sharedGroupId)}`, {
        token: orgBAdmin.token,
      });
      expect(deleteShared.status(), 'DELETE shared group control must return 409').toBe(409);
      const deleteSharedBody = await readJsonSafe<{ error?: string }>(deleteShared);
      expect(deleteSharedBody?.error).toBe(
        'This group has members in organizations you cannot access, so you cannot delete it.',
      );

      const addCustomerA = await apiRequest(request, 'POST', MEMBERSHIPS_PATH, {
        token: orgBAdmin.token,
        data: { groupId: orgBGroupId, customerId: customerAId },
      });
      expect(addCustomerA.status(), 'POST membership with Org-A customer control must return 400').toBe(400);

      // === All-organizations requirements: default group, priority, reorder, adopt -> 403 ===
      const createDefault = await apiRequest(request, 'POST', GROUPS_PATH, {
        token: orgBAdmin.token,
        data: { code: `qa-cgrp-042-baddef-${stamp}`, name: 'Bad Default', kind: 'b2b', priority: 90, isDefault: true },
      });
      expect(createDefault.status(), 'Org-B admin POST create with isDefault=true must return 403').toBe(403);

      const promoteDefault = await apiRequest(request, 'PUT', GROUPS_PATH, {
        token: orgBAdmin.token,
        data: { id: orgBGroupId, isDefault: true },
      });
      expect(promoteDefault.status(), 'Org-B admin PUT isDefault=true on Org-B group must return 403').toBe(403);

      const changePriority = await apiRequest(request, 'PUT', GROUPS_PATH, {
        token: orgBAdmin.token,
        data: { id: orgBGroupId, priority: 99 },
      });
      expect(changePriority.status(), 'Org-B admin PUT priority change on Org-B group must return 403').toBe(403);

      const editDefault = await apiRequest(request, 'PUT', GROUPS_PATH, {
        token: orgBAdmin.token,
        data: { id: defaultGroupId, name: 'Hijacked Default' },
      });
      expect(editDefault.status(), 'Org-B admin PUT on default group must return 403').toBe(403);

      const editDefaultTerms = await apiRequest(request, 'PUT', `${GROUPS_PATH}/${defaultGroupId}/terms`, {
        token: orgBAdmin.token,
        data: { allowPurchaseOnAccount: true, defaultCreditLimit: '50000' },
      });
      expect(editDefaultTerms.status(), 'Org-B admin PUT terms on default group must return 403').toBe(403);

      const deleteDefault = await apiRequest(request, 'DELETE', `${GROUPS_PATH}?id=${encodeURIComponent(defaultGroupId)}`, {
        token: orgBAdmin.token,
      });
      expect(deleteDefault.status(), 'Org-B admin DELETE on default group must return 403').toBe(403);

      const reorderOrgBOnly = await apiRequest(request, 'POST', REORDER_PATH, {
        token: orgBAdmin.token,
        data: { ids: [orgBGroupId] },
      });
      expect(reorderOrgBOnly.status(), 'Org-B admin POST reorder on Org-B-only group must return 403').toBe(403);

      const adoptAsOrgB = await apiRequest(request, 'POST', ADOPT_PATH, {
        token: orgBAdmin.token,
        data: {},
      });
      expect(adoptAsOrgB.status(), 'Org-B admin POST reconcile/adopt must return 403').toBe(403);

      // === Positive controls: Org-B admin manages own non-default group ===
      const createOwn = await apiRequest(request, 'POST', GROUPS_PATH, {
        token: orgBAdmin.token,
        data: { code: `qa-cgrp-042-own-${stamp}`, name: 'Org B Own', kind: 'b2b', priority: 60, isDefault: false },
      });
      expect(createOwn.status(), 'Org-B admin creating non-default group should return 201').toBe(201);
      orgBCreatedGroupId = (await readJsonSafe<{ id?: string }>(createOwn))?.id ?? null;
      expect(orgBCreatedGroupId).toBeTruthy();

      const updateOwn = await apiRequest(request, 'PUT', GROUPS_PATH, {
        token: orgBAdmin.token,
        data: { id: orgBGroupId, name: `QA CGRP 042 OrgB Updated ${stamp}`, priority: 40, isDefault: false },
      });
      expect(updateOwn.status(), 'Org-B admin updating details of Org-B-only group should return 200').toBe(200);

      const termsOwn = await apiRequest(request, 'PUT', `${GROUPS_PATH}/${orgBGroupId}/terms`, {
        token: orgBAdmin.token,
        data: { paymentTermsDays: 14 },
      });
      expect(termsOwn.status(), 'Org-B admin setting terms on Org-B-only group should return 200').toBe(200);

      const deleteOwn = await apiRequest(
        request,
        'DELETE',
        `${GROUPS_PATH}?id=${encodeURIComponent(orgBCreatedGroupId!)}`,
        { token: orgBAdmin.token },
      );
      expect(deleteOwn.status(), 'Org-B admin deleting own non-default group should return 200').toBe(200);
      orgBCreatedGroupId = null;

      // === Positive controls: unrestricted admin succeeds even with om_selected_org=orgB ===
      const unrestrictedTerms = await apiRequestWithSelectedOrg(
        request,
        'PUT',
        `${GROUPS_PATH}/${sharedGroupId}/terms`,
        {
          token: tenantAdmin.token,
          selectedOrgId: orgBId,
          data: { paymentTermsDays: 30 },
        },
      );
      expect(unrestrictedTerms.status(), 'Unrestricted admin PUT terms on shared group should return 200').toBe(200);

      const unrestrictedReorder = await apiRequestWithSelectedOrg(request, 'POST', REORDER_PATH, {
        token: tenantAdmin.token,
        selectedOrgId: orgBId,
        data: { ids: [orgBGroupId, sharedGroupId] },
      });
      expect(unrestrictedReorder.status(), 'Unrestricted admin POST reorder should return 200').toBe(200);

      const unrestrictedAdopt = await apiRequestWithSelectedOrg(request, 'POST', ADOPT_PATH, {
        token: tenantAdmin.token,
        selectedOrgId: orgBId,
        data: {},
      });
      expect(unrestrictedAdopt.status(), 'Unrestricted admin POST reconcile/adopt should return 200').toBe(200);
    } finally {
      if (tenantAdmin) {
        await deleteCustomerGroupMembershipIfExists(request, tenantAdmin.token, membershipAId);
        if (membershipBId && orgBId) {
          await apiRequestWithSelectedOrg(
            request,
            'DELETE',
            `${MEMBERSHIPS_PATH}?id=${encodeURIComponent(membershipBId)}`,
            { token: tenantAdmin.token, selectedOrgId: orgBId },
          ).catch(() => undefined);
        }
        await deleteCustomerGroupIfExists(request, tenantAdmin.token, orgBCreatedGroupId);
        await deleteCustomerGroupIfExists(request, tenantAdmin.token, orgBGroupId);
        await deleteCustomerGroupIfExists(request, tenantAdmin.token, defaultGroupId);
        await deleteCustomerGroupIfExists(request, tenantAdmin.token, sharedGroupId);
        await deleteCustomerGroupIfExists(request, tenantAdmin.token, parentGroupId);
        await deleteEntityIfExists(request, tenantAdmin.token, '/api/customers/people', customerAId);
        if (customerBId && orgBId) {
          await apiRequestWithSelectedOrg(
            request,
            'DELETE',
            `/api/customers/people?id=${encodeURIComponent(customerBId)}`,
            { token: tenantAdmin.token, selectedOrgId: orgBId },
          ).catch(() => undefined);
        }
      }
      await cleanupScopedActor(request, superadminToken, orgBAdmin);
      await deleteOrganizationIfExists(request, superadminToken, orgBId);
      await cleanupSecondTenantActor(request, superadminToken, tenantAdmin);
    }
  });
});
