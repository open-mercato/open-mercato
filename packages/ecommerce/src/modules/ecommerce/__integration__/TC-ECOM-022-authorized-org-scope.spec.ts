import { randomUUID } from 'node:crypto';
import { expect, test, type APIResponse } from '@playwright/test';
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
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  ASSORTMENT_COUNT_PATH,
  CHANNEL_BINDINGS_PATH,
  DOMAIN_BINDINGS_PATH,
  ECOMMERCE_DOMAIN_MAPPINGS_PATH,
  STORES_PATH,
  STORE_BRANDING_PATH,
  STORE_PREVIEW_BRANDING_PATH,
  cleanupStorefrontFixture,
  createStorefrontFixture,
  readStoreRecord,
  uniqueStamp,
  type StorefrontFixture,
} from './helpers';

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'catalog', 'sales', 'customer_accounts', 'ecommerce'],
};

const ALL_ORGS = '__all__';
const ECOMMERCE_FEATURES = ['ecommerce.*', 'sales.*', 'catalog.*', 'customer_accounts.*'];

function getSetCookieHeaders(response: APIResponse): string[] {
  return response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value);
}

function hasExpiredSelectedOrgCookie(response: APIResponse): boolean {
  return getSetCookieHeaders(response).some(
    (value) => value.includes('om_selected_org=;') && value.includes('Max-Age=0'),
  );
}

test.describe('TC-ECOM-022: ecommerce admin routes enforce fail-closed authorized organization scope', () => {
  test.describe.configure({ timeout: 180_000 });

  test('enforces authorized org scope across CRUD, branding, preview, assortment-count, and domain-mappings routes', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin');
    const superadminToken = await getAuthToken(request, 'superadmin');
    const { organizationId: orgA, tenantId } = getTokenContext(adminToken);
    const stamp = uniqueStamp();

    let orgAFixture: StorefrontFixture | null = null;
    let orgBId: string | null = null;
    let orgBStoreId: string | null = null;
    let restrictedRoleId: string | null = null;
    let restrictedUserId: string | null = null;

    try {
      orgAFixture = await createStorefrontFixture(request, adminToken, { stamp: `${stamp}-a` });
      expect(orgAFixture.channelBindingId, 'Org A channel binding fixture should be created').toBeTruthy();
      const orgAChannelBindingId = orgAFixture.channelBindingId as string;
      const seedBranding = await apiRequest(request, 'PUT', STORE_BRANDING_PATH(orgAFixture.storeId), {
        token: adminToken,
        data: { primaryColor: '#112233' },
      });
      expect(seedBranding.status(), `seed Org A branding should be 200 (${await seedBranding.text()})`).toBe(200);
      const originalStoreA = await readStoreRecord(request, adminToken, orgAFixture.storeId);

      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA ECOM Scope Org B ${stamp}`,
        tenantId,
      });

      const createOrgBStore = await apiRequestWithSelectedOrg(request, 'POST', STORES_PATH, {
        token: superadminToken,
        selectedOrgId: orgBId,
        data: {
          code: `qa_ecom_orgb_${stamp}`.replace(/-/g, '_'),
          name: `QA ECOM Org B Store ${stamp}`,
          slug: `qa-ecom-orgb-${stamp}`,
          status: 'active',
          defaultLocale: 'en',
          supportedLocales: ['en'],
          defaultCurrencyCode: 'EUR',
        },
      });
      expect(createOrgBStore.status(), `Org B store create should be 201 (${await createOrgBStore.text()})`).toBe(201);
      orgBStoreId = expectId((await readJsonSafe<{ id?: string }>(createOrgBStore))?.id, 'Org B store id');

      restrictedRoleId = await createRoleFixture(request, superadminToken, {
        name: `QA ECOM Restricted Role ${stamp}`,
        tenantId,
      });
      await setRoleAclFeatures(request, superadminToken, {
        roleId: restrictedRoleId,
        features: ECOMMERCE_FEATURES,
        organizations: [orgBId],
      });

      const email = `qa-ecom-org-scope-${stamp}@test.invalid`.toLowerCase();
      const password = 'QaValid1!Pass';
      restrictedUserId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: orgA,
        roles: [restrictedRoleId],
      });
      const restrictedToken = await getAuthToken(request, email, password);

      // 1. Restricted user (home org A, role limited to org B) with NO cookie must never fall back to home org A
      const noCookieBranding = await apiRequest(request, 'PUT', STORE_BRANDING_PATH(orgAFixture.storeId), {
        token: restrictedToken,
        data: { primaryColor: '#ff0000' },
      });
      expect(noCookieBranding.status(), 'no-cookie restricted branding write must deny').toBe(403);

      const noCookiePreview = await apiRequest(
        request,
        'GET',
        `${STORE_PREVIEW_BRANDING_PATH(orgAFixture.storeId)}?primaryColor=%23ff0000`,
        { token: restrictedToken },
      );
      expect(noCookiePreview.status(), 'no-cookie restricted preview must deny').toBe(403);

      const noCookieAssortment = await apiRequest(
        request,
        'GET',
        ASSORTMENT_COUNT_PATH(orgAChannelBindingId),
        { token: restrictedToken },
      );
      expect(noCookieAssortment.status(), 'no-cookie restricted assortment-count must deny').toBe(403);

      const noCookieDomains = await apiRequest(request, 'GET', ECOMMERCE_DOMAIN_MAPPINGS_PATH, {
        token: restrictedToken,
      });
      expect(noCookieDomains.status(), 'no-cookie restricted domain-mappings must deny').toBe(403);

      const noCookieStoreUpdate = await apiRequest(request, 'PUT', STORES_PATH, {
        token: restrictedToken,
        data: { id: orgAFixture.storeId, name: 'unauthorized-rename' },
      });
      expect([400, 403]).toContain(noCookieStoreUpdate.status());

      const noCookieStoreDelete = await apiRequest(
        request,
        'DELETE',
        `${STORES_PATH}?id=${encodeURIComponent(orgAFixture.storeId)}`,
        { token: restrictedToken },
      );
      expect([400, 403]).toContain(noCookieStoreDelete.status());

      // 2. Forged om_selected_org=<orgA> cookie fails closed with 422 + Set-Cookie clear on GET, 422 without clear on writes
      const forgedPreview = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${STORE_PREVIEW_BRANDING_PATH(orgAFixture.storeId)}?primaryColor=%23ff0000`,
        { token: restrictedToken, selectedOrgId: orgA },
      );
      expect(forgedPreview.status(), 'forged org cookie on preview-branding must 422').toBe(422);
      expect(hasExpiredSelectedOrgCookie(forgedPreview), 'GET preview-branding must clear invalid org cookie').toBe(true);
      expect((await readJsonSafe<{ code?: string }>(forgedPreview))?.code).toBe('organization_selection_invalid');

      const forgedAssortment = await apiRequestWithSelectedOrg(
        request,
        'GET',
        ASSORTMENT_COUNT_PATH(orgAChannelBindingId),
        { token: restrictedToken, selectedOrgId: orgA },
      );
      expect(forgedAssortment.status(), 'forged org cookie on assortment-count must 422').toBe(422);
      expect(hasExpiredSelectedOrgCookie(forgedAssortment), 'GET assortment-count must clear invalid org cookie').toBe(true);

      const forgedDomains = await apiRequestWithSelectedOrg(request, 'GET', ECOMMERCE_DOMAIN_MAPPINGS_PATH, {
        token: restrictedToken,
        selectedOrgId: orgA,
      });
      expect(forgedDomains.status(), 'forged org cookie on domain-mappings must 422').toBe(422);
      expect(hasExpiredSelectedOrgCookie(forgedDomains), 'GET domain-mappings must clear invalid org cookie').toBe(true);

      const forgedBranding = await apiRequestWithSelectedOrg(
        request,
        'PUT',
        STORE_BRANDING_PATH(orgAFixture.storeId),
        {
          token: restrictedToken,
          selectedOrgId: orgA,
          data: { primaryColor: '#ff0000' },
        },
      );
      expect(forgedBranding.status(), 'forged org cookie on PUT branding must 422').toBe(422);
      expect(hasExpiredSelectedOrgCookie(forgedBranding), 'PUT branding must not clear org cookie').toBe(false);

      const forgedStoresList = await apiRequestWithSelectedOrg(request, 'GET', `${STORES_PATH}?pageSize=100`, {
        token: restrictedToken,
        selectedOrgId: orgA,
      });
      expect(forgedStoresList.status(), 'forged org cookie on GET stores must 422').toBe(422);
      expect(hasExpiredSelectedOrgCookie(forgedStoresList), 'GET stores must clear invalid org cookie').toBe(true);

      const forgedStoreCreate = await apiRequestWithSelectedOrg(request, 'POST', STORES_PATH, {
        token: restrictedToken,
        selectedOrgId: orgA,
        data: {
          code: `qa_ecom_forged_${stamp}`.replace(/-/g, '_'),
          name: 'Forged Store',
          slug: `qa-ecom-forged-${stamp}`,
          defaultLocale: 'en',
          supportedLocales: ['en'],
          defaultCurrencyCode: 'EUR',
        },
      });
      expect(forgedStoreCreate.status(), 'forged org cookie on POST stores must 422').toBe(422);
      expect(hasExpiredSelectedOrgCookie(forgedStoreCreate), 'POST stores must not clear org cookie').toBe(false);

      // 3. Stale/non-existent org cookie for unrestricted admin also fails closed with 422 + Set-Cookie clear on GET
      const staleOrgId = randomUUID();
      const staleDomains = await apiRequestWithSelectedOrg(request, 'GET', ECOMMERCE_DOMAIN_MAPPINGS_PATH, {
        token: adminToken,
        selectedOrgId: staleOrgId,
      });
      expect(staleDomains.status(), 'stale org cookie on domain-mappings must 422').toBe(422);
      expect(hasExpiredSelectedOrgCookie(staleDomains), 'stale org cookie on GET must clear cookie').toBe(true);

      const staleBranding = await apiRequestWithSelectedOrg(
        request,
        'PUT',
        STORE_BRANDING_PATH(orgAFixture.storeId),
        {
          token: adminToken,
          selectedOrgId: staleOrgId,
          data: { primaryColor: '#ff0000' },
        },
      );
      expect(staleBranding.status(), 'stale org cookie on PUT branding must 422').toBe(422);
      expect(hasExpiredSelectedOrgCookie(staleBranding), 'stale org cookie on PUT must not clear cookie').toBe(false);

      // 4. om_selected_org=__all__ fails closed with 400 organization_scope_required on single-org routes and writes
      const allOrgsDomains = await apiRequestWithSelectedOrg(request, 'GET', ECOMMERCE_DOMAIN_MAPPINGS_PATH, {
        token: superadminToken,
        selectedOrgId: ALL_ORGS,
      });
      expect(allOrgsDomains.status(), '__all__ on domain-mappings must 400').toBe(400);
      expect((await readJsonSafe<{ code?: string }>(allOrgsDomains))?.code).toBe('organization_scope_required');

      const allOrgsPreview = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${STORE_PREVIEW_BRANDING_PATH(orgAFixture.storeId)}?primaryColor=%2300ff00`,
        { token: superadminToken, selectedOrgId: ALL_ORGS },
      );
      expect(allOrgsPreview.status(), '__all__ on preview-branding must 400').toBe(400);
      expect((await readJsonSafe<{ code?: string }>(allOrgsPreview))?.code).toBe('organization_scope_required');

      const allOrgsAssortment = await apiRequestWithSelectedOrg(
        request,
        'GET',
        ASSORTMENT_COUNT_PATH(orgAChannelBindingId),
        { token: superadminToken, selectedOrgId: ALL_ORGS },
      );
      expect(allOrgsAssortment.status(), '__all__ on assortment-count must 400').toBe(400);
      expect((await readJsonSafe<{ code?: string }>(allOrgsAssortment))?.code).toBe('organization_scope_required');

      const allOrgsBranding = await apiRequestWithSelectedOrg(
        request,
        'PUT',
        STORE_BRANDING_PATH(orgAFixture.storeId),
        {
          token: superadminToken,
          selectedOrgId: ALL_ORGS,
          data: { primaryColor: '#00ff00' },
        },
      );
      expect(allOrgsBranding.status(), '__all__ on PUT branding must 400').toBe(400);
      expect((await readJsonSafe<{ code?: string }>(allOrgsBranding))?.code).toBe('organization_scope_required');

      const allOrgsStoreUpdate = await apiRequestWithSelectedOrg(request, 'PUT', STORES_PATH, {
        token: superadminToken,
        selectedOrgId: ALL_ORGS,
        data: { id: orgAFixture.storeId, name: 'all-orgs-rename' },
      });
      expect(allOrgsStoreUpdate.status(), '__all__ on PUT stores must 400').toBe(400);

      const allOrgsStoreDelete = await apiRequestWithSelectedOrg(
        request,
        'DELETE',
        `${STORES_PATH}?id=${encodeURIComponent(orgAFixture.storeId)}`,
        { token: superadminToken, selectedOrgId: ALL_ORGS },
      );
      expect(allOrgsStoreDelete.status(), '__all__ on DELETE stores must 400').toBe(400);

      // 5. Authorized om_selected_org=<orgB> works for Org B and keeps Org A completely isolated (404 / omitted)
      const orgBStores = await apiRequestWithSelectedOrg(request, 'GET', `${STORES_PATH}?pageSize=100`, {
        token: restrictedToken,
        selectedOrgId: orgBId,
      });
      expect(orgBStores.status()).toBe(200);
      const orgBStoreItems = (await readJsonSafe<{ items?: Array<{ id: string }> }>(orgBStores))?.items ?? [];
      expect(orgBStoreItems.map((item) => item.id)).toContain(orgBStoreId);
      expect(orgBStoreItems.map((item) => item.id)).not.toContain(orgAFixture.storeId);

      const orgBChannelBindings = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${CHANNEL_BINDINGS_PATH}?pageSize=100`,
        { token: restrictedToken, selectedOrgId: orgBId },
      );
      expect(orgBChannelBindings.status()).toBe(200);
      expect(
        ((await readJsonSafe<{ items?: Array<{ id: string }> }>(orgBChannelBindings))?.items ?? []).some(
          (item) => item.id === orgAFixture?.channelBindingId,
        ),
      ).toBe(false);

      const orgBDomainBindings = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${DOMAIN_BINDINGS_PATH}?pageSize=100`,
        { token: restrictedToken, selectedOrgId: orgBId },
      );
      expect(orgBDomainBindings.status()).toBe(200);
      expect(
        ((await readJsonSafe<{ items?: Array<{ id: string }> }>(orgBDomainBindings))?.items ?? []).some(
          (item) => item.id === orgAFixture?.domainBindingId,
        ),
      ).toBe(false);

      const orgBDomains = await apiRequestWithSelectedOrg(request, 'GET', ECOMMERCE_DOMAIN_MAPPINGS_PATH, {
        token: restrictedToken,
        selectedOrgId: orgBId,
      });
      expect(orgBDomains.status()).toBe(200);
      expect(
        ((await readJsonSafe<{ items?: Array<{ id: string }> }>(orgBDomains))?.items ?? []).some(
          (item) => item.id === orgAFixture?.domainMappingId,
        ),
      ).toBe(false);

      const orgBBrandingOk = await apiRequestWithSelectedOrg(request, 'PUT', STORE_BRANDING_PATH(orgBStoreId), {
        token: restrictedToken,
        selectedOrgId: orgBId,
        data: { primaryColor: '#224466' },
      });
      expect(orgBBrandingOk.status(), `Org B branding write should be 200 (${await orgBBrandingOk.text()})`).toBe(200);

      const orgBPreviewOk = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${STORE_PREVIEW_BRANDING_PATH(orgBStoreId)}?primaryColor=%23224466`,
        { token: restrictedToken, selectedOrgId: orgBId },
      );
      expect(orgBPreviewOk.status()).toBe(200);

      const crossOrgBranding = await apiRequestWithSelectedOrg(
        request,
        'PUT',
        STORE_BRANDING_PATH(orgAFixture.storeId),
        {
          token: restrictedToken,
          selectedOrgId: orgBId,
          data: { primaryColor: '#ff0000' },
        },
      );
      expect(crossOrgBranding.status(), 'Org B selected must 404 on Org A branding write').toBe(404);

      const crossOrgPreview = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${STORE_PREVIEW_BRANDING_PATH(orgAFixture.storeId)}?primaryColor=%23ff0000`,
        { token: restrictedToken, selectedOrgId: orgBId },
      );
      expect(crossOrgPreview.status(), 'Org B selected must 404 on Org A preview-branding').toBe(404);

      const crossOrgAssortment = await apiRequestWithSelectedOrg(
        request,
        'GET',
        ASSORTMENT_COUNT_PATH(orgAChannelBindingId),
        { token: restrictedToken, selectedOrgId: orgBId },
      );
      expect(crossOrgAssortment.status(), 'Org B selected must 404 on Org A assortment-count').toBe(404);

      // 6. Verify Org A store was completely untouched by every denied/forged/all-orgs attempt
      const finalStoreA = await readStoreRecord(request, adminToken, orgAFixture.storeId);
      expect(finalStoreA.name).toBe(originalStoreA.name);
      expect(finalStoreA.settings?.branding).toEqual({ primaryColor: '#112233' });
    } finally {
      if (orgBStoreId && orgBId) {
        await apiRequestWithSelectedOrg(request, 'DELETE', `${STORES_PATH}?id=${encodeURIComponent(orgBStoreId)}`, {
          token: superadminToken,
          selectedOrgId: orgBId,
        }).catch(() => undefined);
      }
      await deleteUserIfExists(request, superadminToken, restrictedUserId);
      await deleteRoleIfExists(request, superadminToken, restrictedRoleId);
      await deleteOrganizationIfExists(request, superadminToken, orgBId);
      await cleanupStorefrontFixture(request, adminToken, orgAFixture);
    }
  });
});
