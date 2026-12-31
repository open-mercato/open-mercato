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
  'sales.settings.manage',
  'catalog.products.view',
  'catalog.products.manage',
  'wms.view',
  'wms.manage_warehouses',
  'auth.acl.manage',
  'auth.users.edit',
  'auth.users.delete',
  'directory.organizations.view',
];

/**
 * TC-AUTH-13964: Cross-tenant write routes, PUT /api/sales/tax-rates, PUT /api/auth/users/acl,
 * and PUT/DELETE /api/auth/users (including superadmin targets) return 404 with identical
 * error envelopes for foreign-tenant and unknown UUIDs (issues #13964, #14964).
 */
test.describe('TC-AUTH-13964: no cross-tenant UUID existence oracle on write routes (#13964, #14964)', () => {
  test('returns identical 404 status and body for foreign-tenant and unknown UUIDs across orders, tax rates, warehouses, user ACL, users (including superadmin targets), and catalog products while preserving same-tenant writes', async ({
    request,
  }) => {
    const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`;
    const password = `Scope13964!${stamp}`;
    const superadminToken = await getAuthToken(request, 'superadmin');
    const adminToken = await getAuthToken(request, 'admin');
    const { tenantId: tenantAId, organizationId: orgAId } = getTokenContext(adminToken);

    let orderAId: string | null = null;
    let taxRateAId: string | null = null;
    let warehouseAId: string | null = null;
    let productAId: string | null = null;
    let userAId: string | null = null;
    let superadminUserAId: string | null = null;

    let tenantBId: string | null = null;
    let orgBId: string | null = null;
    let roleBId: string | null = null;
    let userBAdminId: string | null = null;
    let userBTargetId: string | null = null;
    let orderBId: string | null = null;
    let taxRateBId: string | null = null;
    let warehouseBId: string | null = null;
    let userBToken: string | null = null;

    try {
      // 1. Seed Tenant A records
      orderAId = await createSalesOrderFixture(request, adminToken);
      const taxRateAName = `QA 14964 Tax Rate A ${stamp}`;
      const taxRateARes = await apiRequest(request, 'POST', '/api/sales/tax-rates', {
        token: adminToken,
        data: {
          name: taxRateAName,
          code: `qa-14964-a-${randomUUID().slice(0, 8)}`,
          rate: 23,
        },
      });
      expect(taxRateARes.status(), 'POST /api/sales/tax-rates (Tenant A) should return 201').toBe(201);
      taxRateAId = expectId((await readJsonSafe<{ id?: string }>(taxRateARes))?.id, 'Tax Rate A id');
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
      superadminUserAId = await createUserFixture(request, superadminToken, {
        email: `qa-14964-a-superadmin-${stamp}@example.test`,
        password,
        organizationId: orgAId,
        roles: [],
        name: 'QA 14964 Tenant A Superadmin',
      });
      const grantSuperadminARes = await apiRequest(request, 'PUT', '/api/auth/users/acl', {
        token: superadminToken,
        data: {
          userId: superadminUserAId,
          tenantId: tenantAId,
          isSuperAdmin: true,
          features: [],
        },
      });
      expect(grantSuperadminARes.status(), 'PUT /api/auth/users/acl granting superadmin to Tenant A fixture should return 200').toBe(200);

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
      const taxRateBRes = await apiRequest(request, 'POST', '/api/sales/tax-rates', {
        token: userBToken,
        data: {
          name: `QA 14964 Tax Rate B ${stamp}`,
          code: `qa-14964-b-${randomUUID().slice(0, 8)}`,
          rate: 8,
        },
      });
      expect(taxRateBRes.status(), 'POST /api/sales/tax-rates (Tenant B) should return 201').toBe(201);
      taxRateBId = expectId((await readJsonSafe<{ id?: string }>(taxRateBRes))?.id, 'Tax Rate B id');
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

      // 7. Pair 5 (#14964): PUT /api/sales/tax-rates (foreign-tenant vs unknown -> identical 404 envelope)
      const unknownTaxRateId = randomUUID();
      const putForeignTaxRate = await apiRequest(request, 'PUT', '/api/sales/tax-rates', {
        token: userBToken,
        data: { id: taxRateAId, name: 'Cross-Tenant Tamper' },
      });
      const putUnknownTaxRate = await apiRequest(request, 'PUT', '/api/sales/tax-rates', {
        token: userBToken,
        data: { id: unknownTaxRateId, name: 'Cross-Tenant Tamper' },
      });
      expect(putForeignTaxRate.status(), 'PUT foreign-tenant tax rate must return 404').toBe(404);
      expect(putUnknownTaxRate.status(), 'PUT unknown tax rate must return 404').toBe(404);
      const foreignTaxRateBody = await readJsonSafe<Record<string, unknown>>(putForeignTaxRate);
      const unknownTaxRateBody = await readJsonSafe<Record<string, unknown>>(putUnknownTaxRate);
      expect(
        foreignTaxRateBody,
        'PUT foreign-tenant and unknown tax rate must return identical error envelopes',
      ).toEqual(unknownTaxRateBody);

      // Non-English (Polish) parity check for PUT /api/sales/tax-rates
      const putForeignTaxRatePl = await apiRequest(request, 'PUT', '/api/sales/tax-rates', {
        token: userBToken,
        headers: { Cookie: 'locale=pl' },
        data: { id: taxRateAId, name: 'Cross-Tenant Tamper' },
      });
      const putUnknownTaxRatePl = await apiRequest(request, 'PUT', '/api/sales/tax-rates', {
        token: userBToken,
        headers: { Cookie: 'locale=pl' },
        data: { id: unknownTaxRateId, name: 'Cross-Tenant Tamper' },
      });
      expect(putForeignTaxRatePl.status(), 'PUT foreign-tenant tax rate (pl) must return 404').toBe(404);
      expect(putUnknownTaxRatePl.status(), 'PUT unknown tax rate (pl) must return 404').toBe(404);
      const foreignTaxRatePlBody = await readJsonSafe<Record<string, unknown>>(putForeignTaxRatePl);
      const unknownTaxRatePlBody = await readJsonSafe<Record<string, unknown>>(putUnknownTaxRatePl);
      expect(
        foreignTaxRatePlBody,
        'PUT foreign-tenant and unknown tax rate (pl) must return identical localized error envelopes',
      ).toEqual(unknownTaxRatePlBody);
      expect(foreignTaxRatePlBody?.error).not.toBe(foreignTaxRateBody?.error);
      expect(String(foreignTaxRatePlBody?.error ?? '')).not.toContain('sales.errors.');

      // Control: DELETE /api/sales/tax-rates returns identical 404 for foreign-tenant and unknown UUID
      const deleteForeignTaxRate = await apiRequest(
        request,
        'DELETE',
        `/api/sales/tax-rates?id=${encodeURIComponent(taxRateAId)}`,
        { token: userBToken },
      );
      const deleteUnknownTaxRate = await apiRequest(
        request,
        'DELETE',
        `/api/sales/tax-rates?id=${encodeURIComponent(unknownTaxRateId)}`,
        { token: userBToken },
      );
      expect(deleteForeignTaxRate.status(), 'DELETE foreign-tenant tax rate must return 404').toBe(404);
      expect(deleteUnknownTaxRate.status(), 'DELETE unknown tax rate must return 404').toBe(404);
      expect(await readJsonSafe<Record<string, unknown>>(deleteForeignTaxRate)).toEqual(
        await readJsonSafe<Record<string, unknown>>(deleteUnknownTaxRate),
      );

      // Tenant A's tax rate must remain untouched
      const verifyTaxRateA = await apiRequest(
        request,
        'GET',
        `/api/sales/tax-rates?id=${encodeURIComponent(taxRateAId)}`,
        { token: adminToken },
      );
      expect(verifyTaxRateA.status(), 'Tenant A tax rate must still be readable by Tenant A').toBe(200);
      const verifyTaxRateABody = await readJsonSafe<{ items?: Array<{ id?: string; name?: string }> }>(verifyTaxRateA);
      expect(verifyTaxRateABody?.items?.find((item) => item.id === taxRateAId)?.name).toBe(taxRateAName);

      // Control: own-tenant PUT /api/sales/tax-rates succeeds (200)
      const putOwnTaxRate = await apiRequest(request, 'PUT', '/api/sales/tax-rates', {
        token: userBToken,
        data: { id: taxRateBId, name: `QA 14964 Tax Rate B Updated ${stamp}` },
      });
      expect(putOwnTaxRate.status(), 'PUT own-tenant tax rate must succeed (200)').toBe(200);

      // 8. Pair 6 (#14964): PUT /api/auth/users targeting a foreign-tenant superadmin vs unknown ID
      const putForeignSuperadmin = await apiRequest(request, 'PUT', '/api/auth/users', {
        token: userBToken,
        data: { id: superadminUserAId, name: 'Cross-Tenant Tamper' },
      });
      const putForeignOrdinaryUser = await apiRequest(request, 'PUT', '/api/auth/users', {
        token: userBToken,
        data: { id: userAId, name: 'Cross-Tenant Tamper' },
      });
      const putUnknownUser = await apiRequest(request, 'PUT', '/api/auth/users', {
        token: userBToken,
        data: { id: unknownUserId, name: 'Cross-Tenant Tamper' },
      });
      expect(putForeignSuperadmin.status(), 'PUT foreign-tenant superadmin must return 404').toBe(404);
      expect(putForeignOrdinaryUser.status(), 'PUT foreign-tenant ordinary user must return 404').toBe(404);
      expect(putUnknownUser.status(), 'PUT unknown user must return 404').toBe(404);
      const foreignSuperadminPutBody = await readJsonSafe<Record<string, unknown>>(putForeignSuperadmin);
      const foreignOrdinaryPutBody = await readJsonSafe<Record<string, unknown>>(putForeignOrdinaryUser);
      const unknownUserPutBody = await readJsonSafe<Record<string, unknown>>(putUnknownUser);
      expect(
        foreignSuperadminPutBody,
        'PUT foreign-tenant superadmin and unknown user must return identical error envelopes',
      ).toEqual(unknownUserPutBody);
      expect(
        foreignOrdinaryPutBody,
        'PUT foreign-tenant ordinary user and unknown user must return identical error envelopes',
      ).toEqual(unknownUserPutBody);

      // Non-English (Polish) parity check for PUT /api/auth/users
      const putForeignSuperadminPl = await apiRequest(request, 'PUT', '/api/auth/users', {
        token: userBToken,
        headers: { Cookie: 'locale=pl' },
        data: { id: superadminUserAId, name: 'Cross-Tenant Tamper' },
      });
      const putUnknownUserPl = await apiRequest(request, 'PUT', '/api/auth/users', {
        token: userBToken,
        headers: { Cookie: 'locale=pl' },
        data: { id: unknownUserId, name: 'Cross-Tenant Tamper' },
      });
      expect(putForeignSuperadminPl.status(), 'PUT foreign-tenant superadmin (pl) must return 404').toBe(404);
      expect(putUnknownUserPl.status(), 'PUT unknown user (pl) must return 404').toBe(404);
      const foreignSuperadminPutPlBody = await readJsonSafe<Record<string, unknown>>(putForeignSuperadminPl);
      const unknownUserPutPlBody = await readJsonSafe<Record<string, unknown>>(putUnknownUserPl);
      expect(
        foreignSuperadminPutPlBody,
        'PUT foreign-tenant superadmin and unknown user (pl) must return identical localized error envelopes',
      ).toEqual(unknownUserPutPlBody);
      expect(foreignSuperadminPutPlBody?.error).not.toBe(foreignSuperadminPutBody?.error);
      expect(String(foreignSuperadminPutPlBody?.error ?? '')).not.toContain('auth.users.errors.');

      // Probe parity with roles & invalid email payloads on PUT /api/auth/users (no oracle via mapInput ordering)
      const putForeignWithRoles = await apiRequest(request, 'PUT', '/api/auth/users', {
        token: userBToken,
        data: { id: superadminUserAId, roles: ['__nonexistent_role_14964__'] },
      });
      const putUnknownWithRoles = await apiRequest(request, 'PUT', '/api/auth/users', {
        token: userBToken,
        data: { id: unknownUserId, roles: ['__nonexistent_role_14964__'] },
      });
      expect(putForeignWithRoles.status(), 'PUT foreign-tenant user with roles must return 404').toBe(404);
      expect(putUnknownWithRoles.status(), 'PUT unknown user with roles must return 404').toBe(404);
      expect(await readJsonSafe<Record<string, unknown>>(putForeignWithRoles)).toEqual(
        await readJsonSafe<Record<string, unknown>>(putUnknownWithRoles),
      );

      const putForeignBadEmail = await apiRequest(request, 'PUT', '/api/auth/users', {
        token: userBToken,
        data: { id: superadminUserAId, email: 'not-an-email' },
      });
      const putUnknownBadEmail = await apiRequest(request, 'PUT', '/api/auth/users', {
        token: userBToken,
        data: { id: unknownUserId, email: 'not-an-email' },
      });
      expect(putForeignBadEmail.status(), 'PUT foreign-tenant user with invalid email must return 400').toBe(400);
      expect(putUnknownBadEmail.status(), 'PUT unknown user with invalid email must return 400').toBe(400);

      // Control: same-tenant non-superadmin (Tenant A admin) still receives 403 on superadmin target
      const putSameTenantSuperadmin = await apiRequest(request, 'PUT', '/api/auth/users', {
        token: adminToken,
        data: { id: superadminUserAId, name: 'Same-Tenant Non-Superadmin Attempt' },
      });
      expect(
        putSameTenantSuperadmin.status(),
        'PUT same-tenant superadmin by Tenant A admin must still return 403 (proves superadmin target protection is active)',
      ).toBe(403);

      // Control: own-tenant PUT /api/auth/users succeeds (200)
      const putOwnUser = await apiRequest(request, 'PUT', '/api/auth/users', {
        token: userBToken,
        data: { id: userBTargetId, name: `QA 14964 Tenant B Target Updated ${stamp}` },
      });
      expect(putOwnUser.status(), 'PUT own-tenant user must succeed (200)').toBe(200);

      // 9. Pair 7 (#14964): DELETE /api/auth/users targeting a foreign-tenant superadmin vs unknown ID
      const deleteForeignSuperadmin = await apiRequest(
        request,
        'DELETE',
        `/api/auth/users?id=${encodeURIComponent(superadminUserAId)}`,
        { token: userBToken },
      );
      const deleteForeignOrdinaryUser = await apiRequest(
        request,
        'DELETE',
        `/api/auth/users?id=${encodeURIComponent(userAId)}`,
        { token: userBToken },
      );
      const deleteUnknownUser = await apiRequest(
        request,
        'DELETE',
        `/api/auth/users?id=${encodeURIComponent(unknownUserId)}`,
        { token: userBToken },
      );
      expect(deleteForeignSuperadmin.status(), 'DELETE foreign-tenant superadmin must return 404').toBe(404);
      expect(deleteForeignOrdinaryUser.status(), 'DELETE foreign-tenant ordinary user must return 404').toBe(404);
      expect(deleteUnknownUser.status(), 'DELETE unknown user must return 404').toBe(404);
      const foreignSuperadminDeleteBody = await readJsonSafe<Record<string, unknown>>(deleteForeignSuperadmin);
      const foreignOrdinaryDeleteBody = await readJsonSafe<Record<string, unknown>>(deleteForeignOrdinaryUser);
      const unknownUserDeleteBody = await readJsonSafe<Record<string, unknown>>(deleteUnknownUser);
      expect(
        foreignSuperadminDeleteBody,
        'DELETE foreign-tenant superadmin and unknown user must return identical error envelopes',
      ).toEqual(unknownUserDeleteBody);
      expect(
        foreignOrdinaryDeleteBody,
        'DELETE foreign-tenant ordinary user and unknown user must return identical error envelopes',
      ).toEqual(unknownUserDeleteBody);

      // Non-English (Polish) parity check for DELETE /api/auth/users
      const deleteForeignSuperadminPl = await apiRequest(
        request,
        'DELETE',
        `/api/auth/users?id=${encodeURIComponent(superadminUserAId)}`,
        { token: userBToken, headers: { Cookie: 'locale=pl' } },
      );
      const deleteUnknownUserPl = await apiRequest(
        request,
        'DELETE',
        `/api/auth/users?id=${encodeURIComponent(unknownUserId)}`,
        { token: userBToken, headers: { Cookie: 'locale=pl' } },
      );
      expect(deleteForeignSuperadminPl.status(), 'DELETE foreign-tenant superadmin (pl) must return 404').toBe(404);
      expect(deleteUnknownUserPl.status(), 'DELETE unknown user (pl) must return 404').toBe(404);
      const foreignSuperadminDeletePlBody = await readJsonSafe<Record<string, unknown>>(deleteForeignSuperadminPl);
      const unknownUserDeletePlBody = await readJsonSafe<Record<string, unknown>>(deleteUnknownUserPl);
      expect(
        foreignSuperadminDeletePlBody,
        'DELETE foreign-tenant superadmin and unknown user (pl) must return identical localized error envelopes',
      ).toEqual(unknownUserDeletePlBody);
      expect(foreignSuperadminDeletePlBody?.error).not.toBe(foreignSuperadminDeleteBody?.error);
      expect(String(foreignSuperadminDeletePlBody?.error ?? '')).not.toContain('auth.users.errors.');

      // Control: same-tenant non-superadmin (Tenant A admin) still receives 403 on DELETE superadmin target
      const deleteSameTenantSuperadmin = await apiRequest(
        request,
        'DELETE',
        `/api/auth/users?id=${encodeURIComponent(superadminUserAId)}`,
        { token: adminToken },
      );
      expect(
        deleteSameTenantSuperadmin.status(),
        'DELETE same-tenant superadmin by Tenant A admin must still return 403',
      ).toBe(403);

      // Tenant A's superadmin must remain untouched
      const verifySuperadminA = await apiRequest(
        request,
        'GET',
        `/api/auth/users?id=${encodeURIComponent(superadminUserAId)}`,
        { token: superadminToken },
      );
      expect(verifySuperadminA.status(), 'Tenant A superadmin must still be readable by superadmin').toBe(200);
      const verifySuperadminABody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(verifySuperadminA);
      expect((verifySuperadminABody?.items ?? []).some((item) => item.id === superadminUserAId)).toBe(true);

      // Control: own-tenant DELETE /api/auth/users succeeds (200)
      const deleteOwnUser = await apiRequest(
        request,
        'DELETE',
        `/api/auth/users?id=${encodeURIComponent(userBTargetId)}`,
        { token: userBToken },
      );
      expect(deleteOwnUser.status(), 'DELETE own-tenant user must succeed (200)').toBe(200);
      userBTargetId = null;
    } finally {
      await deleteSalesEntityIfExists(request, userBToken, '/api/sales/tax-rates', taxRateBId);
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/tax-rates', taxRateAId);
      await deleteGeneralEntityIfExists(request, userBToken, '/api/wms/warehouses', warehouseBId);
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseAId);
      await deleteSalesEntityIfExists(request, userBToken, '/api/sales/orders', orderBId);
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/orders', orderAId);
      await deleteCatalogProductIfExists(request, adminToken, productAId);
      await deleteUserIfExists(request, superadminToken, userBTargetId);
      await deleteUserIfExists(request, superadminToken, userBAdminId);
      await deleteUserIfExists(request, superadminToken, superadminUserAId);
      await deleteUserIfExists(request, superadminToken, userAId);
      await deleteRoleIfExists(request, superadminToken, roleBId);
      await deleteOrganizationIfExists(request, superadminToken, orgBId);
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', tenantBId);
    }
  });
});
