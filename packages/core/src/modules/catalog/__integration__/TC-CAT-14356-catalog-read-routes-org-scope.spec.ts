import { expect, test, type APIRequestContext } from '@playwright/test';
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
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  cleanupOmnibusTenantActor,
  createOmnibusTenantActor,
  OMNIBUS_ACTOR_PASSWORD,
  OMNIBUS_PREVIEW_PATH,
  patchOmnibusConfig,
  PRICE_HISTORY_PATH,
  PRICE_KINDS_PATH,
  PRICES_PATH,
  PRODUCTS_PATH,
  uniqueStamp,
} from './omnibusHelpers';

export const integrationMeta = { dependsOnModules: ['catalog', 'attachments', 'directory'] };

/**
 * TC-CAT-14356 [P0]: catalog read routes pass target organizationId to recordAccess.canRead
 * and resolve multi-organization scope consistently (#14356).
 *
 * Covers live Next.js + DI organization-scope resolution across:
 * - GET /api/catalog/product-media
 * - GET /api/catalog/prices/omnibus-preview
 * - GET /api/catalog/prices/history
 *
 * Verifies:
 * - non-superadmin tenant admin (`organizations: null`) with `om_selected_org=__all__` reads
 *   products, media, Omnibus previews, and price history (including hard-deleted products) across
 *   all organizations in the tenant;
 * - scoped user (`organizations: [OrgA, OrgB]`, home=OrgA) succeeds for allowed orgs under unset
 *   and `selected != home` (`OrgB`) cookies, gets 404/empty for foreign or unselected orgs, and
 *   gets 422 (`organization_selection_invalid` + cookie expiry) on `product-media` when selecting
 *   foreign `OrgC`;
 * - narrow user without catalog view permissions gets 403 on all three routes;
 * - cross-tenant caller gets 404/empty on all three routes.
 *
 * Self-contained: provisions disposable tenants, organizations, roles, users, products, media,
 * and prices via API and removes them in `finally`.
 */

const ALL_ORGANIZATIONS = '__all__';
const PRODUCT_MEDIA_PATH = '/api/catalog/product-media';
const PRODUCT_ENTITY_ID = 'catalog:catalog_product';
const PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const DESCRIPTION =
  'Long enough description for SEO checks in QA automation flows. This text keeps the create validation satisfied.';

const BASE_URL = process.env.BASE_URL?.trim() || null;

function resolveUrl(path: string): string {
  return BASE_URL ? `${BASE_URL}${path}` : path;
}

async function createInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  path: string,
  data: Record<string, unknown>,
): Promise<string> {
  const response = await apiRequestWithSelectedOrg(request, 'POST', path, {
    token,
    selectedOrgId: organizationId,
    data,
  });
  expect(response.status(), `POST ${path} should return 201 (${await response.text()})`).toBe(201);
  return expectId((await readJsonSafe<{ id?: string }>(response))?.id, `POST ${path} should return an id`);
}

async function uploadProductImageInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  productId: string,
  fileName: string,
): Promise<string> {
  const response = await request.fetch(resolveUrl('/api/attachments'), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Cookie: `om_selected_org=${organizationId}`,
    },
    multipart: {
      entityId: PRODUCT_ENTITY_ID,
      recordId: productId,
      file: {
        name: fileName,
        mimeType: 'image/png',
        buffer: PIXEL_PNG,
      },
    },
  });
  expect(
    response.status() === 200 || response.status() === 201,
    `POST /api/attachments should succeed (got ${response.status()}: ${await response.text()})`,
  ).toBe(true);
  const body = await readJsonSafe<{ item?: { id?: string }; id?: string }>(response);
  return expectId(body?.item?.id ?? body?.id, 'POST /api/attachments should return an attachment id');
}

async function getWithOptionalOrg(
  request: APIRequestContext,
  token: string,
  path: string,
  selectedOrgId?: string,
) {
  if (selectedOrgId !== undefined) {
    return apiRequestWithSelectedOrg(request, 'GET', path, { token, selectedOrgId });
  }
  return apiRequest(request, 'GET', path, { token });
}

test.describe('TC-CAT-14356: catalog read routes organization scoping (#14356)', () => {
  test('enforces target organizationId across product-media, omnibus-preview, and price history', async ({
    request,
  }) => {
    const superadminToken = await getAuthToken(request, 'superadmin');
    const stamp = uniqueStamp();

    let tenantId: string | null = null;
    let orgA: string | null = null;
    let orgB: string | null = null;
    let orgC: string | null = null;
    let tenantAdminRoleId: string | null = null;
    let tenantAdminUserId: string | null = null;
    let scopedRoleId: string | null = null;
    let scopedUserId: string | null = null;
    let narrowRoleId: string | null = null;
    let narrowUserId: string | null = null;
    let foreignTenantActor: Awaited<ReturnType<typeof createOmnibusTenantActor>> | null = null;

    let priceKindId: string | null = null;
    let productA: string | null = null;
    let productB: string | null = null;
    let productBDeleted: string | null = null;
    let productC: string | null = null;
    const attachments: Array<{ id: string; orgId: string }> = [];
    let tenantAdminToken: string | null = null;

    try {
      const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `QA 14356 Tenant ${stamp}` },
      });
      expect(tenantResponse.status(), 'POST /api/directory/tenants should return 201').toBe(201);
      tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'tenant id');

      orgA = await createOrganizationFixture(request, superadminToken, { name: `QA 14356 Org A ${stamp}`, tenantId });
      orgB = await createOrganizationFixture(request, superadminToken, { name: `QA 14356 Org B ${stamp}`, tenantId });
      orgC = await createOrganizationFixture(request, superadminToken, { name: `QA 14356 Org C ${stamp}`, tenantId });

      // Non-superadmin tenant admin (`organizations: null`, home=OrgA)
      tenantAdminRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-14356-admin-${stamp}`,
        tenantId,
      });
      await setRoleAclFeatures(request, superadminToken, {
        roleId: tenantAdminRoleId,
        features: ['catalog.*', 'attachments.*', 'directory.organizations.view'],
        organizations: null,
      });
      const adminEmail = `qa-14356-admin-${stamp}@test.invalid`;
      tenantAdminUserId = await createUserFixture(request, superadminToken, {
        email: adminEmail,
        password: OMNIBUS_ACTOR_PASSWORD,
        organizationId: orgA,
        roles: [tenantAdminRoleId],
      });
      tenantAdminToken = await getAuthToken(request, adminEmail, OMNIBUS_ACTOR_PASSWORD);

      // Scoped user (`organizations: [OrgA, OrgB]`, home=OrgA; OrgC is foreign)
      scopedRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-14356-scoped-${stamp}`,
        tenantId,
      });
      await setRoleAclFeatures(request, superadminToken, {
        roleId: scopedRoleId,
        features: ['catalog.products.view', 'catalog.price_history.view', 'attachments.view'],
        organizations: [orgA, orgB],
      });
      const scopedEmail = `qa-14356-scoped-${stamp}@test.invalid`;
      scopedUserId = await createUserFixture(request, superadminToken, {
        email: scopedEmail,
        password: OMNIBUS_ACTOR_PASSWORD,
        organizationId: orgA,
        roles: [scopedRoleId],
      });
      const scopedToken = await getAuthToken(request, scopedEmail, OMNIBUS_ACTOR_PASSWORD);

      // Narrow user (`directory.organizations.view` only — no catalog view permissions)
      narrowRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-14356-narrow-${stamp}`,
        tenantId,
      });
      await setRoleAclFeatures(request, superadminToken, {
        roleId: narrowRoleId,
        features: ['directory.organizations.view'],
        organizations: [orgA],
      });
      const narrowEmail = `qa-14356-narrow-${stamp}@test.invalid`;
      narrowUserId = await createUserFixture(request, superadminToken, {
        email: narrowEmail,
        password: OMNIBUS_ACTOR_PASSWORD,
        organizationId: orgA,
        roles: [narrowRoleId],
      });
      const narrowToken = await getAuthToken(request, narrowEmail, OMNIBUS_ACTOR_PASSWORD);

      // Cross-tenant actor (Tenant 2)
      foreignTenantActor = await createOmnibusTenantActor(request, superadminToken, `14356-t2-${stamp}`, [
        'catalog.products.view',
        'catalog.price_history.view',
        'attachments.view',
      ]);

      // Price kind + Omnibus config enabled in Tenant 1
      priceKindId = await createInOrg(request, tenantAdminToken, orgA, PRICE_KINDS_PATH, {
        code: `qa_14356_reg_${stamp}`.replace(/-/g, '_'),
        title: `QA 14356 Regular ${stamp}`,
        displayMode: 'including-tax',
      });
      const cfgPatch = await patchOmnibusConfig(request, tenantAdminToken, {
        enabled: true,
        defaultPresentedPriceKindId: priceKindId,
        lookbackDays: 30,
      });
      expect(cfgPatch.status, 'PATCH omnibus config should succeed').toBe(200);

      // Create products, prices (recording history entries), and media in OrgA, OrgB, OrgC
      productA = await createInOrg(request, tenantAdminToken, orgA, PRODUCTS_PATH, {
        title: `QA 14356 Product A ${stamp}`,
        sku: `QA-14356-A-${stamp}`,
        description: DESCRIPTION,
      });
      productB = await createInOrg(request, tenantAdminToken, orgB, PRODUCTS_PATH, {
        title: `QA 14356 Product B ${stamp}`,
        sku: `QA-14356-B-${stamp}`,
        description: DESCRIPTION,
      });
      productBDeleted = await createInOrg(request, tenantAdminToken, orgB, PRODUCTS_PATH, {
        title: `QA 14356 Product B Deleted ${stamp}`,
        sku: `QA-14356-BD-${stamp}`,
        description: DESCRIPTION,
      });
      productC = await createInOrg(request, tenantAdminToken, orgC, PRODUCTS_PATH, {
        title: `QA 14356 Product C ${stamp}`,
        sku: `QA-14356-C-${stamp}`,
        description: DESCRIPTION,
      });

      const attachA = await uploadProductImageInOrg(request, tenantAdminToken, orgA, productA, 'qa-media-org-a.png');
      attachments.push({ id: attachA, orgId: orgA });
      const attachB = await uploadProductImageInOrg(request, tenantAdminToken, orgB, productB, 'qa-media-org-b.png');
      attachments.push({ id: attachB, orgId: orgB });
      const attachC = await uploadProductImageInOrg(request, tenantAdminToken, orgC, productC, 'qa-media-org-c.png');
      attachments.push({ id: attachC, orgId: orgC });

      for (const [orgId, prodId] of [
        [orgA, productA],
        [orgB, productB],
        [orgB, productBDeleted],
        [orgC, productC],
      ] as const) {
        await createInOrg(request, tenantAdminToken, orgId, PRICES_PATH, {
          productId: prodId,
          priceKindId,
          currencyCode: 'EUR',
          unitPriceNet: 100,
          unitPriceGross: 123,
          taxRate: 23,
        });
      }

      // Hard-delete productBDeleted (writes immutable 'delete' history entry)
      const deleteResp = await apiRequestWithSelectedOrg(
        request,
        'DELETE',
        `${PRODUCTS_PATH}?id=${encodeURIComponent(productBDeleted)}`,
        { token: tenantAdminToken, selectedOrgId: orgB },
      );
      expect(deleteResp.status(), 'DELETE productBDeleted should return 200').toBe(200);

      const mediaUrl = (prodId: string) => `${PRODUCT_MEDIA_PATH}?productId=${encodeURIComponent(prodId)}`;
      const previewUrl = (prodId: string) =>
        `${OMNIBUS_PREVIEW_PATH}?productId=${encodeURIComponent(prodId)}&priceKindId=${encodeURIComponent(priceKindId!)}&currencyCode=EUR`;
      const historyUrl = (prodId: string) =>
        `${PRICE_HISTORY_PATH}?productId=${encodeURIComponent(prodId)}&includeTotal=true`;

      // 1. Non-superadmin tenant admin under om_selected_org=__all__
      const adminMediaA = await getWithOptionalOrg(request, tenantAdminToken, mediaUrl(productA), ALL_ORGANIZATIONS);
      expect(adminMediaA.status()).toBe(200);
      expect(((await readJsonSafe<{ items?: Array<{ fileName?: string }> }>(adminMediaA))?.items ?? []).map((i) => i.fileName)).toContain('qa-media-org-a.png');

      const adminMediaB = await getWithOptionalOrg(request, tenantAdminToken, mediaUrl(productB), ALL_ORGANIZATIONS);
      expect(adminMediaB.status(), 'non-superadmin tenant admin under __all__ must read OrgB product media').toBe(200);
      expect(((await readJsonSafe<{ items?: Array<{ fileName?: string }> }>(adminMediaB))?.items ?? []).map((i) => i.fileName)).toContain('qa-media-org-b.png');

      const adminPreviewB = await getWithOptionalOrg(request, tenantAdminToken, previewUrl(productB), ALL_ORGANIZATIONS);
      expect(adminPreviewB.status()).toBe(200);
      expect(await readJsonSafe(adminPreviewB)).not.toBeNull();

      const adminHistoryB = await getWithOptionalOrg(request, tenantAdminToken, historyUrl(productB), ALL_ORGANIZATIONS);
      expect(adminHistoryB.status()).toBe(200);
      expect(((await readJsonSafe<{ items?: unknown[]; total?: number }>(adminHistoryB))?.total ?? 0)).toBeGreaterThanOrEqual(1);

      const adminHistoryDeleted = await getWithOptionalOrg(
        request,
        tenantAdminToken,
        historyUrl(productBDeleted),
        ALL_ORGANIZATIONS,
      );
      expect(adminHistoryDeleted.status()).toBe(200);
      const deletedBody = await readJsonSafe<{ items?: Array<{ changeType?: string }>; total?: number }>(adminHistoryDeleted);
      expect(deletedBody?.total ?? 0, 'hard-deleted product price history must remain readable').toBeGreaterThanOrEqual(2);
      expect((deletedBody?.items ?? []).some((row) => row.changeType === 'delete')).toBe(true);

      // 2. Scoped user [OrgA, OrgB] (home=OrgA): unset cookie, selected=OrgB (!=home), foreign OrgC
      expect((await getWithOptionalOrg(request, scopedToken, mediaUrl(productA))).status()).toBe(200);
      expect((await getWithOptionalOrg(request, scopedToken, mediaUrl(productC))).status()).toBe(404);
      expect((await getWithOptionalOrg(request, scopedToken, previewUrl(productA))).status()).toBe(200);
      expect((await getWithOptionalOrg(request, scopedToken, previewUrl(productC))).status()).toBe(404);
      const scopedHistoryC = await getWithOptionalOrg(request, scopedToken, historyUrl(productC));
      expect(scopedHistoryC.status()).toBe(200);
      expect(await readJsonSafe(scopedHistoryC)).toEqual({ items: [], nextCursor: null, total: 0 });

      // Selected = OrgB (!= home OrgA)
      const scopedMediaB = await getWithOptionalOrg(request, scopedToken, mediaUrl(productB), orgB);
      expect(scopedMediaB.status()).toBe(200);
      expect(((await readJsonSafe<{ items?: Array<{ fileName?: string }> }>(scopedMediaB))?.items ?? []).map((i) => i.fileName)).toContain('qa-media-org-b.png');
      expect((await getWithOptionalOrg(request, scopedToken, mediaUrl(productA), orgB)).status()).toBe(404);

      expect((await getWithOptionalOrg(request, scopedToken, previewUrl(productB), orgB)).status()).toBe(200);
      expect((await getWithOptionalOrg(request, scopedToken, previewUrl(productA), orgB)).status()).toBe(404);

      const scopedHistoryB = await getWithOptionalOrg(request, scopedToken, historyUrl(productB), orgB);
      expect(scopedHistoryB.status()).toBe(200);
      expect(((await readJsonSafe<{ total?: number }>(scopedHistoryB))?.total ?? 0)).toBeGreaterThanOrEqual(1);

      const scopedHistoryDeletedB = await getWithOptionalOrg(request, scopedToken, historyUrl(productBDeleted), orgB);
      expect(scopedHistoryDeletedB.status()).toBe(200);
      expect(((await readJsonSafe<{ total?: number }>(scopedHistoryDeletedB))?.total ?? 0)).toBeGreaterThanOrEqual(2);

      const scopedHistoryHomeOutOfSelection = await getWithOptionalOrg(request, scopedToken, historyUrl(productA), orgB);
      expect(scopedHistoryHomeOutOfSelection.status()).toBe(200);
      expect(await readJsonSafe(scopedHistoryHomeOutOfSelection)).toEqual({ items: [], nextCursor: null, total: 0 });

      // Foreign org selection cookie on product-media -> 422 + expires cookie
      const rejectedMedia = await getWithOptionalOrg(request, scopedToken, mediaUrl(productC), orgC);
      expect(rejectedMedia.status()).toBe(422);
      expect((await readJsonSafe<{ code?: string }>(rejectedMedia))?.code).toBe('organization_selection_invalid');
      expect(rejectedMedia.headers()['set-cookie'] ?? '').toContain('om_selected_org=;');

      // 3. Narrow user without catalog view features -> 403 on all three routes
      expect((await getWithOptionalOrg(request, narrowToken, mediaUrl(productA))).status()).toBe(403);
      expect((await getWithOptionalOrg(request, narrowToken, previewUrl(productA))).status()).toBe(403);
      expect((await getWithOptionalOrg(request, narrowToken, historyUrl(productA))).status()).toBe(403);

      // 4. Cross-tenant actor (Tenant 2) -> 404 / empty on all three routes
      expect((await getWithOptionalOrg(request, foreignTenantActor.token, mediaUrl(productA))).status()).toBe(404);
      expect((await getWithOptionalOrg(request, foreignTenantActor.token, previewUrl(productA))).status()).toBe(404);
      const crossTenantHistory = await getWithOptionalOrg(request, foreignTenantActor.token, historyUrl(productA));
      expect(crossTenantHistory.status()).toBe(200);
      expect(await readJsonSafe(crossTenantHistory)).toEqual({ items: [], nextCursor: null, total: 0 });
    } finally {
      if (tenantAdminToken) {
        for (const attachment of attachments) {
          await apiRequestWithSelectedOrg(
            request,
            'DELETE',
            `/api/attachments?id=${encodeURIComponent(attachment.id)}`,
            { token: tenantAdminToken, selectedOrgId: attachment.orgId },
          ).catch(() => undefined);
        }
        for (const [orgId, prodId] of [
          [orgA, productA],
          [orgB, productB],
          [orgC, productC],
        ] as const) {
          if (orgId && prodId) {
            await apiRequestWithSelectedOrg(request, 'DELETE', `${PRODUCTS_PATH}?id=${encodeURIComponent(prodId)}`, {
              token: tenantAdminToken,
              selectedOrgId: orgId,
            }).catch(() => undefined);
          }
        }
        if (orgA && priceKindId) {
          await apiRequestWithSelectedOrg(
            request,
            'DELETE',
            `${PRICE_KINDS_PATH}?id=${encodeURIComponent(priceKindId)}`,
            { token: tenantAdminToken, selectedOrgId: orgA },
          ).catch(() => undefined);
        }
      }
      await cleanupOmnibusTenantActor(request, superadminToken, foreignTenantActor);
      await deleteUserIfExists(request, superadminToken, narrowUserId);
      await deleteUserIfExists(request, superadminToken, scopedUserId);
      await deleteUserIfExists(request, superadminToken, tenantAdminUserId);
      await deleteRoleIfExists(request, superadminToken, narrowRoleId);
      await deleteRoleIfExists(request, superadminToken, scopedRoleId);
      await deleteRoleIfExists(request, superadminToken, tenantAdminRoleId);
      await deleteOrganizationIfExists(request, superadminToken, orgC);
      await deleteOrganizationIfExists(request, superadminToken, orgB);
      await deleteOrganizationIfExists(request, superadminToken, orgA);
      if (tenantId) {
        await apiRequest(request, 'DELETE', `/api/directory/tenants?id=${encodeURIComponent(tenantId)}`, {
          token: superadminToken,
        }).catch(() => undefined);
      }
    }
  });
});
