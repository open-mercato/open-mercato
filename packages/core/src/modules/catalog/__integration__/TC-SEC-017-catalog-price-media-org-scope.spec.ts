import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api';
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
 * TC-SEC-017 [P0]: Catalog price history, omnibus preview, and product-media routes enforce
 * authorized organization scope without falling back to the caller's home `auth.orgId`.
 *
 * Verifies against the live Next.js + DI pipeline:
 * 1. Cross-org caller homed in Org A whose role ACL is limited strictly to Org B:
 *    - With no `om_selected_org` cookie AND with `om_selected_org=OrgB`: reads Org B's price
 *      history, Omnibus preview, and product media, and NEVER reads home Org A's records.
 *    - With `om_selected_org=OrgA` (revoked home org) or `OrgC` (foreign org): rejected with
 *      403/422 (and cookie expiry on 422), never returning home Org A data.
 * 2. Multi-role caller homed in Org A with `directory.organizations.view` on Org A and catalog
 *    view permissions ONLY on Org B:
 *    - Calling with no cookie or `om_selected_org=OrgA` NEVER returns home Org A's price history,
 *      Omnibus preview, or product media.
 *    - Calling with `om_selected_org=OrgB` reads Org B and hides Org A.
 * 3. Scoped caller (`organizations: [OrgA, OrgB]`, home=OrgA) selecting foreign `OrgC`:
 *    - Returns 422 (`organization_selection_invalid` + `om_selected_org=;` cookie expiry) across
 *      price history, Omnibus preview, and product media.
 * 4. Deny-all caller homed in Org A with `organizations: []` on role ACL:
 *    - Fails closed (403/404/empty) across all three routes without falling back to home Org A.
 */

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

test.describe('TC-SEC-017: catalog price history, omnibus preview & product-media org scope enforcement', () => {
  test('never falls back to home auth.orgId across cross-org, multi-role, rejected-selection, and empty-scope callers', async ({
    request,
  }) => {
    test.setTimeout(120_000);
    const superadminToken = await getAuthToken(request, 'superadmin');
    const stamp = uniqueStamp();

    let tenantId: string | null = null;
    let orgA: string | null = null;
    let orgB: string | null = null;
    let orgC: string | null = null;
    const roleIds: string[] = [];
    const userIds: string[] = [];
    let tenantAdminToken: string | null = null;

    let priceKindId: string | null = null;
    let productA: string | null = null;
    let productB: string | null = null;
    let productC: string | null = null;
    const attachments: Array<{ id: string; orgId: string }> = [];

    try {
      const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `QA SEC-017 Tenant ${stamp}` },
      });
      expect(tenantResponse.status(), 'POST /api/directory/tenants should return 201').toBe(201);
      tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'tenant id');

      orgA = await createOrganizationFixture(request, superadminToken, { name: `QA SEC-017 Org A ${stamp}`, tenantId });
      orgB = await createOrganizationFixture(request, superadminToken, { name: `QA SEC-017 Org B ${stamp}`, tenantId });
      orgC = await createOrganizationFixture(request, superadminToken, { name: `QA SEC-017 Org C ${stamp}`, tenantId });

      // Tenant admin for fixture provisioning
      const adminRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-sec017-admin-${stamp}`,
        tenantId,
      });
      roleIds.push(adminRoleId);
      await setRoleAclFeatures(request, superadminToken, {
        roleId: adminRoleId,
        features: ['catalog.*', 'attachments.*', 'directory.organizations.view'],
        organizations: null,
      });
      const adminEmail = `qa-sec017-admin-${stamp}@test.invalid`;
      const adminUserId = await createUserFixture(request, superadminToken, {
        email: adminEmail,
        password: OMNIBUS_ACTOR_PASSWORD,
        organizationId: orgA,
        roles: [adminRoleId],
      });
      userIds.push(adminUserId);
      tenantAdminToken = await withCredentialIsolatedRequest((login) =>
        getAuthToken(login, adminEmail, OMNIBUS_ACTOR_PASSWORD),
      );

      // Actor 1: Home=OrgA, role strictly restricted to [OrgB]
      const orgBOnlyRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-sec017-orgb-${stamp}`,
        tenantId,
      });
      roleIds.push(orgBOnlyRoleId);
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgBOnlyRoleId,
        features: ['catalog.products.view', 'catalog.price_history.view', 'attachments.view'],
        organizations: [orgB],
      });
      const orgBOnlyEmail = `qa-sec017-orgb-${stamp}@test.invalid`;
      const orgBOnlyUserId = await createUserFixture(request, superadminToken, {
        email: orgBOnlyEmail,
        password: OMNIBUS_ACTOR_PASSWORD,
        organizationId: orgA,
        roles: [orgBOnlyRoleId],
      });
      userIds.push(orgBOnlyUserId);
      const orgBOnlyToken = await withCredentialIsolatedRequest((login) =>
        getAuthToken(login, orgBOnlyEmail, OMNIBUS_ACTOR_PASSWORD),
      );

      // Actor 2: Multi-role (Home=OrgA; Role 1 grants directory view on OrgA, Role 2 grants catalog view ONLY on OrgB)
      const orgADirRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-sec017-orga-dir-${stamp}`,
        tenantId,
      });
      roleIds.push(orgADirRoleId);
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgADirRoleId,
        features: ['directory.organizations.view'],
        organizations: [orgA],
      });
      const splitRoleEmail = `qa-sec017-split-${stamp}@test.invalid`;
      const splitRoleUserId = await createUserFixture(request, superadminToken, {
        email: splitRoleEmail,
        password: OMNIBUS_ACTOR_PASSWORD,
        organizationId: orgA,
        roles: [orgADirRoleId, orgBOnlyRoleId],
      });
      userIds.push(splitRoleUserId);
      const splitRoleToken = await withCredentialIsolatedRequest((login) =>
        getAuthToken(login, splitRoleEmail, OMNIBUS_ACTOR_PASSWORD),
      );

      // Actor 3: Scoped to [OrgA, OrgB] (Home=OrgA; OrgC is foreign)
      const orgABRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-sec017-orgab-${stamp}`,
        tenantId,
      });
      roleIds.push(orgABRoleId);
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgABRoleId,
        features: ['catalog.products.view', 'catalog.price_history.view', 'attachments.view'],
        organizations: [orgA, orgB],
      });
      const orgABEmail = `qa-sec017-orgab-${stamp}@test.invalid`;
      const orgABUserId = await createUserFixture(request, superadminToken, {
        email: orgABEmail,
        password: OMNIBUS_ACTOR_PASSWORD,
        organizationId: orgA,
        roles: [orgABRoleId],
      });
      userIds.push(orgABUserId);
      const orgABToken = await withCredentialIsolatedRequest((login) =>
        getAuthToken(login, orgABEmail, OMNIBUS_ACTOR_PASSWORD),
      );

      // Actor 4: Home=OrgA, explicitly empty organizations: []
      const emptyOrgRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-sec017-empty-${stamp}`,
        tenantId,
      });
      roleIds.push(emptyOrgRoleId);
      await setRoleAclFeatures(request, superadminToken, {
        roleId: emptyOrgRoleId,
        features: ['catalog.products.view', 'catalog.price_history.view', 'attachments.view'],
        organizations: [],
      });
      const emptyOrgEmail = `qa-sec017-empty-${stamp}@test.invalid`;
      const emptyOrgUserId = await createUserFixture(request, superadminToken, {
        email: emptyOrgEmail,
        password: OMNIBUS_ACTOR_PASSWORD,
        organizationId: orgA,
        roles: [emptyOrgRoleId],
      });
      userIds.push(emptyOrgUserId);
      const emptyOrgToken = await withCredentialIsolatedRequest((login) =>
        getAuthToken(login, emptyOrgEmail, OMNIBUS_ACTOR_PASSWORD),
      );

      // Provision price kind, Omnibus config, products, prices, and attachments
      priceKindId = await createInOrg(request, tenantAdminToken, orgA, PRICE_KINDS_PATH, {
        code: `qa_sec017_reg_${stamp}`.replace(/-/g, '_'),
        title: `QA SEC-017 Regular ${stamp}`,
        displayMode: 'including-tax',
      });
      const cfgPatch = await patchOmnibusConfig(request, tenantAdminToken, {
        enabled: true,
        defaultPresentedPriceKindId: priceKindId,
        lookbackDays: 30,
      });
      expect(cfgPatch.status, 'PATCH omnibus config should succeed').toBe(200);

      productA = await createInOrg(request, tenantAdminToken, orgA, PRODUCTS_PATH, {
        title: `QA SEC-017 Product A ${stamp}`,
        sku: `QA-SEC017-A-${stamp}`,
        description: DESCRIPTION,
      });
      productB = await createInOrg(request, tenantAdminToken, orgB, PRODUCTS_PATH, {
        title: `QA SEC-017 Product B ${stamp}`,
        sku: `QA-SEC017-B-${stamp}`,
        description: DESCRIPTION,
      });
      productC = await createInOrg(request, tenantAdminToken, orgC, PRODUCTS_PATH, {
        title: `QA SEC-017 Product C ${stamp}`,
        sku: `QA-SEC017-C-${stamp}`,
        description: DESCRIPTION,
      });

      const attachA = await uploadProductImageInOrg(request, tenantAdminToken, orgA, productA, 'sec017-org-a.png');
      attachments.push({ id: attachA, orgId: orgA });
      const attachB = await uploadProductImageInOrg(request, tenantAdminToken, orgB, productB, 'sec017-org-b.png');
      attachments.push({ id: attachB, orgId: orgB });

      for (const [orgId, prodId] of [
        [orgA, productA],
        [orgB, productB],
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

      const mediaUrl = (prodId: string) => `${PRODUCT_MEDIA_PATH}?productId=${encodeURIComponent(prodId)}`;
      const previewUrl = (prodId: string) =>
        `${OMNIBUS_PREVIEW_PATH}?productId=${encodeURIComponent(prodId)}&priceKindId=${encodeURIComponent(priceKindId!)}&currencyCode=EUR`;
      const historyUrl = (prodId: string) =>
        `${PRICE_HISTORY_PATH}?productId=${encodeURIComponent(prodId)}&includeTotal=true`;

      // 1. Cross-org caller (Home=OrgA, allowed=[OrgB]) with unset cookie and with OrgB cookie
      for (const [label, selectedOrg] of [
        ['unset cookie', undefined],
        ['OrgB selected', orgB],
      ] as const) {
        const histB = await getWithOptionalOrg(request, orgBOnlyToken, historyUrl(productB), selectedOrg);
        expect(histB.status(), `orgBOnly history OrgB (${label})`).toBe(200);
        expect(((await readJsonSafe<{ total?: number }>(histB))?.total ?? 0)).toBeGreaterThanOrEqual(1);

        const histA = await getWithOptionalOrg(request, orgBOnlyToken, historyUrl(productA), selectedOrg);
        expect(histA.status(), `orgBOnly history home OrgA (${label})`).toBe(200);
        expect(await readJsonSafe(histA)).toEqual({ items: [], nextCursor: null, total: 0 });

        const prevB = await getWithOptionalOrg(request, orgBOnlyToken, previewUrl(productB), selectedOrg);
        expect(prevB.status(), `orgBOnly omnibus-preview OrgB (${label})`).toBe(200);
        expect(await readJsonSafe(prevB)).not.toBeNull();

        const prevA = await getWithOptionalOrg(request, orgBOnlyToken, previewUrl(productA), selectedOrg);
        expect(prevA.status(), `orgBOnly omnibus-preview home OrgA (${label})`).toBe(404);

        const mediaB = await getWithOptionalOrg(request, orgBOnlyToken, mediaUrl(productB), selectedOrg);
        expect(mediaB.status(), `orgBOnly product-media OrgB (${label})`).toBe(200);
        expect(((await readJsonSafe<{ items?: Array<{ fileName?: string }> }>(mediaB))?.items ?? []).map((i) => i.fileName))
          .toContain('sec017-org-b.png');

        const mediaA = await getWithOptionalOrg(request, orgBOnlyToken, mediaUrl(productA), selectedOrg);
        expect(mediaA.status(), `orgBOnly product-media home OrgA (${label})`).toBe(404);
      }

      // Selecting revoked home OrgA for orgBOnly must be rejected (403 outsideScope or 422 selectionRejected)
      for (const [label, url] of [
        ['price history', historyUrl(productA)],
        ['omnibus preview', previewUrl(productA)],
        ['product media', mediaUrl(productA)],
      ] as const) {
        const res = await getWithOptionalOrg(request, orgBOnlyToken, url, orgA);
        expect([403, 422], `orgBOnly selecting home OrgA on ${label} must be rejected`).toContain(res.status());
        if (res.status() === 422) {
          expect((await readJsonSafe<{ code?: string }>(res))?.code).toBe('organization_selection_invalid');
          expect(res.headers()['set-cookie'] ?? '').toContain('om_selected_org=;');
        }
      }

      // 2. Multi-role caller (directory view on home OrgA, catalog view ONLY on OrgB)
      // Must never leak OrgA data and must never misclassify feature-scope rejection as 422 or expire om_selected_org.
      for (const [label, selectedOrg] of [
        ['unset cookie', undefined],
        ['OrgA cookie', orgA],
      ] as const) {
        const splitHistA = await getWithOptionalOrg(request, splitRoleToken, historyUrl(productA), selectedOrg);
        expect(splitHistA.headers()['set-cookie'] ?? '', `split-role OrgA history must not expire cookie (${label})`)
          .not.toContain('om_selected_org=;');
        if (splitHistA.status() === 200) {
          expect(await readJsonSafe(splitHistA), `split-role must never leak OrgA history (${label})`).toEqual({
            items: [],
            nextCursor: null,
            total: 0,
          });
        } else {
          expect(splitHistA.status(), `split-role OrgA history (${label})`).toBe(403);
        }

        const splitPrevA = await getWithOptionalOrg(request, splitRoleToken, previewUrl(productA), selectedOrg);
        expect(splitPrevA.headers()['set-cookie'] ?? '', `split-role OrgA preview must not expire cookie (${label})`)
          .not.toContain('om_selected_org=;');
        expect([403, 404], `split-role must never leak OrgA omnibus-preview (${label})`).toContain(splitPrevA.status());

        const splitMediaA = await getWithOptionalOrg(request, splitRoleToken, mediaUrl(productA), selectedOrg);
        expect(splitMediaA.headers()['set-cookie'] ?? '', `split-role OrgA media must not expire cookie (${label})`)
          .not.toContain('om_selected_org=;');
        expect([403, 404], `split-role must never leak OrgA product-media (${label})`).toContain(splitMediaA.status());
      }

      // Multi-role caller with OrgB selected succeeds for OrgB and hides OrgA
      const splitHistB = await getWithOptionalOrg(request, splitRoleToken, historyUrl(productB), orgB);
      expect(splitHistB.status()).toBe(200);
      expect(((await readJsonSafe<{ total?: number }>(splitHistB))?.total ?? 0)).toBeGreaterThanOrEqual(1);
      const splitHistAInB = await getWithOptionalOrg(request, splitRoleToken, historyUrl(productA), orgB);
      expect(splitHistAInB.status()).toBe(200);
      expect(await readJsonSafe(splitHistAInB)).toEqual({ items: [], nextCursor: null, total: 0 });
      expect((await getWithOptionalOrg(request, splitRoleToken, previewUrl(productB), orgB)).status()).toBe(200);
      expect((await getWithOptionalOrg(request, splitRoleToken, previewUrl(productA), orgB)).status()).toBe(404);
      expect((await getWithOptionalOrg(request, splitRoleToken, mediaUrl(productB), orgB)).status()).toBe(200);
      expect((await getWithOptionalOrg(request, splitRoleToken, mediaUrl(productA), orgB)).status()).toBe(404);

      // 3. Scoped [OrgA, OrgB] selecting foreign OrgC -> 422 + expires om_selected_org cookie on ALL THREE routes
      for (const [label, url] of [
        ['price history', historyUrl(productC)],
        ['omnibus preview', previewUrl(productC)],
        ['product media', mediaUrl(productC)],
      ] as const) {
        const res = await getWithOptionalOrg(request, orgABToken, url, orgC);
        expect(res.status(), `scoped [OrgA,OrgB] selecting foreign OrgC on ${label} must return 422`).toBe(422);
        expect((await readJsonSafe<{ code?: string }>(res))?.code).toBe('organization_selection_invalid');
        expect(res.headers()['set-cookie'] ?? '').toContain('om_selected_org=;');
      }

      // 4. Deny-all caller (Home=OrgA, organizations: []) must fail closed across all three routes
      const emptyHist = await getWithOptionalOrg(request, emptyOrgToken, historyUrl(productA));
      if (emptyHist.status() === 200) {
        expect(await readJsonSafe(emptyHist)).toEqual({ items: [], nextCursor: null, total: 0 });
      } else {
        expect(emptyHist.status(), 'empty-scope price history must deny').toBe(403);
      }
      expect([403, 404], 'empty-scope omnibus-preview must fail closed').toContain(
        (await getWithOptionalOrg(request, emptyOrgToken, previewUrl(productA))).status(),
      );
      expect([403, 404], 'empty-scope product-media must fail closed').toContain(
        (await getWithOptionalOrg(request, emptyOrgToken, mediaUrl(productA))).status(),
      );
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
      for (const uid of userIds.reverse()) {
        await deleteUserIfExists(request, superadminToken, uid);
      }
      for (const rid of roleIds.reverse()) {
        await deleteRoleIfExists(request, superadminToken, rid);
      }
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
