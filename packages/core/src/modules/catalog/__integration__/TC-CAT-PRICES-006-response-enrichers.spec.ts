import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures';
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures';

export const integrationMeta = { dependsOnModules: ['catalog', 'example'] };

/**
 * TC-CAT-PRICES-006: The prices list runs registered response enrichers.
 *
 * `GET /api/catalog/prices` opts in to enrichers for
 * `catalog:catalog_product_price`. The example module registers
 * `example.catalog-price-window`, which requires `example.view` and adds
 * `_example.hasValidityWindow`.
 *
 * - A caller with `example.view` gets the namespaced field and the enricher id
 *   in `_meta.enrichedBy`.
 * - A caller with only `catalog.products.view` gets the same core price
 *   fields, without `_example` and without the enricher in `_meta`.
 *
 * Self-contained: creates its own price kind, product, two prices, role and
 * user, and deletes them in `finally`.
 */
const PRICES_PATH = '/api/catalog/prices';
const PRICE_KINDS_PATH = '/api/catalog/price-kinds';
const PRODUCTS_PATH = '/api/catalog/products';
const ENRICHER_ID = 'example.catalog-price-window';

type PriceRow = Record<string, unknown> & { id?: string; _example?: { hasValidityWindow?: boolean } };
type PriceList = { items?: PriceRow[]; _meta?: { enrichedBy?: string[] } };

async function createEntity(
  request: APIRequestContext,
  token: string,
  path: string,
  data: Record<string, unknown>,
): Promise<string> {
  const response = await apiRequest(request, 'POST', path, { token, data });
  expect(response.status(), `POST ${path} should return 201`).toBe(201);
  return expectId((await readJsonSafe<{ id?: string }>(response))?.id, `POST ${path} should return an id`);
}

async function listPrices(
  request: APIRequestContext,
  token: string,
  productId: string,
): Promise<PriceList> {
  // A unique nonce keeps each caller off a list-cache entry written for another caller.
  const response = await apiRequest(
    request,
    'GET',
    `${PRICES_PATH}?productId=${encodeURIComponent(productId)}&page=1&pageSize=100&_qa=${randomUUID()}`,
    { token },
  );
  expect(response.status(), 'prices should be readable').toBe(200);
  return (await readJsonSafe<PriceList>(response)) ?? {};
}

function byId(list: PriceList, id: string): PriceRow {
  const row = (list.items ?? []).find((item) => item.id === id);
  expect(row, `price ${id} should be listed`).toBeTruthy();
  return row as PriceRow;
}

// Enrichers add `_`-prefixed namespaces (for example `_integrations` from the
// external-id enricher, which has its own feature). Compare the core fields only.
function coreFields(row: PriceRow): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).filter(([key]) => !key.startsWith('_')));
}

test.describe('TC-CAT-PRICES-006: catalog prices list runs response enrichers', () => {
  test('adds the namespaced field for callers with the enricher feature and leaves the payload unchanged for others', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin');
    const superadminToken = await getAuthToken(request, 'superadmin');
    const { tenantId, organizationId } = getTokenScope(adminToken);
    const stamp = `${Date.now()}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const password = `Qa-${randomUUID()}`;
    let priceKindId: string | null = null;
    let productId: string | null = null;
    let windowPriceId: string | null = null;
    let openPriceId: string | null = null;
    let roleId: string | null = null;
    let userId: string | null = null;

    try {
      priceKindId = await createEntity(request, adminToken, PRICE_KINDS_PATH, {
        code: `qa-cat-prices-006-${stamp}`,
        title: `QA Prices 006 ${stamp}`,
        displayMode: 'including-tax',
        currencyCode: 'USD',
        isPromotion: false,
      });
      productId = await createEntity(request, adminToken, PRODUCTS_PATH, {
        title: `QA Prices 006 ${stamp}`,
        sku: `QA-PRICES-006-${stamp}`,
        description:
          'Long enough description for SEO checks in QA automation flows. This text keeps the create validation satisfied.',
      });
      windowPriceId = await createEntity(request, adminToken, PRICES_PATH, {
        productId,
        priceKindId,
        currencyCode: 'USD',
        unitPriceGross: 25,
        startsAt: '2031-06-01T00:00:00.000Z',
        endsAt: '2031-09-01T00:00:00.000Z',
      });
      openPriceId = await createEntity(request, adminToken, PRICES_PATH, {
        productId,
        priceKindId,
        currencyCode: 'USD',
        unitPriceGross: 30,
        minQuantity: 5,
      });

      roleId = await createRoleFixture(request, superadminToken, {
        name: `qa-cat-prices-006-${stamp}`,
        tenantId,
      });
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['catalog.products.view'],
      });
      const email = `qa-cat-prices-006-${stamp}@example.com`;
      userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId,
        roles: [roleId],
        name: 'QA TC-CAT-PRICES-006 Viewer',
      });
      const viewerToken = await getAuthToken(request, email, password);

      const enriched = await listPrices(request, adminToken, productId);
      expect(enriched._meta?.enrichedBy ?? [], 'the enricher should run for a caller with example.view').toContain(ENRICHER_ID);
      expect(byId(enriched, windowPriceId)._example).toEqual({ hasValidityWindow: true });
      expect(byId(enriched, openPriceId)._example).toEqual({ hasValidityWindow: false });

      const plain = await listPrices(request, viewerToken, productId);
      expect(plain._meta?.enrichedBy ?? [], 'the enricher must not run without example.view').not.toContain(ENRICHER_ID);
      for (const id of [windowPriceId, openPriceId]) {
        const plainRow = byId(plain, id);
        expect(plainRow._example, 'no namespaced field without example.view').toBeUndefined();
        expect(coreFields(plainRow), 'core price fields are the same for both callers').toEqual(coreFields(byId(enriched, id)));
      }
    } finally {
      await deleteUserIfExists(request, superadminToken, userId);
      await deleteRoleIfExists(request, superadminToken, roleId);
      await deleteGeneralEntityIfExists(request, adminToken, PRICES_PATH, windowPriceId);
      await deleteGeneralEntityIfExists(request, adminToken, PRICES_PATH, openPriceId);
      await deleteGeneralEntityIfExists(request, adminToken, PRODUCTS_PATH, productId);
      await deleteGeneralEntityIfExists(request, adminToken, PRICE_KINDS_PATH, priceKindId);
    }
  });
});
