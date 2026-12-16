import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { login } from '@open-mercato/core/helpers/integration/auth';
import {
  createProductFixture,
  createVariantFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures';
import {
  createCompanyFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures';

export const integrationMeta = {
  description: 'LineItemDialog preselects buyer contract price, updates tiers, preserves manual/saved prices, and formats Polish decimals',
  dependsOnModules: ['sales', 'catalog', 'customers'],
};

async function createPriceKind(
  request: APIRequestContext,
  token: string,
  input: { code: string; title: string; displayMode: 'excluding-tax' | 'including-tax' },
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/catalog/price-kinds', {
    token,
    data: { ...input, isActive: true },
  });
  const body = await readJsonSafe<{ id?: string }>(response);
  expect(response.status(), `POST /api/catalog/price-kinds failed: ${JSON.stringify(body)}`).toBe(201);
  return expectId(body?.id, 'price kind id');
}

async function createCatalogPrice(
  request: APIRequestContext,
  token: string,
  data: Record<string, unknown>,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/catalog/prices', { token, data });
  const body = await readJsonSafe<{ id?: string }>(response);
  expect(response.status(), `POST /api/catalog/prices failed: ${JSON.stringify(body)}`).toBe(201);
  return expectId(body?.id, 'catalog price id');
}

async function selectProductInDialog(page: Page, sku: string, title: string, searchPlaceholder: string) {
  const dialog = page.getByRole('dialog').last();
  const productSearch = dialog.getByPlaceholder(searchPlaceholder);
  await expect(productSearch).toBeVisible();
  await productSearch.fill(sku);
  const option = dialog.getByRole('option', { name: new RegExp(title) }).first();
  await expect(option).toBeVisible();
  await option.click();
}

async function createBuyerPriceFixtures(request: APIRequestContext, token: string, suffix: string) {
  const productTitle = `QA Desk BP ${suffix}`;
  const productSku = `QA-DESK-BP-${suffix}`;
  const netKindId = await createPriceKind(request, token, {
    code: `qa_bpui_net_${suffix}`,
    title: `QA BPUI Net ${suffix}`,
    displayMode: 'excluding-tax',
  });
  const grossKindId = await createPriceKind(request, token, {
    code: `qa_bpui_gross_${suffix}`,
    title: `QA BPUI Gross ${suffix}`,
    displayMode: 'including-tax',
  });
  const productId = await createProductFixture(request, token, {
    title: productTitle,
    sku: productSku,
  });
  await createVariantFixture(request, token, {
    productId,
    name: 'Oak',
    sku: `QA-DESK-OAK-${suffix}`,
    isDefault: true,
  });
  const companyId = await createCompanyFixture(request, token, `QA Acme BPUI ${suffix}`);
  const priceIds = [
    await createCatalogPrice(request, token, {
      productId,
      priceKindId: grossKindId,
      currencyCode: 'USD',
      minQuantity: 1,
      unitPriceGross: 123,
      unitPriceNet: 100,
      taxRate: 23,
    }),
    await createCatalogPrice(request, token, {
      productId,
      priceKindId: netKindId,
      currencyCode: 'USD',
      minQuantity: 1,
      unitPriceNet: 85.5,
      unitPriceGross: 105.17,
      taxRate: 23,
      customerId: companyId,
    }),
    await createCatalogPrice(request, token, {
      productId,
      priceKindId: netKindId,
      currencyCode: 'USD',
      minQuantity: 50,
      unitPriceNet: 79,
      unitPriceGross: 97.17,
      taxRate: 23,
      customerId: companyId,
    }),
  ];
  return { netKindId, grossKindId, productId, companyId, priceIds, productTitle, productSku };
}

/**
 * TC-SALES-BUYER-PRICE-002: End-to-end UI verification of customer catalog price preselection
 * in LineItemDialog across quote lines, tier changes, manual overrides, saved lines,
 * no-customer documents, and Polish locale decimal formatting (#12375).
 */
test.describe('TC-SALES-BUYER-PRICE-002: Sales line dialog buyer price preselection UI', () => {
  test('preselects customer price, switches tiers, and preserves saved + manual prices on a quote', async ({ page, request }) => {
    test.setTimeout(45_000);
    const token = await getAuthToken(request, 'admin');
    const suffix = randomUUID().slice(0, 8);
    let fixtures: Awaited<ReturnType<typeof createBuyerPriceFixtures>> | null = null;
    let quoteWithCustomerId: string | null = null;

    try {
      fixtures = await createBuyerPriceFixtures(request, token, suffix);
      const quoteRes = await apiRequest(request, 'POST', '/api/sales/quotes', {
        token,
        retryTransport: false,
        data: {
          quoteNumber: `QA-BPUI-Q1-${suffix}`,
          currencyCode: 'USD',
          customerEntityId: fixtures.companyId,
        },
      });
      expect(quoteRes.status()).toBe(201);
      const quoteBody = await readJsonSafe<{ id?: string; quoteId?: string }>(quoteRes);
      quoteWithCustomerId = expectId(quoteBody?.id ?? quoteBody?.quoteId, 'quoteWithCustomerId');

      await login(page, 'admin');
      await page.request.get(`/api/auth/locale?locale=en&redirect=/backend/sales/quotes/${quoteWithCustomerId}`, {
        maxRedirects: 0,
      });

      await page.goto(`/backend/sales/quotes/${quoteWithCustomerId}`);
      await page.getByRole('button', { name: /^Items$/i }).click();
      await page.getByRole('button', { name: /Add item/i }).first().click();

      const dialog = page.getByRole('dialog').last();
      await expect(dialog).toBeVisible();
      await selectProductInDialog(page, fixtures.productSku, fixtures.productTitle, 'Search product');

      const unitPriceInput = dialog.getByPlaceholder('0.00');
      const quantityInput = dialog.getByRole('textbox', { name: 'Quantity', exact: true });

      await expect(unitPriceInput).toHaveValue('85.5');
      await expect(dialog.getByText('Price for this customer')).toBeVisible();

      await quantityInput.fill('50');
      await expect(unitPriceInput).toHaveValue('79');

      await quantityInput.fill('49');
      await expect(unitPriceInput).toHaveValue('85.5');

      await dialog.getByRole('button', { name: /Add item/i }).click();
      await expect(dialog).toBeHidden();

      const linesRes = await apiRequest(
        request,
        'GET',
        `/api/sales/quote-lines?quoteId=${encodeURIComponent(quoteWithCustomerId)}&page=1&pageSize=20`,
        { token },
      );
      expect(linesRes.status()).toBe(200);
      const linesBody = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(linesRes);
      expect(linesBody?.items?.length).toBe(1);
      expect(Number(linesBody?.items?.[0]?.unit_price_net ?? linesBody?.items?.[0]?.unitPriceNet)).toBeCloseTo(85.5, 2);
      expect(Number(linesBody?.items?.[0]?.quantity)).toBe(49);

      // Reopen saved line -> change quantity to 50 -> saved price 85.5 is NOT overwritten
      await page.getByRole('row', { name: new RegExp(fixtures.productTitle, 'i') }).first().click();
      const editDialog = page.getByRole('dialog').last();
      await expect(editDialog).toBeVisible();
      await expect(editDialog.getByPlaceholder('0.00')).toHaveValue('85.5');
      await editDialog.getByRole('textbox', { name: 'Quantity', exact: true }).fill('50');
      await expect(editDialog.getByPlaceholder('0.00')).toHaveValue('85.5');
      await page.keyboard.press('Escape');
      await expect(editDialog).toBeHidden();

      // Manual override protection: type 80 -> change quantity to 50 -> stays 80
      await page.getByRole('button', { name: /Add item/i }).first().click();
      const manualDialog = page.getByRole('dialog').last();
      await expect(manualDialog).toBeVisible();
      await selectProductInDialog(page, fixtures.productSku, fixtures.productTitle, 'Search product');
      await expect(manualDialog.getByPlaceholder('0.00')).toHaveValue('85.5');
      await manualDialog.getByPlaceholder('0.00').fill('80');
      await manualDialog.getByRole('textbox', { name: 'Quantity', exact: true }).fill('50');
      await expect(manualDialog.getByPlaceholder('0.00')).toHaveValue('80');
      await page.keyboard.press('Escape');
      await expect(manualDialog).toBeHidden();
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteWithCustomerId);
      if (fixtures) {
        for (const id of fixtures.priceIds) {
          await deleteEntityIfExists(request, token, '/api/catalog/prices', id);
        }
        await deleteEntityIfExists(request, token, '/api/customers/companies', fixtures.companyId);
        await deleteCatalogProductIfExists(request, token, fixtures.productId);
        await deleteEntityIfExists(request, token, '/api/catalog/price-kinds', fixtures.grossKindId);
        await deleteEntityIfExists(request, token, '/api/catalog/price-kinds', fixtures.netKindId);
      }
    }
  });

  test('leaves price empty without a customer and formats Polish decimal comma with localized badge', async ({ page, request }) => {
    test.setTimeout(45_000);
    const token = await getAuthToken(request, 'admin');
    const suffix = randomUUID().slice(0, 8);
    let fixtures: Awaited<ReturnType<typeof createBuyerPriceFixtures>> | null = null;
    let quoteWithCustomerId: string | null = null;
    let quoteWithoutCustomerId: string | null = null;

    try {
      fixtures = await createBuyerPriceFixtures(request, token, suffix);
      const q1Res = await apiRequest(request, 'POST', '/api/sales/quotes', {
        token,
        retryTransport: false,
        data: {
          quoteNumber: `QA-BPUI-PL-${suffix}`,
          currencyCode: 'USD',
          customerEntityId: fixtures.companyId,
        },
      });
      expect(q1Res.status()).toBe(201);
      const q1Body = await readJsonSafe<{ id?: string; quoteId?: string }>(q1Res);
      quoteWithCustomerId = expectId(q1Body?.id ?? q1Body?.quoteId, 'quoteWithCustomerId');

      const q2Res = await apiRequest(request, 'POST', '/api/sales/quotes', {
        token,
        retryTransport: false,
        data: {
          quoteNumber: `QA-BPUI-NC-${suffix}`,
          currencyCode: 'USD',
        },
      });
      expect(q2Res.status()).toBe(201);
      const q2Body = await readJsonSafe<{ id?: string; quoteId?: string }>(q2Res);
      quoteWithoutCustomerId = expectId(q2Body?.id ?? q2Body?.quoteId, 'quoteWithoutCustomerId');

      await login(page, 'admin');
      await page.request.get(`/api/auth/locale?locale=en&redirect=/backend/sales/quotes/${quoteWithoutCustomerId}`, {
        maxRedirects: 0,
      });

      // Document without customer: price stays empty and no customer badge appears
      await page.goto(`/backend/sales/quotes/${quoteWithoutCustomerId}`);
      await page.getByRole('button', { name: /^Items$/i }).click();
      await page.getByRole('button', { name: /Add item/i }).first().click();
      const noCustomerDialog = page.getByRole('dialog').last();
      await expect(noCustomerDialog).toBeVisible();
      await selectProductInDialog(page, fixtures.productSku, fixtures.productTitle, 'Search product');
      await expect(noCustomerDialog.getByPlaceholder('0.00')).toHaveValue('');
      await expect(noCustomerDialog.getByText('Price for this customer')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(noCustomerDialog).toBeHidden();

      // Polish locale: decimal comma formatting (85,5) + localized badge ("Cena dla tego klienta")
      await page.request.get(`/api/auth/locale?locale=pl&redirect=/backend/sales/quotes/${quoteWithCustomerId}`, {
        maxRedirects: 0,
      });
      await page.goto(`/backend/sales/quotes/${quoteWithCustomerId}`);
      await page.getByRole('button', { name: /^Pozycje$/i }).click();
      await page.getByRole('button', { name: /Dodaj pozycję/i }).first().click();
      const plDialog = page.getByRole('dialog').last();
      await expect(plDialog).toBeVisible();
      await selectProductInDialog(page, fixtures.productSku, fixtures.productTitle, 'Szukaj produktu');
      await expect(plDialog.getByPlaceholder('0.00')).toHaveValue('85,5');
      await expect(plDialog.getByText('Cena dla tego klienta')).toBeVisible();
      await plDialog.getByRole('button', { name: /Dodaj pozycję/i }).click();
      await expect(plDialog).toBeHidden();

      const linesAfterPlRes = await apiRequest(
        request,
        'GET',
        `/api/sales/quote-lines?quoteId=${encodeURIComponent(quoteWithCustomerId)}&page=1&pageSize=20`,
        { token },
      );
      const linesAfterPlBody = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(linesAfterPlRes);
      expect(linesAfterPlBody?.items?.length).toBe(1);
      expect(Number(linesAfterPlBody?.items?.[0]?.unit_price_net ?? linesAfterPlBody?.items?.[0]?.unitPriceNet)).toBeCloseTo(85.5, 2);
    } finally {
      await page.request.get('/api/auth/locale?locale=en&redirect=/backend', { maxRedirects: 0 }).catch(() => undefined);
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteWithCustomerId);
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteWithoutCustomerId);
      if (fixtures) {
        for (const id of fixtures.priceIds) {
          await deleteEntityIfExists(request, token, '/api/catalog/prices', id);
        }
        await deleteEntityIfExists(request, token, '/api/customers/companies', fixtures.companyId);
        await deleteCatalogProductIfExists(request, token, fixtures.productId);
        await deleteEntityIfExists(request, token, '/api/catalog/price-kinds', fixtures.grossKindId);
        await deleteEntityIfExists(request, token, '/api/catalog/price-kinds', fixtures.netKindId);
      }
    }
  });
});
