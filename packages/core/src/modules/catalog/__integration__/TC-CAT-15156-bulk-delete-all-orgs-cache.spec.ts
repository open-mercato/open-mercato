import { randomInt } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { login, setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth';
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
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { drainIntegrationQueue, shouldDrainIntegrationQueues } from '@open-mercato/core/helpers/integration/queue';

export const integrationMeta = { dependsOnModules: ['progress'] };

const BULK_DELETE_QUEUE = 'catalog-product-bulk-delete';

type CreateResponse = { id?: string };

async function createProductFixture(
  request: APIRequestContext,
  token: string,
  orgId: string,
  title: string,
  sku: string,
): Promise<string> {
  const res = await apiRequestWithSelectedOrg(request, 'POST', '/api/catalog/products', {
    token,
    selectedOrgId: orgId,
    data: { title, sku },
  });
  expect(res.status(), `creating ${title} should return 201`).toBe(201);
  const body = await readJsonSafe<CreateResponse>(res);
  return expectId(body?.id, `${title} id`);
}

async function verifyBulkDeleteClearsAllOrgsList(params: {
  page: Page;
  stamp: string;
  parentProductTitle: string;
  childProductTitle: string;
}): Promise<void> {
  const { page, stamp, parentProductTitle, childProductTitle } = params;

  const sseReady = page.waitForResponse(
    (response) =>
      response.status() === 200
      && (response.headers()['content-type'] ?? '').includes('text/event-stream'),
    { timeout: 15_000 },
  );
  await page.goto('/backend/catalog/products', { waitUntil: 'domcontentloaded' });
  await sseReady;

  const orgSwitcher = page.getByRole('button', { name: /^Organization:/ });
  await expect(orgSwitcher).toBeVisible({ timeout: 15_000 });
  await orgSwitcher.click();
  const allOrgsOption = page.getByRole('button', { name: 'All organizations', exact: true });
  await expect(allOrgsOption).toBeVisible({ timeout: 10_000 });
  await allOrgsOption.click();
  await expect(page.getByRole('button', { name: 'Organization: All organizations', exact: true })).toBeVisible({
    timeout: 10_000,
  });

  // Search for both products and prime the CRUD list cache before bulk deletion starts.
  const searchBox = page.getByRole('searchbox', { name: 'Search', exact: true });
  await expect(searchBox).toBeVisible({ timeout: 10_000 });
  const initialSearchResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET'
      && response.url().includes('/api/catalog/products')
      && response.url().includes(encodeURIComponent(stamp)),
    { timeout: 15_000 },
  );
  await searchBox.fill(stamp);
  await initialSearchResponse;

  const productsTable = page.getByRole('table');
  await expect(productsTable.getByText(parentProductTitle, { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(productsTable.getByText(childProductTitle, { exact: true })).toBeVisible({ timeout: 15_000 });

  // Click Refresh once to warm/confirm the list cache before bulk deletion.
  const primedHitResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET'
      && response.url().includes('/api/catalog/products')
      && response.url().includes(encodeURIComponent(stamp)),
    { timeout: 15_000 },
  );
  await page.getByRole('button', { name: 'Refresh', exact: true }).first().click();
  const primedRes = await primedHitResponse;
  const cacheEnabled = parseBooleanToken(process.env.ENABLE_CRUD_API_CACHE) === true;
  if (cacheEnabled) {
    expect(
      primedRes.headers()['x-om-cache'],
      'list cache must be active and warm (ENABLE_CRUD_API_CACHE=true) before bulk delete',
    ).toBe('hit');
  }

  // Record post-delete GET /api/catalog/products responses for diagnostics.
  const postDeleteResponses: Array<{ cache: string | undefined; ids: string[] }> = [];
  let trackingPostDelete = false;
  page.on('response', async (response) => {
    if (!trackingPostDelete) return;
    if (response.request().method() !== 'GET') return;
    if (!response.url().includes('/api/catalog/products')) return;
    if (!response.url().includes(encodeURIComponent(stamp))) return;
    const body = await response.json().catch(() => null) as { items?: Array<{ id?: string }> } | null;
    postDeleteResponses.push({
      cache: response.headers()['x-om-cache'],
      ids: (body?.items ?? []).map((item) => String(item.id ?? '')),
    });
  });

  // Select both rows and click "Delete selected".
  const selectAllCheckbox = page.getByRole('checkbox', { name: 'Select all', exact: true });
  await expect(selectAllCheckbox).toBeVisible({ timeout: 10_000 });
  await selectAllCheckbox.check();
  await expect(page.getByText('2 selected', { exact: true })).toBeVisible({ timeout: 10_000 });

  const deleteSelectedButton = page.getByRole('button', { name: 'Delete selected', exact: true });
  await expect(deleteSelectedButton).toBeVisible({ timeout: 10_000 });
  await deleteSelectedButton.click();

  const confirmDialog = page.getByRole('alertdialog');
  await expect(confirmDialog).toBeVisible({ timeout: 10_000 });

  trackingPostDelete = true;
  const bulkDeletePost = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST'
      && response.url().includes('/api/catalog/bulk-delete'),
    { timeout: 15_000 },
  );
  await confirmDialog.getByRole('button', { name: 'Delete', exact: true }).click();
  const bulkRes = await bulkDeletePost;
  expect(bulkRes.status(), 'bulk-delete request should be accepted').toBe(202);

  if (shouldDrainIntegrationQueues()) {
    await drainIntegrationQueue(BULK_DELETE_QUEUE);
  }

  // Neither product should remain visible — without clicking Refresh or reloading.
  await expect(
    productsTable.getByText(parentProductTitle, { exact: true }),
    `parent product stayed visible after bulk delete (responses: ${JSON.stringify(postDeleteResponses)})`,
  ).toHaveCount(0, { timeout: 20_000 });
  await expect(
    productsTable.getByText(childProductTitle, { exact: true }),
    `child product stayed visible after bulk delete (responses: ${JSON.stringify(postDeleteResponses)})`,
  ).toHaveCount(0, { timeout: 20_000 });
}

/**
 * TC-CAT-15156: With ENABLE_CRUD_API_CACHE=true and "All organizations" selected,
 * products deleted in bulk across a parent and child organization must disappear
 * from /backend/catalog/products automatically without a manual Refresh (#15156).
 */
test.describe('TC-CAT-15156: catalog bulk-delete cache invalidation under All organizations (#15156)', () => {
  test('superadmin bulk-deleted products across parent and child orgs disappear immediately under All organizations with list cache enabled', async ({
    page,
    request,
  }) => {
    test.slow();
    const stamp = `qa15156-sa-${Date.now()}-${randomInt(1_000_000)}`;
    const parentProductTitle = `Parent Product ${stamp}`;
    const childProductTitle = `Child Product ${stamp}`;

    let superadminToken: string | null = null;
    let parentOrgId: string | null = null;
    let childOrgId: string | null = null;
    let parentProductId: string | null = null;
    let childProductId: string | null = null;

    try {
      superadminToken = await getAuthToken(request, 'superadmin');
      const scope = getTokenScope(superadminToken);

      parentOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA 15156 Parent ${stamp}`,
        tenantId: scope.tenantId,
      });
      childOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA 15156 Child ${stamp}`,
        tenantId: scope.tenantId,
        parentId: parentOrgId,
      });

      parentProductId = await createProductFixture(request, superadminToken, parentOrgId, parentProductTitle, `SKU-P-${stamp}`);
      childProductId = await createProductFixture(request, superadminToken, childOrgId, childProductTitle, `SKU-C-${stamp}`);

      await login(page, 'superadmin');
      await verifyBulkDeleteClearsAllOrgsList({
        page,
        stamp,
        parentProductTitle,
        childProductTitle,
      });
    } finally {
      for (const [orgId, productId] of [
        [childOrgId, childProductId],
        [parentOrgId, parentProductId],
      ] as const) {
        if (superadminToken && orgId && productId) {
          await apiRequestWithSelectedOrg(
            request,
            'DELETE',
            `/api/catalog/products?id=${encodeURIComponent(productId)}`,
            { token: superadminToken, selectedOrgId: orgId },
          ).catch(() => undefined);
        }
      }
      await deleteOrganizationIfExists(request, superadminToken, childOrgId);
      await deleteOrganizationIfExists(request, superadminToken, parentOrgId);
    }
  });

  test('non-superadmin unrestricted tenant admin bulk-deleted products across parent and child orgs disappear immediately under All organizations with list cache enabled', async ({
    page,
    request,
  }) => {
    test.slow();
    const stamp = `qa15156-admin-${Date.now()}-${randomInt(1_000_000)}`;
    const parentProductTitle = `Admin Parent ${stamp}`;
    const childProductTitle = `Admin Child ${stamp}`;
    const adminEmail = `qa-15156-admin-${stamp}@acme.com`;
    const adminPassword = `QaCat15156!${randomInt(10_000, 99_999)}`;

    let superadminToken: string | null = null;
    let parentOrgId: string | null = null;
    let childOrgId: string | null = null;
    let roleId: string | null = null;
    let userId: string | null = null;
    let parentProductId: string | null = null;
    let childProductId: string | null = null;

    try {
      superadminToken = await getAuthToken(request, 'superadmin');
      const scope = getTokenScope(superadminToken);

      parentOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA 15156 Admin Parent ${stamp}`,
        tenantId: scope.tenantId,
      });
      childOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA 15156 Admin Child ${stamp}`,
        tenantId: scope.tenantId,
        parentId: parentOrgId,
      });

      roleId = await createRoleFixture(request, superadminToken, {
        name: `qa_15156_admin_${stamp}`,
        tenantId: scope.tenantId,
      });
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: [
          'catalog.products.view',
          'catalog.products.manage',
          'currencies.view',
          'dictionaries.view',
          'progress.view',
        ],
        organizations: null,
      });

      userId = await createUserFixture(request, superadminToken, {
        email: adminEmail,
        password: adminPassword,
        organizationId: parentOrgId,
        roles: [roleId],
      });
      const adminToken = await getAuthToken(request, adminEmail, adminPassword);

      parentProductId = await createProductFixture(request, superadminToken, parentOrgId, parentProductTitle, `SKU-AP-${stamp}`);
      childProductId = await createProductFixture(request, superadminToken, childOrgId, childProductTitle, `SKU-AC-${stamp}`);

      await setAuthSessionCookies(page, adminToken);
      await verifyBulkDeleteClearsAllOrgsList({
        page,
        stamp,
        parentProductTitle,
        childProductTitle,
      });
    } finally {
      for (const [orgId, productId] of [
        [childOrgId, childProductId],
        [parentOrgId, parentProductId],
      ] as const) {
        if (superadminToken && orgId && productId) {
          await apiRequestWithSelectedOrg(
            request,
            'DELETE',
            `/api/catalog/products?id=${encodeURIComponent(productId)}`,
            { token: superadminToken, selectedOrgId: orgId },
          ).catch(() => undefined);
        }
      }
      await deleteUserIfExists(request, superadminToken, userId);
      await deleteRoleIfExists(request, superadminToken, roleId);
      await deleteOrganizationIfExists(request, superadminToken, childOrgId);
      await deleteOrganizationIfExists(request, superadminToken, parentOrgId);
    }
  });
});
