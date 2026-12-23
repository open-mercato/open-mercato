import { randomInt } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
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
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue';

export const integrationMeta = { dependsOnModules: ['progress'] }

type CreateResponse = { id?: string };
type ProductListResponse = { items?: Array<Record<string, unknown>> };
type BulkDeleteResponse = { ok?: boolean; progressJobId?: string | null; message?: string };
type ProgressJobResponse = {
  id?: string;
  status?: string;
  organizationId?: string | null;
  processedCount?: number;
  resultSummary?: { affectedCount?: number };
  errorMessage?: string | null;
};

const PROGRESS_POLL_INTERVAL_MS = 300;
const PROGRESS_POLL_TIMEOUT_MS = 30_000;
const BULK_DELETE_QUEUE = 'catalog-product-bulk-delete';

/**
 * TC-CAT-043: Bulk-delete progress job and worker payload stay scoped to the
 * organization SELECTED via the header/cookie override, not the caller's home
 * organization (#6523 / PR #6534).
 *
 * `POST /api/catalog/bulk-delete` used to scope its progress job and
 * queue payload with `auth.orgId` (the caller's home organization) instead of
 * `resolveOrganizationScopeForRequest(...).selectedId ?? auth.orgId`. For a
 * non-superadmin user with access to two organizations, selecting the non-home
 * organization before bulk-deleting used to run the operation against the
 * wrong organization: the request looked like it targeted org B but silently
 * touched org A (or failed to touch org B at all).
 *
 * This test proves the real boundary end-to-end (API + queue worker), not the
 * unit test's mocked `resolveOrganizationScopeForRequest`/queue:
 * - a non-superadmin user homed in org A, with role-ACL access to org A and
 *   org B, bulk-deletes product P_B with org B selected -> P_B must be gone.
 * - the same user submits P_A and the already deleted P_B with org B selected.
 *   Both are absent within org B, so the operation completes and P_A remains
 *   available in org A.
 */
test.describe('TC-CAT-043: catalog bulk-delete organization scope (#6523)', () => {
  test('bulk-delete respects the selected organization, not the caller home org', async ({ request }) => {
    test.slow();
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`;
    const password = 'QaCat036!Pass1';
    const email = `qa-tc-cat-036-${stamp}@acme.com`;

    let superadminToken: string | null = null;
    let orgAId: string | null = null;
    let orgBId: string | null = null;
    let roleId: string | null = null;
    let userId: string | null = null;
    let userToken: string | null = null;
    let productAId: string | null = null;
    let productBId: string | null = null;

    try {
      superadminToken = await getAuthToken(request, 'superadmin');
      const scope = getTokenScope(superadminToken);

      orgAId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-CAT-043 Org A ${stamp}`,
        tenantId: scope.tenantId,
      });
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-CAT-043 Org B ${stamp}`,
        tenantId: scope.tenantId,
      });

      roleId = await createRoleFixture(request, superadminToken, {
        name: `qa_tc_cat_036_${stamp}`,
        tenantId: scope.tenantId,
      });
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: [
          'catalog.products.view',
          'catalog.products.manage',
          'currencies.view',
          'dictionaries.view',
        ],
        organizations: [orgAId, orgBId],
      });

      userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: orgAId,
        roles: [roleId],
      });
      userToken = await getAuthToken(request, email, password);

      // P_A lives in the user's home organization (org A) — no selection override needed.
      const productAResponse = await apiRequest(request, 'POST', '/api/catalog/products', {
        token: userToken,
        data: { title: `QA TC-CAT-043 Product A ${stamp}` },
      });
      const productABody = await readJsonSafe<CreateResponse>(productAResponse);
      expect(productAResponse.status(), 'creating product A should return 201').toBe(201);
      productAId = expectId(productABody?.id, 'Product A creation response should include id');

      // P_B is created with org B explicitly selected via the same cookie override
      // the bulk-delete route now honors.
      const productBResponse = await apiRequestWithSelectedOrg(request, 'POST', '/api/catalog/products', {
        token: userToken,
        selectedOrgId: orgBId,
        data: { title: `QA TC-CAT-043 Product B ${stamp}` },
      });
      const productBBody = await readJsonSafe<CreateResponse>(productBResponse);
      expect(productBResponse.status(), 'creating product B (org B selected) should return 201').toBe(201);
      productBId = expectId(productBBody?.id, 'Product B creation response should include id');

      // Sanity check the fixture setup: product B must actually be visible when
      // org B is selected, proving the role ACL granted access to both orgs and
      // the selection was honored (not silently rejected/fell back to org A).
      const productBReadback = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/catalog/products?id=${encodeURIComponent(productBId)}`,
        { token: userToken, selectedOrgId: orgBId },
      );
      const productBReadbackBody = await readJsonSafe<ProductListResponse>(productBReadback);
      expect(productBReadback.status(), 'reading product B with org B selected should return 200').toBe(200);
      expect(
        productBReadbackBody?.items?.length,
        'product B should be visible with org B selected',
      ).toBe(1);

      // --- Scenario 1: correct scope. Bulk-delete P_B with org B selected. ---
      const bulkDeleteBResponse = await apiRequestWithSelectedOrg(
        request,
        'POST',
        '/api/catalog/bulk-delete',
        {
          token: userToken,
          selectedOrgId: orgBId,
          data: { confirm: true, ids: [productBId], scope: 'selected' },
        },
      );
      const bulkDeleteBBody = await readJsonSafe<BulkDeleteResponse>(bulkDeleteBResponse);
      expect(bulkDeleteBResponse.status(), 'bulk-delete of product B should be accepted').toBe(202);
      const jobBId = expectId(
        bulkDeleteBBody?.progressJobId ?? undefined,
        'bulk-delete response should include a progressJobId',
      );

      // The progress job is scoped to org B, not the caller's home org (org A), so
      // it can only be read back with org B selected; the job-detail route scopes
      // its lookup to the selected organization.
      const jobB = await waitForProgressJob(request, superadminToken, orgBId, jobBId);
      expect(
        jobB.status,
        `progress job for product B deletion should complete when org B is selected (job: ${JSON.stringify(jobB)})`,
      ).toBe('completed');

      const productBAfterDelete = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/catalog/products?id=${encodeURIComponent(productBId)}`,
        { token: userToken, selectedOrgId: orgBId },
      );
      const productBAfterDeleteBody = await readJsonSafe<ProductListResponse>(productBAfterDelete);
      expect(productBAfterDelete.status(), 'reading product B after deletion should return 200').toBe(200);
      expect(
        productBAfterDeleteBody?.items?.length,
        'product B must be gone after the org-B-scoped bulk-delete',
      ).toBe(0);

      // --- Scenario 2: delete a product from another org and an already-deleted product. ---
      const bulkDeleteAResponse = await apiRequestWithSelectedOrg(
        request,
        'POST',
        '/api/catalog/bulk-delete',
        {
          token: userToken,
          selectedOrgId: orgBId,
          data: { confirm: true, ids: [productAId, productBId], scope: 'selected' },
        },
      );
      const bulkDeleteABody = await readJsonSafe<BulkDeleteResponse>(bulkDeleteAResponse);
      expect(bulkDeleteAResponse.status(), 'bulk-delete request for product A should be accepted').toBe(202);
      const jobAId = expectId(
        bulkDeleteABody?.progressJobId ?? undefined,
        'bulk-delete response should include a progressJobId',
      );

      const jobA = await waitForProgressJob(request, superadminToken, orgBId, jobAId);
      expect(jobA).toMatchObject({
        status: 'completed',
        processedCount: 2,
        resultSummary: { affectedCount: 2 },
      });

      const productAAfterWrongScopeDelete = await apiRequest(
        request,
        'GET',
        `/api/catalog/products?id=${encodeURIComponent(productAId)}`,
        { token: userToken },
      );
      const productAAfterWrongScopeDeleteBody = await readJsonSafe<ProductListResponse>(
        productAAfterWrongScopeDelete,
      );
      expect(productAAfterWrongScopeDelete.status(), 'reading product A should return 200').toBe(200);
      expect(
        productAAfterWrongScopeDeleteBody?.items?.length,
        'product A must survive a bulk-delete request scoped to a different organization',
      ).toBe(1);
    } finally {
      if (userToken && orgBId && productBId) {
        await apiRequestWithSelectedOrg(request, 'DELETE', `/api/catalog/products?id=${encodeURIComponent(productBId)}`, {
          token: userToken,
          selectedOrgId: orgBId,
        }).catch(() => undefined);
      }
      if (userToken && productAId) {
        await apiRequest(request, 'DELETE', `/api/catalog/products?id=${encodeURIComponent(productAId)}`, {
          token: userToken,
        }).catch(() => undefined);
      }
      await deleteUserIfExists(request, superadminToken, userId);
      await deleteRoleIfExists(request, superadminToken, roleId);
      await deleteOrganizationIfExists(request, superadminToken, orgBId);
      await deleteOrganizationIfExists(request, superadminToken, orgAId);
    }
  });

  test('bulk-delete deletes parent and child org products when the parent org is selected (#7927)', async ({ request }) => {
    test.slow();
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`;
    const password = 'QaCat7927!Pass1';
    const email = `qa-tc-cat-7927-tree-${stamp}@acme.com`;

    let superadminToken: string | null = null;
    let parentOrgId: string | null = null;
    let childOrgId: string | null = null;
    let outsideOrgId: string | null = null;
    let roleId: string | null = null;
    let userId: string | null = null;
    let userToken: string | null = null;
    let parentProductId: string | null = null;
    let childProductId: string | null = null;
    let outsideProductId: string | null = null;

    try {
      superadminToken = await getAuthToken(request, 'superadmin');
      const scope = getTokenScope(superadminToken);

      parentOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-CAT-7927 Parent ${stamp}`,
        tenantId: scope.tenantId,
      });
      childOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-CAT-7927 Child ${stamp}`,
        tenantId: scope.tenantId,
        parentId: parentOrgId,
      });
      outsideOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-CAT-7927 Outside ${stamp}`,
        tenantId: scope.tenantId,
      });

      roleId = await createRoleFixture(request, superadminToken, {
        name: `qa_tc_cat_7927_tree_${stamp}`,
        tenantId: scope.tenantId,
      });
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: [
          'catalog.products.view',
          'catalog.products.manage',
          'currencies.view',
          'dictionaries.view',
        ],
        organizations: [parentOrgId],
      });

      userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: parentOrgId,
        roles: [roleId],
      });
      userToken = await getAuthToken(request, email, password);

      const createProduct = async (token: string, orgId: string, label: string) => {
        const res = await apiRequestWithSelectedOrg(request, 'POST', '/api/catalog/products', {
          token,
          selectedOrgId: orgId,
          data: { title: `QA TC-CAT-7927 ${label} ${stamp}` },
        });
        expect(res.status(), `creating ${label} product should return 201`).toBe(201);
        const body = await readJsonSafe<CreateResponse>(res);
        return expectId(body?.id, `${label} product id`);
      };

      parentProductId = await createProduct(userToken, parentOrgId, 'Parent');
      childProductId = await createProduct(superadminToken, childOrgId, 'Child');
      outsideProductId = await createProduct(superadminToken, outsideOrgId, 'Outside');

      const bulkRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/catalog/bulk-delete', {
        token: userToken,
        selectedOrgId: parentOrgId,
        data: { confirm: true, ids: [parentProductId, childProductId, outsideProductId], scope: 'selected' },
      });
      expect(bulkRes.status(), 'bulk-delete under parent org should be accepted').toBe(202);
      const bulkBody = await readJsonSafe<BulkDeleteResponse>(bulkRes);
      const jobId = expectId(bulkBody?.progressJobId ?? undefined, 'progressJobId');

      const job = await waitForProgressJob(request, superadminToken, parentOrgId, jobId);
      expect(job).toMatchObject({
        status: 'completed',
        processedCount: 3,
        resultSummary: { affectedCount: 3 },
      });

      const listRemaining = async (orgId: string, productId: string) => {
        const res = await apiRequestWithSelectedOrg(
          request,
          'GET',
          `/api/catalog/products?id=${encodeURIComponent(productId)}`,
          { token: superadminToken!, selectedOrgId: orgId },
        );
        expect(res.status()).toBe(200);
        const body = await readJsonSafe<ProductListResponse>(res);
        return body?.items?.length ?? 0;
      };

      expect(await listRemaining(parentOrgId, parentProductId), 'parent product should be deleted').toBe(0);
      expect(await listRemaining(childOrgId, childProductId), 'child org product should be deleted').toBe(0);
      expect(await listRemaining(outsideOrgId, outsideProductId), 'outside org product must survive').toBe(1);
    } finally {
      for (const [orgId, productId] of [
        [outsideOrgId, outsideProductId],
        [childOrgId, childProductId],
        [parentOrgId, parentProductId],
      ] as const) {
        if (superadminToken && orgId && productId) {
          await apiRequestWithSelectedOrg(request, 'DELETE', `/api/catalog/products?id=${encodeURIComponent(productId)}`, {
            token: superadminToken,
            selectedOrgId: orgId,
          }).catch(() => undefined);
        }
      }
      await deleteUserIfExists(request, superadminToken, userId);
      await deleteRoleIfExists(request, superadminToken, roleId);
      await deleteOrganizationIfExists(request, superadminToken, outsideOrgId);
      await deleteOrganizationIfExists(request, superadminToken, childOrgId);
      await deleteOrganizationIfExists(request, superadminToken, parentOrgId);
    }
  });

  test('bulk-delete in All organizations deletes across tenant orgs for unrestricted admins/superadmins while clamping finite ACLs to home org (#7927)', async ({ request }) => {
    test.slow();
    const ALL_ORGANIZATIONS = '__all__';
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`;
    const password = 'QaCat7927!Pass2';
    const email = `qa-tc-cat-7927-all-${stamp}@acme.com`;
    const tenantAdminEmail = `qa-tc-cat-7927-tadmin-${stamp}@acme.com`;

    let superadminToken: string | null = null;
    let orgAId: string | null = null;
    let orgBId: string | null = null;
    let orgOutsideId: string | null = null;
    let roleId: string | null = null;
    let tenantAdminRoleId: string | null = null;
    let userId: string | null = null;
    let tenantAdminUserId: string | null = null;
    let userToken: string | null = null;
    let tenantAdminToken: string | null = null;
    const created: Array<{ orgId: string; id: string }> = [];

    const createProduct = async (token: string, orgId: string, label: string) => {
      const res = await apiRequestWithSelectedOrg(request, 'POST', '/api/catalog/products', {
        token,
        selectedOrgId: orgId,
        data: { title: `QA TC-CAT-7927 AllOrgs ${label} ${stamp}` },
      });
      expect(res.status(), `creating ${label} product should return 201`).toBe(201);
      const body = await readJsonSafe<CreateResponse>(res);
      const id = expectId(body?.id, `${label} product id`);
      created.push({ orgId, id });
      return id;
    };

    try {
      superadminToken = await getAuthToken(request, 'superadmin');
      const scope = getTokenScope(superadminToken);

      orgAId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-CAT-7927 All A ${stamp}`,
        tenantId: scope.tenantId,
      });
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-CAT-7927 All B ${stamp}`,
        tenantId: scope.tenantId,
      });
      orgOutsideId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-CAT-7927 All Outside ${stamp}`,
        tenantId: scope.tenantId,
      });

      const sharedFeatures = [
        'catalog.products.view',
        'catalog.products.manage',
        'currencies.view',
        'dictionaries.view',
        'progress.view',
      ];

      roleId = await createRoleFixture(request, superadminToken, {
        name: `qa_tc_cat_7927_finite_${stamp}`,
        tenantId: scope.tenantId,
      });
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: sharedFeatures,
        organizations: [orgAId, orgBId],
      });

      userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: orgAId,
        roles: [roleId],
      });
      userToken = await getAuthToken(request, email, password);

      const finiteProdA = await createProduct(superadminToken, orgAId, 'FiniteA');
      const finiteProdB = await createProduct(superadminToken, orgBId, 'FiniteB');
      const finiteProdOutside = await createProduct(superadminToken, orgOutsideId, 'FiniteOutside');

      // Finite-ACL users stay clamped to their home org on __all__ (see #5580 / #9106)
      const finiteBulkRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/catalog/bulk-delete', {
        token: userToken,
        selectedOrgId: ALL_ORGANIZATIONS,
        data: { confirm: true, ids: [finiteProdA, finiteProdB, finiteProdOutside], scope: 'selected' },
      });
      expect(finiteBulkRes.status(), 'finite-ACL All organizations bulk-delete should return 202').toBe(202);
      const finiteBulkBody = await readJsonSafe<BulkDeleteResponse>(finiteBulkRes);
      const finiteJobId = expectId(finiteBulkBody?.progressJobId ?? undefined, 'finite progressJobId');

      const finiteJob = await waitForProgressJob(request, userToken, ALL_ORGANIZATIONS, finiteJobId);
      expect(finiteJob).toMatchObject({
        status: 'completed',
        processedCount: 3,
        resultSummary: { affectedCount: 3 },
      });

      const countProduct = async (orgId: string, productId: string) => {
        const res = await apiRequestWithSelectedOrg(
          request,
          'GET',
          `/api/catalog/products?id=${encodeURIComponent(productId)}`,
          { token: superadminToken!, selectedOrgId: orgId },
        );
        expect(res.status()).toBe(200);
        const body = await readJsonSafe<ProductListResponse>(res);
        return body?.items?.length ?? 0;
      };

      expect(await countProduct(orgAId, finiteProdA), 'finite-ACL home org product should be deleted').toBe(0);
      expect(await countProduct(orgBId, finiteProdB), 'finite-ACL non-home org product must survive on __all__').toBe(1);
      expect(await countProduct(orgOutsideId, finiteProdOutside), 'unauthorized org product must survive').toBe(1);

      // Unrestricted tenant admin (organizations: null) in All organizations deletes across tenant orgs (#7927)
      tenantAdminRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa_tc_cat_7927_all_${stamp}`,
        tenantId: scope.tenantId,
      });
      await setRoleAclFeatures(request, superadminToken, {
        roleId: tenantAdminRoleId,
        features: sharedFeatures,
        organizations: null,
      });

      tenantAdminUserId = await createUserFixture(request, superadminToken, {
        email: tenantAdminEmail,
        password,
        organizationId: orgAId,
        roles: [tenantAdminRoleId],
      });
      tenantAdminToken = await getAuthToken(request, tenantAdminEmail, password);

      const adminProdA = await createProduct(superadminToken, orgAId, 'AdminA');
      const adminProdB = await createProduct(superadminToken, orgBId, 'AdminB');

      const adminBulkRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/catalog/bulk-delete', {
        token: tenantAdminToken,
        selectedOrgId: ALL_ORGANIZATIONS,
        data: { confirm: true, ids: [adminProdA, adminProdB], scope: 'selected' },
      });
      expect(adminBulkRes.status(), 'tenant admin All organizations bulk-delete should return 202').toBe(202);
      const adminBulkBody = await readJsonSafe<BulkDeleteResponse>(adminBulkRes);
      const adminJobId = expectId(adminBulkBody?.progressJobId ?? undefined, 'admin progressJobId');

      const adminJob = await waitForProgressJob(request, tenantAdminToken, ALL_ORGANIZATIONS, adminJobId);
      expect(adminJob).toMatchObject({
        status: 'completed',
        processedCount: 2,
        resultSummary: { affectedCount: 2 },
        organizationId: null,
      });

      expect(await countProduct(orgAId, adminProdA), 'tenant admin org A product should be deleted').toBe(0);
      expect(await countProduct(orgBId, adminProdB), 'tenant admin org B product should be deleted').toBe(0);

      const superProdA = await createProduct(superadminToken, orgAId, 'SuperA');
      const superProdB = await createProduct(superadminToken, orgBId, 'SuperB');

      const superBulkRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/catalog/bulk-delete', {
        token: superadminToken,
        selectedOrgId: ALL_ORGANIZATIONS,
        data: { confirm: true, ids: [superProdA, superProdB], scope: 'selected' },
      });
      expect(superBulkRes.status(), 'superadmin All organizations bulk-delete should return 202').toBe(202);
      const superBulkBody = await readJsonSafe<BulkDeleteResponse>(superBulkRes);
      const superJobId = expectId(superBulkBody?.progressJobId ?? undefined, 'superadmin progressJobId');

      const superJob = await waitForProgressJob(request, superadminToken, ALL_ORGANIZATIONS, superJobId);
      expect(superJob).toMatchObject({
        status: 'completed',
        processedCount: 2,
        resultSummary: { affectedCount: 2 },
        organizationId: null,
      });

      expect(await countProduct(orgAId, superProdA), 'superadmin org A product should be deleted').toBe(0);
      expect(await countProduct(orgBId, superProdB), 'superadmin org B product should be deleted').toBe(0);
    } finally {
      for (const item of created.reverse()) {
        if (superadminToken) {
          await apiRequestWithSelectedOrg(request, 'DELETE', `/api/catalog/products?id=${encodeURIComponent(item.id)}`, {
            token: superadminToken,
            selectedOrgId: item.orgId,
          }).catch(() => undefined);
        }
      }
      await deleteUserIfExists(request, superadminToken, tenantAdminUserId);
      await deleteUserIfExists(request, superadminToken, userId);
      await deleteRoleIfExists(request, superadminToken, tenantAdminRoleId);
      await deleteRoleIfExists(request, superadminToken, roleId);
      await deleteOrganizationIfExists(request, superadminToken, orgOutsideId);
      await deleteOrganizationIfExists(request, superadminToken, orgBId);
      await deleteOrganizationIfExists(request, superadminToken, orgAId);
    }
  });
});

async function waitForProgressJob(
  request: import('@playwright/test').APIRequestContext,
  superadminToken: string,
  selectedOrgId: string,
  jobId: string,
): Promise<ProgressJobResponse> {
  await drainIntegrationQueue(BULK_DELETE_QUEUE);
  const deadline = Date.now() + PROGRESS_POLL_TIMEOUT_MS;
  let last: ProgressJobResponse | null = null;
  while (Date.now() < deadline) {
    const response = await apiRequestWithSelectedOrg(request, 'GET', `/api/progress/jobs/${jobId}`, {
      token: superadminToken,
      selectedOrgId,
    });
    if (response.ok()) {
      const body = await readJsonSafe<ProgressJobResponse>(response);
      if (body) {
        last = body;
        if (body.status === 'completed' || body.status === 'failed' || body.status === 'cancelled') {
          return body;
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, PROGRESS_POLL_INTERVAL_MS));
  }
  throw new Error(`Progress job ${jobId} did not finish within ${PROGRESS_POLL_TIMEOUT_MS}ms (last: ${JSON.stringify(last)})`);
}
