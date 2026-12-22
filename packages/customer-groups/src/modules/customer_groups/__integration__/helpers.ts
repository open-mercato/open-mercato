import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';

/**
 * Shared fixtures for the `customer_groups` Phase 1 integration suite
 * (TC-CGRP-*). Provisions a genuine SECOND TENANT (not just a second
 * organization) because `CustomerGroup`/`CustomerGroupMembership` are
 * tenant-scoped, not organization-scoped (see the doc comments on
 * `CustomerGroup.organizationId` in `data/entities.ts`) — an org-B fixture
 * inside the same tenant would not exercise the actual isolation boundary
 * these routes rely on (`ctx.auth.tenantId`, `orgField: null`).
 *
 * Mirrors the local `createTenant`/`createOrganization`/`createUser` helpers
 * in `packages/core/src/modules/auth/__integration__/TC-AUTH-047-cross-tenant-email.spec.ts`
 * and the role/ACL provisioning in
 * `packages/core/src/modules/warranty_claims/__integration__/TC-WC-007-tenant-isolation.spec.ts`.
 */

export function uniqueStamp(): string {
  return `${Date.now()}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
}

/**
 * `CustomerGroup.priority` carries a unique index scoped to `(tenant_id,
 * priority)` (partial, excluding soft-deleted rows — see `data/entities.ts`).
 * All `admin@acme.com` fixtures across every TC-CGRP spec share the SAME
 * tenant, and Playwright can run spec files concurrently, so a fixed literal
 * priority (e.g. `500`) risks a cross-file collision. Derive a
 * near-unique value from the stamp plus a small per-fixture offset instead.
 */
export function fixturePriority(stamp: string, offset = 0): number {
  const numeric = Number(stamp.split('_')[0]) % 1_000_000;
  return 2_000_000 + numeric + offset;
}

/**
 * The person page folds the tabs that do not fit into a More menu, and the
 * injected Groups tab arrives after the built-in ones. Depending on its
 * priority and the width it lands inline or in the menu, so keep looking until
 * it shows up in one of them.
 */
export async function openGroupsTab(page: Page): Promise<void> {
  await expect(async () => {
    const groupsTab = page.getByRole('tab', { name: 'Groups' });
    if (await groupsTab.isVisible()) {
      await groupsTab.click();
      return;
    }
    await page.getByTestId('detail-tabs-more').click({ timeout: 2_000 });
    await page.getByRole('menuitem', { name: 'Groups' }).click({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
}

/**
 * Opens the injected Credit tab on a person or company page, inline or from the More menu.
 * On a narrow person page the tab rail sits behind the Details/Activity switch.
 */
export async function openCreditTab(page: Page, label = 'Credit', activityLabel = 'Activity'): Promise<void> {
  await expect(async () => {
    const creditTab = page.getByRole('tab', { name: label, exact: true });
    if (await creditTab.isVisible()) {
      await creditTab.click();
      return;
    }
    const activityTab = page.getByRole('tab', { name: activityLabel, exact: true });
    if (await activityTab.isVisible()) await activityTab.click();
    await page.getByTestId('detail-tabs-more').click({ timeout: 2_000 });
    await page.getByRole('menuitem', { name: label, exact: true }).click({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
}

export const CUSTOMER_GROUPS_FEATURES = [
  'customer_groups.groups.view',
  'customer_groups.groups.manage',
  'customer_groups.memberships.view',
  'customer_groups.memberships.manage',
];

export async function createTenantFixture(
  request: APIRequestContext,
  superadminToken: string,
  name: string,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/directory/tenants', {
    token: superadminToken,
    data: { name },
  });
  expect(response.status(), 'POST /api/directory/tenants should return 201').toBe(201);
  return expectId(
    (await readJsonSafe<{ id?: string }>(response))?.id,
    'tenant fixture should return an id',
  );
}

export async function deleteTenantIfExists(
  request: APIRequestContext,
  superadminToken: string | null,
  tenantId: string | null,
): Promise<void> {
  if (!superadminToken || !tenantId) return;
  await apiRequest(request, 'DELETE', `/api/directory/tenants?id=${encodeURIComponent(tenantId)}`, {
    token: superadminToken,
  }).catch(() => undefined);
}

export type SecondTenantActor = {
  tenantId: string;
  organizationId: string;
  roleId: string;
  userId: string;
  token: string;
};

/**
 * Provisions a fresh tenant + organization + role (granted the full
 * customer_groups Phase 1 feature set) + user, then mints an auth token for
 * that user. The returned token is scoped to a tenant that is guaranteed to
 * be distinct from the default `admin@acme.com` tenant, so any record
 * visible to it that was created under the default tenant is a genuine
 * cross-tenant leak.
 */
export async function createSecondTenantActor(
  request: APIRequestContext,
  superadminToken: string,
  stamp: string,
  features: string[] = CUSTOMER_GROUPS_FEATURES,
): Promise<SecondTenantActor> {
  const tenantId = await createTenantFixture(request, superadminToken, `QA CGRP Tenant B ${stamp}`);
  const organizationId = await createOrganizationFixture(request, superadminToken, {
    name: `QA CGRP Org B ${stamp}`,
    tenantId,
  });
  const roleId = await createRoleFixture(request, superadminToken, {
    name: `QA CGRP Org B Role ${stamp}`,
    tenantId,
  });
  await setRoleAclFeatures(request, superadminToken, {
    roleId,
    features,
    organizations: [organizationId],
  });
  const email = `qa-cgrp-${stamp}@test.invalid`;
  const password = 'QaValid1!Pass';
  const userId = await createUserFixture(request, superadminToken, {
    email,
    password,
    organizationId,
    roles: [roleId],
  });
  const token = await getAuthToken(request, email, password);
  return { tenantId, organizationId, roleId, userId, token };
}

export async function cleanupSecondTenantActor(
  request: APIRequestContext,
  superadminToken: string,
  actor: SecondTenantActor | null,
): Promise<void> {
  if (!actor) return;
  await deleteUserIfExists(request, superadminToken, actor.userId);
  await deleteRoleIfExists(request, superadminToken, actor.roleId);
  await deleteOrganizationIfExists(request, superadminToken, actor.organizationId);
  await deleteTenantIfExists(request, superadminToken, actor.tenantId);
}
