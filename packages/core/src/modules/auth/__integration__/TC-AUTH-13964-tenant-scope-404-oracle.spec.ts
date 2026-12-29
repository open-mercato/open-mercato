import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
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
import {
  createProductFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures';
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  createSalesOrderFixture,
  deleteSalesEntityIfExists,
} from '@open-mercato/core/helpers/integration/salesFixtures';

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'sales', 'catalog', 'wms'],
};

const TENANT_B_FEATURES = [
  'sales.orders.view',
  'sales.orders.manage',
  'catalog.products.view',
  'catalog.products.manage',
  'wms.view',
  'wms.manage_warehouses',
  'auth.acl.manage',
  'auth.users.edit',
  'directory.organizations.view',
];

/**
 * TC-AUTH-13964: Cross-tenant write routes and PUT /api/auth/users/acl return 404
 * with identical error envelopes for foreign-tenant and unknown UUIDs (issue #13964).
 */
test.describe('TC-AUTH-13964: no cross-tenant UUID existence oracle on write routes (#13964)', () => {
  test('returns identical 404 status and body for foreign-tenant and unknown UUIDs across orders, warehouses, user ACL, and catalog products while preserving same-tenant writes', async ({
    request,
  }) => {
    const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`;
    const password = `Scope13964!${stamp}`;
    const superadminToken = await getAuthToken(request, 'superadmin');
    const adminToken = await getAuthToken(request, 'admin');
    const { tenantId: tenantAId, organizationId: orgAId } = getTokenContext(adminToken);

    let orderAId: string | null = null;
    let warehouseAId: string | null = null;
    let productAId: string | null = null;
    let userAId: string | null = null;

    let tenantBId: string | null = null;
    let orgBId: string | null = null;
    let roleBId: string | null = null;
    let userBAdminId: string | null = null;
    let userBTargetId: string | null = null;
    let orderBId: string | null = null;
    let warehouseBId: string | null = null;
    let userBToken: string | null = null;

    try {
      // 1. Seed Tenant A records
      orderAId = await createSalesOrderFixture(request, adminToken);
      const warehouseARes = await apiRequest(request, 'POST', '/api/wms/warehouses', {
        token: adminToken,
        data: {
          name: `QA 13964 Warehouse A ${stamp}`,
          code: `QA13964A-${randomUUID().slice(0, 8).toUpperCase()}`,
          city: 'Wroclaw',
          country: 'PL',
          timezone: 'Europe/Warsaw',
          isActive: true,
        },
      });
      expect(warehouseARes.status(), 'POST /api/wms/warehouses (Tenant A) should return 201').toBe(201);
      warehouseAId = expectId((await readJsonSafe<{ id?: string }>(warehouseARes))?.id, 'Warehouse A id');
      productAId = await createProductFixture(request, adminToken, {
        title: `QA 13964 Product A ${stamp}`,
        sku: `QA-13964-A-${stamp}`,
      });
      userAId = await createUserFixture(request, superadminToken, {
        email: `qa-13964-a-${stamp}@example.test`,
        password,
        organizationId: orgAId,
        roles: [],
        name: 'QA 13964 Tenant A User',
      });

      // 2. Provision Tenant B + Org B + Tenant B admin & target user + Tenant B order & warehouse
      const tenantBRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `QA 13964 Tenant B ${stamp}` },
      });
      expect(tenantBRes.status(), 'POST /api/directory/tenants should return 201').toBe(201);
      tenantBId = expectId((await readJsonSafe<{ id?: string }>(tenantBRes))?.id, 'Tenant B id');
      expect(tenantBId).not.toBe(tenantAId);

      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA 13964 Org B ${stamp}`,
        tenantId: tenantBId,
      });
      roleBId = await createRoleFixture(request, superadminToken, {
        name: `qa-13964-tenant-b-${stamp}`,
        tenantId: tenantBId,
      });
      await setRoleAclFeatures(request, superadminToken, {
        roleId: roleBId,
        features: TENANT_B_FEATURES,
        organizations: [orgBId],
      });

      const userBAdminEmail = `qa-13964-b-admin-${stamp}@example.test`;
      userBAdminId = await createUserFixture(request, superadminToken, {
        email: userBAdminEmail,
        password,
        organizationId: orgBId,
        roles: [roleBId],
        name: 'QA 13964 Tenant B Admin',
      });
      userBTargetId = await createUserFixture(request, superadminToken, {
        email: `qa-13964-b-target-${stamp}@example.test`,
        password,
        organizationId: orgBId,
        roles: [],
        name: 'QA 13964 Tenant B Target',
      });
      userBToken = await getAuthToken(request, userBAdminEmail, password);
      orderBId = await createSalesOrderFixture(request, userBToken);
      const warehouseBRes = await apiRequest(request, 'POST', '/api/wms/warehouses', {
        token: userBToken,
        data: {
          name: `QA 13964 Warehouse B ${stamp}`,
          code: `QA13964B-${randomUUID().slice(0, 8).toUpperCase()}`,
          city: 'Gdansk',
          country: 'PL',
          timezone: 'Europe/Warsaw',
          isActive: true,
        },
      });
      expect(warehouseBRes.status(), 'POST /api/wms/warehouses (Tenant B) should return 201').toBe(201);
      warehouseBId = expectId((await readJsonSafe<{ id?: string }>(warehouseBRes))?.id, 'Warehouse B id');

      // 3. Pair 1: DELETE /api/sales/orders (ensureTenantScope -> identical 404 envelope)
      const unknownOrderId = randomUUID();
      const deleteForeignOrder = await apiRequest(
        request,
        'DELETE',
        `/api/sales/orders?id=${encodeURIComponent(orderAId)}`,
        { token: userBToken },
      );
      const deleteUnknownOrder = await apiRequest(
        request,
        'DELETE',
        `/api/sales/orders?id=${encodeURIComponent(unknownOrderId)}`,
        { token: userBToken },
      );
      expect(deleteForeignOrder.status(), 'DELETE foreign-tenant order must return 404').toBe(404);
      expect(deleteUnknownOrder.status(), 'DELETE unknown order must return 404').toBe(404);
      const foreignOrderBody = await readJsonSafe<Record<string, unknown>>(deleteForeignOrder);
      const unknownOrderBody = await readJsonSafe<Record<string, unknown>>(deleteUnknownOrder);
      expect(foreignOrderBody, 'DELETE foreign-tenant and unknown order must return identical error envelopes').toEqual(
        unknownOrderBody,
      );

      // Non-English (Polish) parity check: both missing and foreign-tenant responses stay identical and localized
      const deleteForeignOrderPl = await apiRequest(
        request,
        'DELETE',
        `/api/sales/orders?id=${encodeURIComponent(orderAId)}`,
        { token: userBToken, headers: { Cookie: 'locale=pl' } },
      );
      const deleteUnknownOrderPl = await apiRequest(
        request,
        'DELETE',
        `/api/sales/orders?id=${encodeURIComponent(unknownOrderId)}`,
        { token: userBToken, headers: { Cookie: 'locale=pl' } },
      );
      expect(deleteForeignOrderPl.status(), 'DELETE foreign-tenant order (pl) must return 404').toBe(404);
      expect(deleteUnknownOrderPl.status(), 'DELETE unknown order (pl) must return 404').toBe(404);
      const foreignOrderPlBody = await readJsonSafe<Record<string, unknown>>(deleteForeignOrderPl);
      const unknownOrderPlBody = await readJsonSafe<Record<string, unknown>>(deleteUnknownOrderPl);
      expect(
        foreignOrderPlBody,
        'DELETE foreign-tenant and unknown order (pl) must return identical localized error envelopes',
      ).toEqual(unknownOrderPlBody);
      expect(foreignOrderPlBody?.error).not.toBe(foreignOrderBody?.error);
      expect(String(foreignOrderPlBody?.error ?? '')).not.toContain('sales.errors.');

      // Tenant A's order must remain untouched
      const verifyOrderA = await apiRequest(
        request,
        'GET',
        `/api/sales/orders?id=${encodeURIComponent(orderAId)}`,
        { token: adminToken },
      );
      expect(verifyOrderA.status(), 'Tenant A order must still be readable by Tenant A').toBe(200);
      const verifyOrderABody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(verifyOrderA);
      expect((verifyOrderABody?.items ?? []).some((item) => item.id === orderAId)).toBe(true);

      // Same-tenant valid delete control
      const deleteOwnOrder = await apiRequest(
        request,
        'DELETE',
        `/api/sales/orders?id=${encodeURIComponent(orderBId)}`,
        { token: userBToken },
      );
      expect(deleteOwnOrder.status(), 'DELETE own-tenant order must succeed (200)').toBe(200);
      orderBId = null;

      // 4. Pair 2: DELETE /api/wms/warehouses (ensureTenantScope -> identical 404 envelope)
      const unknownWarehouseId = randomUUID();
      const deleteForeignWarehouse = await apiRequest(
        request,
        'DELETE',
        `/api/wms/warehouses?id=${encodeURIComponent(warehouseAId)}`,
        { token: userBToken },
      );
      const deleteUnknownWarehouse = await apiRequest(
        request,
        'DELETE',
        `/api/wms/warehouses?id=${encodeURIComponent(unknownWarehouseId)}`,
        { token: userBToken },
      );
      expect(deleteForeignWarehouse.status(), 'DELETE foreign-tenant warehouse must return 404').toBe(404);
      expect(deleteUnknownWarehouse.status(), 'DELETE unknown warehouse must return 404').toBe(404);
      const foreignWarehouseBody = await readJsonSafe<Record<string, unknown>>(deleteForeignWarehouse);
      const unknownWarehouseBody = await readJsonSafe<Record<string, unknown>>(deleteUnknownWarehouse);
      expect(
        foreignWarehouseBody,
        'DELETE foreign-tenant and unknown warehouse must return identical error envelopes',
      ).toEqual(unknownWarehouseBody);

      const deleteForeignWarehousePl = await apiRequest(
        request,
        'DELETE',
        `/api/wms/warehouses?id=${encodeURIComponent(warehouseAId)}`,
        { token: userBToken, headers: { Cookie: 'locale=pl' } },
      );
      const deleteUnknownWarehousePl = await apiRequest(
        request,
        'DELETE',
        `/api/wms/warehouses?id=${encodeURIComponent(unknownWarehouseId)}`,
        { token: userBToken, headers: { Cookie: 'locale=pl' } },
      );
      expect(deleteForeignWarehousePl.status(), 'DELETE foreign-tenant warehouse (pl) must return 404').toBe(404);
      expect(deleteUnknownWarehousePl.status(), 'DELETE unknown warehouse (pl) must return 404').toBe(404);
      const foreignWarehousePlBody = await readJsonSafe<Record<string, unknown>>(deleteForeignWarehousePl);
      const unknownWarehousePlBody = await readJsonSafe<Record<string, unknown>>(deleteUnknownWarehousePl);
      expect(
        foreignWarehousePlBody,
        'DELETE foreign-tenant and unknown warehouse (pl) must return identical localized error envelopes',
      ).toEqual(unknownWarehousePlBody);
      expect(foreignWarehousePlBody?.error).not.toBe(foreignWarehouseBody?.error);
      expect(String(foreignWarehousePlBody?.error ?? '')).not.toContain('wms.errors.');

      // Tenant A's warehouse must remain untouched
      const verifyWarehouseA = await apiRequest(
        request,
        'GET',
        `/api/wms/warehouses?ids=${encodeURIComponent(warehouseAId)}`,
        { token: adminToken },
      );
      expect(verifyWarehouseA.status(), 'Tenant A warehouse must still be readable by Tenant A').toBe(200);
      const verifyWarehouseABody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(verifyWarehouseA);
      expect((verifyWarehouseABody?.items ?? []).some((item) => item.id === warehouseAId)).toBe(true);

      // Same-tenant valid warehouse delete control
      const deleteOwnWarehouse = await apiRequest(
        request,
        'DELETE',
        `/api/wms/warehouses?id=${encodeURIComponent(warehouseBId)}`,
        { token: userBToken },
      );
      expect(deleteOwnWarehouse.status(), 'DELETE own-tenant warehouse must succeed (200)').toBe(200);
      warehouseBId = null;

      // 5. Pair 3: PUT /api/auth/users/acl (foreign-tenant vs unknown -> identical 404 envelope)
      const unknownUserId = randomUUID();
      const putForeignUserAcl = await apiRequest(request, 'PUT', '/api/auth/users/acl', {
        token: userBToken,
        data: { userId: userAId, features: [] },
      });
      const putUnknownUserAclClear = await apiRequest(request, 'PUT', '/api/auth/users/acl', {
        token: userBToken,
        data: { userId: unknownUserId, features: [] },
      });
      const putUnknownUserAclGrant = await apiRequest(request, 'PUT', '/api/auth/users/acl', {
        token: userBToken,
        data: { userId: unknownUserId, features: ['sales.orders.view'] },
      });
      const putUnknownUserAclSuperadmin = await apiRequest(request, 'PUT', '/api/auth/users/acl', {
        token: superadminToken,
        data: { userId: unknownUserId, features: [] },
      });
      expect(putForeignUserAcl.status(), 'PUT foreign-tenant user ACL must return 404').toBe(404);
      expect(putUnknownUserAclClear.status(), 'PUT unknown user ACL (clear) must return 404').toBe(404);
      expect(putUnknownUserAclGrant.status(), 'PUT unknown user ACL (grant) must return 404').toBe(404);
      expect(putUnknownUserAclSuperadmin.status(), 'PUT unknown user ACL as superadmin must return 404').toBe(404);

      const foreignAclBody = await readJsonSafe<Record<string, unknown>>(putForeignUserAcl);
      const unknownAclBody = await readJsonSafe<Record<string, unknown>>(putUnknownUserAclClear);
      expect(foreignAclBody, 'PUT foreign-tenant and unknown user ACL must return identical error envelopes').toEqual(
        unknownAclBody,
      );

      // Same-tenant valid PUT /api/auth/users/acl control
      const putOwnUserAclGrant = await apiRequest(request, 'PUT', '/api/auth/users/acl', {
        token: userBToken,
        data: { userId: userBTargetId, features: ['sales.orders.view'], organizations: [orgBId] },
      });
      expect(putOwnUserAclGrant.status(), 'PUT own-tenant user ACL grant must return 200').toBe(200);

      const putOwnUserAclClear = await apiRequest(request, 'PUT', '/api/auth/users/acl', {
        token: userBToken,
        data: { userId: userBTargetId, features: [], organizations: [] },
      });
      expect(putOwnUserAclClear.status(), 'PUT own-tenant user ACL clear must return 200').toBe(200);

      // 6. Control Pair 4: DELETE /api/catalog/products (identical 404 envelope)
      const unknownProductId = randomUUID();
      const deleteForeignProduct = await apiRequest(
        request,
        'DELETE',
        `/api/catalog/products?id=${encodeURIComponent(productAId)}`,
        { token: userBToken },
      );
      const deleteUnknownProduct = await apiRequest(
        request,
        'DELETE',
        `/api/catalog/products?id=${encodeURIComponent(unknownProductId)}`,
        { token: userBToken },
      );
      expect(deleteForeignProduct.status(), 'DELETE foreign-tenant product must return 404').toBe(404);
      expect(deleteUnknownProduct.status(), 'DELETE unknown product must return 404').toBe(404);
      const foreignProductBody = await readJsonSafe<Record<string, unknown>>(deleteForeignProduct);
      const unknownProductBody = await readJsonSafe<Record<string, unknown>>(deleteUnknownProduct);
      expect(
        foreignProductBody,
        'DELETE foreign-tenant and unknown catalog product must return identical error envelopes',
      ).toEqual(unknownProductBody);

      const verifyProductA = await apiRequest(
        request,
        'GET',
        `/api/catalog/products?id=${encodeURIComponent(productAId)}`,
        { token: adminToken },
      );
      expect(verifyProductA.status(), 'Tenant A product must still be readable by Tenant A').toBe(200);
      const verifyProductABody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(verifyProductA);
      expect((verifyProductABody?.items ?? []).some((item) => item.id === productAId)).toBe(true);
    } finally {
      await deleteGeneralEntityIfExists(request, userBToken, '/api/wms/warehouses', warehouseBId);
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseAId);
      await deleteSalesEntityIfExists(request, userBToken, '/api/sales/orders', orderBId);
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/orders', orderAId);
      await deleteCatalogProductIfExists(request, adminToken, productAId);
      await deleteUserIfExists(request, superadminToken, userBTargetId);
      await deleteUserIfExists(request, superadminToken, userBAdminId);
      await deleteUserIfExists(request, superadminToken, userAId);
      await deleteRoleIfExists(request, superadminToken, roleBId);
      await deleteOrganizationIfExists(request, superadminToken, orgBId);
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', tenantBId);
    }
  });
});
