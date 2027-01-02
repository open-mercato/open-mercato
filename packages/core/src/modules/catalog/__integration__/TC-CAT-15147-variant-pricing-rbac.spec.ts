import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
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
 * TC-CAT-15147: Variant edit/create pages gate the Prices section & writes on
 * catalog.pricing.view and catalog.pricing.manage.
 *
 * Self-contained: creates product, variant, price kind, price, and narrow
 * tenant-scoped roles/users via API, and cleans up every fixture in `finally`.
 */
const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const PRICE_AMOUNT = '123.45';
const PRICE_CURRENCY = 'EUR';

async function loginUiWithCredentials(
  page: Page,
  email: string,
  password: string,
): Promise<void> {
  await page.context().clearCookies();
  await acknowledgeGlobalNotices(page, BASE_URL);
  await page.context().addCookies([
    { name: 'locale', value: 'en', url: BASE_URL, sameSite: 'Lax' },
  ]);
  await page.goto('/login', { waitUntil: 'networkidle' });
  await page.locator('input[type="email"], input[name="email"]').first().fill(email);
  await page.locator('input[type="password"], input[name="password"]').first().fill(password);
  await page.locator('button[type="submit"]').first().click();
  await expect(page).toHaveURL(/\/backend/, { timeout: 15_000 });
}

async function setupVariantPricingScenario(
  request: APIRequestContext,
  adminToken: string,
  rolePrefix: string,
  features: string[],
) {
  const scope = getTokenContext(adminToken);
  const stamp = `${Date.now()}-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
  const password = `Pw!${randomUUID().replace(/-/g, '').slice(0, 12)}9a`;
  const email = `qa_${rolePrefix}_${stamp}@example.com`;
  const roleName = `qa_${rolePrefix}_${stamp}`;
  const priceKindTitle = `QA Retail ${stamp}`;

  let priceKindId: string | null = null;
  let productId: string | null = null;
  let priceId: string | null = null;
  let roleId: string | null = null;
  let userId: string | null = null;

  try {
    const createKind = await apiRequest(request, 'POST', '/api/catalog/price-kinds', {
      token: adminToken,
      data: {
        code: `qa-pk-${stamp}`.replace(/_/g, '-'),
        title: priceKindTitle,
        displayMode: 'excluding-tax',
        currencyCode: PRICE_CURRENCY,
        isPromotion: false,
      },
    });
    expect(createKind.status()).toBe(201);
    priceKindId = expectId((await readJsonSafe<{ id?: string }>(createKind))?.id, 'price kind id');

    productId = await createProductFixture(request, adminToken, {
      title: `QA Variant RBAC ${stamp}`,
      sku: `QA-VRB-${stamp}`,
    });
    const variantId = await createVariantFixture(request, adminToken, {
      productId,
      name: `QA Variant ${stamp}`,
      sku: `QA-VRBV-${stamp}`,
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

    roleId = await createRoleFixture(request, adminToken, {
      name: roleName,
      tenantId: scope.tenantId,
    });
    await setRoleAclFeatures(request, adminToken, {
      roleId,
      features,
      organizations: [scope.organizationId],
    });

    userId = await createUserFixture(request, adminToken, {
      email,
      password,
      organizationId: scope.organizationId,
      roles: [roleName],
    });

    return {
      stamp,
      email,
      password,
      priceKindId,
      priceKindTitle,
      productId,
      variantId,
      priceId,
      roleId,
      userId,
    };
  } catch (err) {
    await deleteGeneralEntityIfExists(request, adminToken, '/api/catalog/prices', priceId);
    await deleteCatalogProductIfExists(request, adminToken, productId);
    await deleteGeneralEntityIfExists(request, adminToken, '/api/catalog/price-kinds', priceKindId);
    await deleteUserIfExists(request, adminToken, userId);
    await deleteRoleIfExists(request, adminToken, roleId);
    throw err;
  }
}

async function cleanupVariantPricingScenario(
  request: APIRequestContext,
  adminToken: string,
  fixture: {
    priceId: string | null;
    productId: string | null;
    priceKindId: string | null;
    userId: string | null;
    roleId: string | null;
  } | null,
) {
  if (!fixture) return;
  await deleteGeneralEntityIfExists(request, adminToken, '/api/catalog/prices', fixture.priceId);
  await deleteCatalogProductIfExists(request, adminToken, fixture.productId);
  await deleteGeneralEntityIfExists(request, adminToken, '/api/catalog/price-kinds', fixture.priceKindId);
  await deleteUserIfExists(request, adminToken, fixture.userId);
  await deleteRoleIfExists(request, adminToken, fixture.roleId);
}

test.describe('TC-CAT-15147: Catalog variant pricing RBAC', () => {
  test('hides Prices on variant edit/create and saves variant without price calls when user lacks pricing permissions', async ({
    browser,
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin');
    const fixture = await setupVariantPricingScenario(request, adminToken, 'var_nopr', [
      'catalog.products.view',
      'catalog.products.manage',
      'catalog.variants.manage',
      'currencies.view',
      'dictionaries.view',
    ]);

    const ctx = await browser.newContext();
    try {
      const page = await ctx.newPage();
      const priceCalls: string[] = [];
      const priceKindCalls: string[] = [];
      page.on('request', (req) => {
        if (req.url().includes('/api/catalog/prices')) priceCalls.push(`${req.method()} ${req.url()}`);
        if (req.url().includes('/api/catalog/price-kinds')) priceKindCalls.push(`${req.method()} ${req.url()}`);
      });

      await loginUiWithCredentials(page, fixture.email, fixture.password);
      await page.goto(`/backend/catalog/products/${fixture.productId}/variants/${fixture.variantId}`, {
        waitUntil: 'domcontentloaded',
      });

      const nameInput = page.getByPlaceholder('e.g., Blue / Small');
      await expect(nameInput).toHaveValue(`QA Variant ${fixture.stamp}`, { timeout: 15_000 });
      await expect(page.getByText(/^Prices$/)).toHaveCount(0);
      await expect(page.getByText('Populate list prices per price kind.')).toHaveCount(0);
      await expect(page.getByText('You can view prices, but you do not have permission to change them.')).toHaveCount(0);
      await expect(page.getByLabel(fixture.priceKindTitle)).toHaveCount(0);
      await expect(page.getByText(PRICE_AMOUNT)).toHaveCount(0);
      expect(priceCalls).toEqual([]);
      expect(priceKindCalls).toEqual([]);

      const renamed = `QA Variant Renamed ${fixture.stamp}`;
      await nameInput.fill(renamed);
      await page.getByRole('button', { name: 'Save changes' }).first().click();
      await expect(page).toHaveURL(new RegExp(`/backend/catalog/products/${fixture.productId}(?:#variants)?$`), {
        timeout: 15_000,
      });

      expect(priceCalls).toEqual([]);

      // Verify variant updated and existing price remains untouched.
      const variantRes = await apiRequest(
        request,
        'GET',
        `/api/catalog/variants?id=${encodeURIComponent(fixture.variantId)}&page=1&pageSize=1`,
        { token: adminToken },
      );
      expect(variantRes.status()).toBe(200);
      const variantBody = await readJsonSafe<{ items?: Array<{ name?: string }> }>(variantRes);
      expect(variantBody?.items?.[0]?.name).toBe(renamed);

      const pricesRes = await apiRequest(
        request,
        'GET',
        `/api/catalog/prices?variantId=${encodeURIComponent(fixture.variantId)}&page=1&pageSize=10`,
        { token: adminToken },
      );
      expect(pricesRes.status()).toBe(200);
      const pricesBody = await readJsonSafe<{ items?: Array<{ id?: string; unit_price_net?: string }> }>(pricesRes);
      expect(Number(pricesBody?.items?.[0]?.unit_price_net)).toBeCloseTo(Number(PRICE_AMOUNT), 2);

      // Variant create page also hides Prices and creates variant cleanly.
      priceKindCalls.length = 0;
      await page.goto(`/backend/catalog/products/${fixture.productId}/variants/create`, {
        waitUntil: 'domcontentloaded',
      });
      const createNameInput = page.getByPlaceholder('e.g., Blue / Small');
      await expect(createNameInput).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText(/^Prices$/)).toHaveCount(0);
      await expect(page.getByText('Populate list prices per price kind.')).toHaveCount(0);
      expect(priceKindCalls).toEqual([]);
      await createNameInput.fill(`QA Variant Created ${fixture.stamp}`);
      await page.getByRole('button', { name: 'Create variant' }).first().click();
      await expect(page).toHaveURL(new RegExp(`/backend/catalog/products/${fixture.productId}(?:#variants)?$`), {
        timeout: 15_000,
      });
      expect(priceCalls).toEqual([]);
    } finally {
      await ctx.close();
      await cleanupVariantPricingScenario(request, adminToken, fixture);
    }
  });

  test('renders read-only Prices and saves variant without price writes for catalog.pricing.view-only user', async ({
    browser,
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin');
    const fixture = await setupVariantPricingScenario(request, adminToken, 'var_viewpr', [
      'catalog.products.view',
      'catalog.products.manage',
      'catalog.variants.manage',
      'catalog.pricing.view',
      'currencies.view',
      'dictionaries.view',
    ]);

    const ctx = await browser.newContext();
    try {
      const page = await ctx.newPage();
      const priceWriteCalls: string[] = [];
      page.on('request', (req) => {
        if (req.url().includes('/api/catalog/prices') && req.method() !== 'GET') {
          priceWriteCalls.push(`${req.method()} ${req.url()}`);
        }
      });

      await loginUiWithCredentials(page, fixture.email, fixture.password);
      await page.goto(`/backend/catalog/products/${fixture.productId}/variants/${fixture.variantId}`, {
        waitUntil: 'domcontentloaded',
      });

      const nameInput = page.getByPlaceholder('e.g., Blue / Small');
      await expect(nameInput).toHaveValue(`QA Variant ${fixture.stamp}`, { timeout: 15_000 });
      await expect(
        page.getByText('You can view prices, but you do not have permission to change them.'),
      ).toBeVisible();
      const priceInput = page.getByLabel(fixture.priceKindTitle);
      await expect(priceInput).toHaveValue(PRICE_AMOUNT);
      await expect(priceInput).toBeDisabled();

      const renamed = `QA Variant Viewer Edit ${fixture.stamp}`;
      await nameInput.fill(renamed);
      await page.getByRole('button', { name: 'Save changes' }).first().click();
      await expect(page).toHaveURL(new RegExp(`/backend/catalog/products/${fixture.productId}(?:#variants)?$`), {
        timeout: 15_000,
      });

      expect(priceWriteCalls).toEqual([]);

      const variantRes = await apiRequest(
        request,
        'GET',
        `/api/catalog/variants?id=${encodeURIComponent(fixture.variantId)}&page=1&pageSize=1`,
        { token: adminToken },
      );
      expect(variantRes.status()).toBe(200);
      const variantBody = await readJsonSafe<{ items?: Array<{ name?: string }> }>(variantRes);
      expect(variantBody?.items?.[0]?.name).toBe(renamed);

      const pricesRes = await apiRequest(
        request,
        'GET',
        `/api/catalog/prices?variantId=${encodeURIComponent(fixture.variantId)}&page=1&pageSize=10`,
        { token: adminToken },
      );
      const pricesBody = await readJsonSafe<{ items?: Array<{ unit_price_net?: string }> }>(pricesRes);
      expect(Number(pricesBody?.items?.[0]?.unit_price_net)).toBeCloseTo(Number(PRICE_AMOUNT), 2);
    } finally {
      await ctx.close();
      await cleanupVariantPricingScenario(request, adminToken, fixture);
    }
  });

  test('preserves editable Prices and persists price updates for user with catalog.pricing.manage', async ({
    browser,
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin');
    const fixture = await setupVariantPricingScenario(request, adminToken, 'var_mgrpr', [
      'catalog.products.view',
      'catalog.products.manage',
      'catalog.variants.manage',
      'catalog.pricing.view',
      'catalog.pricing.manage',
      'currencies.view',
      'dictionaries.view',
    ]);

    const ctx = await browser.newContext();
    try {
      const page = await ctx.newPage();
      await loginUiWithCredentials(page, fixture.email, fixture.password);
      await page.goto(`/backend/catalog/products/${fixture.productId}/variants/${fixture.variantId}`, {
        waitUntil: 'domcontentloaded',
      });

      const priceInput = page.getByLabel(fixture.priceKindTitle);
      await expect(priceInput).toHaveValue(PRICE_AMOUNT, { timeout: 15_000 });
      await expect(priceInput).toBeEnabled();

      await priceInput.fill('199.50');
      await page.getByRole('button', { name: 'Save changes' }).first().click();
      await expect(page).toHaveURL(new RegExp(`/backend/catalog/products/${fixture.productId}(?:#variants)?$`), {
        timeout: 15_000,
      });

      const pricesRes = await apiRequest(
        request,
        'GET',
        `/api/catalog/prices?variantId=${encodeURIComponent(fixture.variantId)}&page=1&pageSize=10`,
        { token: adminToken },
      );
      expect(pricesRes.status()).toBe(200);
      const pricesBody = await readJsonSafe<{ items?: Array<{ unit_price_net?: string }> }>(pricesRes);
      expect(Number(pricesBody?.items?.[0]?.unit_price_net)).toBeCloseTo(199.5, 2);
    } finally {
      await ctx.close();
      await cleanupVariantPricingScenario(request, adminToken, fixture);
    }
  });
});
