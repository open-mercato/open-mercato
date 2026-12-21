import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth';
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures';
import {
  createProductFixture,
  createVariantFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures';
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures';

/**
 * TC-CAT-11670: catalog.pricing.view hides prices from roles that omit it.
 *
 * Self-contained: creates a product, variant, price kind (or reuses an existing
 * one), price rule, and narrow tenant-scoped roles/users via API, then deletes
 * every created fixture in `finally`.
 */
const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const PRICE_AMOUNT = '123.45';
const PRICE_CURRENCY = 'EUR';

async function loginUiWithCredentials(
  page: Page,
  email: string,
  password: string,
  locale: 'en' | 'pl',
): Promise<void> {
  await page.context().clearCookies();
  await acknowledgeGlobalNotices(page, BASE_URL);
  await page.context().addCookies([
    { name: 'locale', value: locale, url: BASE_URL, sameSite: 'Lax' },
  ]);
  await page.goto('/login', { waitUntil: 'domcontentloaded' });
  await page.locator('input[type="email"], input[name="email"]').first().fill(email);
  await page.locator('input[type="password"], input[name="password"]').first().fill(password);
  await page.locator('button[type="submit"]').first().click();
  await expect(page).toHaveURL(/\/backend/, { timeout: 30_000 });
}

async function capturePricingCheckpoint(page: Page, name: string): Promise<void> {
  await test.info().attach(name, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
}

test.describe('TC-CAT-11670: catalog.pricing.view permission', () => {
  test('hides prices in API and EN/PL UI for copywriter roles while keeping viewer and legacy manage roles working', async ({
    browser,
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin');
    const scope = getTokenContext(adminToken);
    const stamp = `${Date.now()}-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const password = `Pw!${randomUUID().replace(/-/g, '').slice(0, 12)}9a`;

    const copywriterEmail = `qa_copywriter_${stamp}@example.com`;
    const viewerEmail = `qa_price_viewer_${stamp}@example.com`;
    const legacyManagerEmail = `qa_price_mgr_${stamp}@example.com`;
    const productTitle = `QA Pricing Gate ${stamp}`;
    const productSku = `QA-PG-${stamp}`;
    const variantName = `QA Variant ${stamp}`;
    const variantSku = `QA-PGV-${stamp}`;

    const roleIds: string[] = [];
    const userIds: string[] = [];
    let productId: string | null = null;
    let priceId: string | null = null;
    let createdPriceKindId: string | null = null;

    try {
      const createKind = await apiRequest(request, 'POST', '/api/catalog/price-kinds', {
        token: adminToken,
        data: {
          code: `qa-pk-${stamp}`.replace(/_/g, '-'),
          title: `QA Kind ${stamp}`,
          displayMode: 'excluding-tax',
          currencyCode: PRICE_CURRENCY,
          isPromotion: false,
        },
      });
      expect(createKind.status()).toBe(201);
      createdPriceKindId = expectId((await readJsonSafe<{ id?: string }>(createKind))?.id, 'price kind id');
      const priceKindId = createdPriceKindId;

      productId = await createProductFixture(request, adminToken, { title: productTitle, sku: productSku });
      const variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: variantName,
        sku: variantSku,
        isDefault: true,
      });

      const createPrice = await apiRequest(request, 'POST', '/api/catalog/prices', {
        token: adminToken,
        data: {
          productId,
          variantId,
          priceKindId,
          currencyCode: PRICE_CURRENCY,
          unitPriceNet: Number(PRICE_AMOUNT),
          minQuantity: 1,
        },
      });
      expect(createPrice.status()).toBe(201);
      priceId = expectId((await readJsonSafe<{ id?: string }>(createPrice))?.id, 'price id');

      // Narrow tenant-scoped roles.
      const copywriterRoleId = await createRoleFixture(request, adminToken, {
        name: `qa_copywriter_${stamp}`,
        tenantId: scope.tenantId,
      });
      roleIds.push(copywriterRoleId);
      await setRoleAclFeatures(request, adminToken, {
        roleId: copywriterRoleId,
        features: ['catalog.products.view', 'catalog.products.manage', 'currencies.view', 'dictionaries.view'],
        organizations: [scope.organizationId],
      });

      const viewerRoleId = await createRoleFixture(request, adminToken, {
        name: `qa_price_viewer_${stamp}`,
        tenantId: scope.tenantId,
      });
      roleIds.push(viewerRoleId);
      await setRoleAclFeatures(request, adminToken, {
        roleId: viewerRoleId,
        features: ['catalog.products.view', 'catalog.pricing.view', 'currencies.view', 'dictionaries.view'],
        organizations: [scope.organizationId],
      });

      const legacyRoleId = await createRoleFixture(request, adminToken, {
        name: `qa_price_mgr_${stamp}`,
        tenantId: scope.tenantId,
      });
      roleIds.push(legacyRoleId);
      await setRoleAclFeatures(request, adminToken, {
        roleId: legacyRoleId,
        features: ['catalog.products.view', 'catalog.pricing.manage', 'currencies.view', 'dictionaries.view'],
        organizations: [scope.organizationId],
      });

      userIds.push(
        await createUserFixture(request, adminToken, {
          email: copywriterEmail,
          password,
          organizationId: scope.organizationId,
          roles: [`qa_copywriter_${stamp}`],
        }),
      );
      userIds.push(
        await createUserFixture(request, adminToken, {
          email: viewerEmail,
          password,
          organizationId: scope.organizationId,
          roles: [`qa_price_viewer_${stamp}`],
        }),
      );
      userIds.push(
        await createUserFixture(request, adminToken, {
          email: legacyManagerEmail,
          password,
          organizationId: scope.organizationId,
          roles: [`qa_price_mgr_${stamp}`],
        }),
      );

      const copywriterToken = await getAuthToken(request, copywriterEmail, password);
      const viewerToken = await getAuthToken(request, viewerEmail, password);
      const legacyToken = await getAuthToken(request, legacyManagerEmail, password);

      // --- API assertions ---
      const copywriterPrices = await apiRequest(
        request,
        'GET',
        `/api/catalog/prices?productId=${encodeURIComponent(productId)}&page=1&pageSize=20`,
        { token: copywriterToken },
      );
      expect(copywriterPrices.status(), 'copywriter cannot read GET /api/catalog/prices').toBe(403);

      const copywriterProducts = await apiRequest(
        request,
        'GET',
        `/api/catalog/products?id=${encodeURIComponent(productId)}&page=1&pageSize=10`,
        { token: copywriterToken },
      );
      expect(copywriterProducts.status()).toBe(200);
      const copywriterProductsBody = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(copywriterProducts);
      const copywriterProduct = copywriterProductsBody?.items?.find((item) => item.id === productId);
      expect(copywriterProduct, 'copywriter still sees the product').toBeTruthy();
      expect(copywriterProduct?.pricing).toBeNull();
      expect(copywriterProduct?.omnibus).toBeUndefined();

      const copywriterCsv = await apiRequest(
        request,
        'GET',
        `/api/catalog/products?id=${encodeURIComponent(productId)}&format=csv`,
        { token: copywriterToken },
      );
      expect(copywriterCsv.status()).toBe(200);
      expect(await copywriterCsv.text(), 'copywriter CSV export must not contain price amount').not.toContain(PRICE_AMOUNT);

      const viewerPrices = await apiRequest(
        request,
        'GET',
        `/api/catalog/prices?productId=${encodeURIComponent(productId)}&page=1&pageSize=20`,
        { token: viewerToken },
      );
      expect(viewerPrices.status(), 'price viewer can read GET /api/catalog/prices').toBe(200);
      const viewerPricesBody = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(viewerPrices);
      expect(viewerPricesBody?.items?.some((item) => item.id === priceId)).toBe(true);

      const viewerProducts = await apiRequest(
        request,
        'GET',
        `/api/catalog/products?id=${encodeURIComponent(productId)}&page=1&pageSize=10`,
        { token: viewerToken },
      );
      expect(viewerProducts.status()).toBe(200);
      const viewerProduct = (await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(viewerProducts))?.items?.find(
        (item) => item.id === productId,
      );
      expect(viewerProduct?.pricing).toBeTruthy();

      const viewerCsv = await apiRequest(
        request,
        'GET',
        `/api/catalog/products?id=${encodeURIComponent(productId)}&format=csv`,
        { token: viewerToken },
      );
      expect(viewerCsv.status()).toBe(200);
      expect(await viewerCsv.text(), 'price viewer CSV export should contain price amount').toContain(PRICE_AMOUNT);

      const viewerMutatePrice = await apiRequest(request, 'POST', '/api/catalog/prices', {
        token: viewerToken,
        data: {
          productId,
          variantId,
          priceKindId,
          currencyCode: PRICE_CURRENCY,
          unitPriceNet: '1.00',
          minQuantity: 1,
        },
      });
      expect(viewerMutatePrice.status(), 'price viewer cannot mutate prices').toBe(403);

      // Deprecated 0.12.x bridge: catalog.pricing.manage without explicit catalog.pricing.view
      const legacyPrices = await apiRequest(
        request,
        'GET',
        `/api/catalog/prices?productId=${encodeURIComponent(productId)}&page=1&pageSize=20`,
        { token: legacyToken },
      );
      expect(legacyPrices.status(), 'legacy catalog.pricing.manage bridge allows GET /api/catalog/prices').toBe(200);
      const legacyProducts = await apiRequest(
        request,
        'GET',
        `/api/catalog/products?id=${encodeURIComponent(productId)}&page=1&pageSize=10`,
        { token: legacyToken },
      );
      expect(legacyProducts.status()).toBe(200);
      const legacyProduct = (await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(legacyProducts))?.items?.find(
        (item) => item.id === productId,
      );
      expect(legacyProduct?.pricing, 'legacy bridge preserves pricing on GET /api/catalog/products').toBeTruthy();

      // --- UI assertions: EN and PL ---
      for (const locale of ['en', 'pl'] as const) {
        const priceHeader = locale === 'pl' ? 'Cena' : 'Price';
        const variantsPricesHeader = locale === 'pl' ? 'Ceny' : 'Prices';
        const priceHeaderPattern = new RegExp(`^${priceHeader}(?:\\s|$)`);
        const variantsPricesHeaderPattern = new RegExp(`^${variantsPricesHeader}(?:\\s|$)`);
        const priceRulesTitle = locale === 'pl' ? 'Reguły cenowe' : 'Price rules';

        // Copywriter (no catalog.pricing.view)
        const copyCtx = await browser.newContext();
        try {
          const page = await copyCtx.newPage();
          const priceApiCalls: string[] = [];
          const priceApiStatuses: number[] = [];
          page.on('request', (req) => {
            if (req.url().includes('/api/catalog/prices')) priceApiCalls.push(req.url());
          });
          page.on('response', (res) => {
            if (res.url().includes('/api/catalog/prices')) priceApiStatuses.push(res.status());
          });

          await loginUiWithCredentials(page, copywriterEmail, password, locale);
          const productsFeatureCheck = page.waitForResponse(
            (res) => res.url().includes('/api/auth/feature-check') && res.request().postData()?.includes('catalog.pricing.view') === true,
          );
          await page.goto(`/backend/catalog/products?search=${encodeURIComponent(productSku)}`, { waitUntil: 'domcontentloaded' });
          await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true', { timeout: 30_000 });
          const productsCheckBody = (await (await productsFeatureCheck).json()) as { granted?: string[]; ok?: boolean };
          expect(productsCheckBody.ok).toBe(false);
          expect(productsCheckBody.granted ?? []).not.toContain('catalog.pricing.view');
          await expect(page.getByText(productTitle)).toBeVisible({ timeout: 30_000 });
          await expect(page.getByRole('columnheader', { name: priceHeaderPattern })).toHaveCount(0);
          await expect(page.getByText(PRICE_AMOUNT)).toHaveCount(0);
          await capturePricingCheckpoint(page, `${locale}-copywriter-products`);

          const detailFeatureCheck = page.waitForResponse(
            (res) => res.url().includes('/api/auth/feature-check') && res.request().postData()?.includes('catalog.pricing.view') === true,
          );
          await page.goto(`/backend/catalog/products/${productId}`, { waitUntil: 'domcontentloaded' });
          await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true', { timeout: 30_000 });
          const detailCheckBody = (await (await detailFeatureCheck).json()) as { granted?: string[] };
          expect(detailCheckBody.granted ?? []).not.toContain('catalog.pricing.view');
          await expect(page.getByText(variantName)).toBeVisible({ timeout: 30_000 });
          await expect(page.getByRole('columnheader', { name: variantsPricesHeaderPattern })).toHaveCount(0);
          await expect(page.getByText(PRICE_AMOUNT)).toHaveCount(0);
          expect(priceApiCalls, `copywriter UI (${locale}) must not call /api/catalog/prices`).toEqual([]);
          await capturePricingCheckpoint(page, `${locale}-copywriter-product-detail`);

          await page.goto('/backend/catalog/prices', { waitUntil: 'domcontentloaded' });
          await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true', { timeout: 30_000 });
          await expect(page.locator('main')).toBeVisible({ timeout: 30_000 });
          await expect(page.getByRole('heading', { name: priceRulesTitle })).toHaveCount(0);
          await expect(page.getByText(PRICE_AMOUNT)).toHaveCount(0);
          expect(priceApiStatuses.filter((status) => status === 200)).toEqual([]);
          await capturePricingCheckpoint(page, `${locale}-copywriter-prices`);
        } finally {
          await copyCtx.close();
        }

        // Price viewer (with catalog.pricing.view)
        const viewerCtx = await browser.newContext();
        try {
          const page = await viewerCtx.newPage();
          await loginUiWithCredentials(page, viewerEmail, password, locale);
          await page.goto(`/backend/catalog/products?search=${encodeURIComponent(productSku)}`, { waitUntil: 'domcontentloaded' });
          await expect(page.getByText(productTitle)).toBeVisible({ timeout: 30_000 });
          await expect(page.getByRole('columnheader', { name: priceHeaderPattern })).toBeVisible({ timeout: 15_000 });
          await expect(page.getByText(new RegExp(PRICE_AMOUNT.replace('.', '\\.')))).toBeVisible();
          await capturePricingCheckpoint(page, `${locale}-viewer-products`);

          await page.goto(`/backend/catalog/products/${productId}`, { waitUntil: 'domcontentloaded' });
          await expect(page.getByText(variantName)).toBeVisible({ timeout: 30_000 });
          await expect(page.getByRole('columnheader', { name: variantsPricesHeaderPattern })).toBeVisible({ timeout: 15_000 });
          await expect(page.getByText(new RegExp(PRICE_AMOUNT.replace('.', '\\.')))).toBeVisible();
          await capturePricingCheckpoint(page, `${locale}-viewer-product-detail`);

          await page.goto('/backend/catalog/prices', { waitUntil: 'domcontentloaded' });
          await expect(page.getByRole('heading', { name: priceRulesTitle })).toBeVisible({ timeout: 30_000 });
          await expect(page.getByText(new RegExp(PRICE_AMOUNT.replace('.', '\\.')))).toBeVisible();
          await capturePricingCheckpoint(page, `${locale}-viewer-prices`);
        } finally {
          await viewerCtx.close();
        }
      }
    } finally {
      await deleteGeneralEntityIfExists(request, adminToken, '/api/catalog/prices', priceId);
      await deleteCatalogProductIfExists(request, adminToken, productId);
      await deleteGeneralEntityIfExists(request, adminToken, '/api/catalog/price-kinds', createdPriceKindId);
      for (const userId of userIds) await deleteUserIfExists(request, adminToken, userId);
      for (const roleId of roleIds) await deleteRoleIfExists(request, adminToken, roleId);
    }
  });
});
