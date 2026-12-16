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

async function selectProductInDialog(page: Page, sku: string, title: string, searchPlaceholder: string, selectLabel: string) {
  const dialog = page.getByRole('dialog').last();
  const productSearch = dialog.getByPlaceholder(searchPlaceholder);
  await expect(productSearch).toBeVisible();
  await productSearch.fill(sku);
  const optionRow = dialog.locator('div, li, button').filter({ hasText: title }).filter({
    has: dialog.getByRole('button', { name: selectLabel, exact: true }),
  }).first();
  await expect(optionRow).toBeVisible();
  await optionRow.getByRole('button', { name: selectLabel, exact: true }).click();
}

/**
 * TC-SALES-BUYER-PRICE-002: End-to-end UI verification of customer catalog price preselection
 * in LineItemDialog across quote lines, tier changes, manual overrides, saved lines,
 * no-customer documents, and Polish locale decimal formatting (#12375).
 */
test.describe('TC-SALES-BUYER-PRICE-002: Sales line dialog buyer price preselection UI', () => {
  test('preselects customer price, switches tiers, preserves manual/saved prices, and handles no-customer + Polish locale', async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin');
    const suffix = randomUUID().slice(0, 8);

    let netKindId: string | null = null;
    let grossKindId: string | null = null;
    let productId: string | null = null;
    let companyId: string | null = null;
    let quoteWithCustomerId: string | null = null;
    let quoteWithoutCustomerId: string | null = null;
    const priceIds: string[] = [];

    const productTitle = `QA Desk BP ${suffix}`;
    const productSku = `QA-DESK-BP-${suffix}`;

    try {
      netKindId = await createPriceKind(request, token, {
        code: `qa_bpui_net_${suffix}`,
        title: `QA BPUI Net ${suffix}`,
        displayMode: 'excluding-tax',
      });
      grossKindId = await createPriceKind(request, token, {
        code: `qa_bpui_gross_${suffix}`,
        title: `QA BPUI Gross ${suffix}`,
        displayMode: 'including-tax',
      });

      productId = await createProductFixture(request, token, {
        title: productTitle,
        sku: productSku,
      });
      await createVariantFixture(request, token, {
        productId,
        name: 'Oak',
        sku: `QA-DESK-OAK-${suffix}`,
        isDefault: true,
      });

      companyId = await createCompanyFixture(request, token, `QA Acme BPUI ${suffix}`);

      // List price (gross 123 / net 100 at 23% tax)
      priceIds.push(await createCatalogPrice(request, token, {
        productId,
        priceKindId: grossKindId,
        currencyCode: 'USD',
        minQuantity: 1,
        unitPriceGross: 123,
        unitPriceNet: 100,
        taxRate: 23,
      }));
      // Customer contract price (net 85.50 / gross 105.17 at 23% tax)
      priceIds.push(await createCatalogPrice(request, token, {
        productId,
        priceKindId: netKindId,
        currencyCode: 'USD',
        minQuantity: 1,
        unitPriceNet: 85.5,
        unitPriceGross: 105.17,
        taxRate: 23,
        customerId: companyId,
      }));
      // Customer volume tier from 50 pcs (net 79.00 / gross 97.17 at 23% tax)
      priceIds.push(await createCatalogPrice(request, token, {
        productId,
        priceKindId: netKindId,
        currencyCode: 'USD',
        minQuantity: 50,
        unitPriceNet: 79,
        unitPriceGross: 97.17,
        taxRate: 23,
        customerId: companyId,
      }));

      // Create quote WITH customer
      const quoteRes = await apiRequest(request, 'POST', '/api/sales/quotes', {
        token,
        retryTransport: false,
        data: {
          quoteNumber: `QA-BPUI-Q1-${suffix}`,
          currencyCode: 'USD',
          customerEntityId: companyId,
        },
      });
      expect(quoteRes.status()).toBe(201);
      quoteWithCustomerId = expectId((await readJsonSafe<{ id?: string; quoteId?: string }>(quoteRes))?.id
        ?? (await readJsonSafe<{ quoteId?: string }>(quoteRes))?.quoteId, 'quoteWithCustomerId');

      // Create quote WITHOUT customer
      const walkInQuoteRes = await apiRequest(request, 'POST', '/api/sales/quotes', {
        token,
        retryTransport: false,
        data: {
          quoteNumber: `QA-BPUI-Q2-${suffix}`,
          currencyCode: 'USD',
        },
      });
      expect(walkInQuoteRes.status()).toBe(201);
      quoteWithoutCustomerId = expectId((await readJsonSafe<{ id?: string; quoteId?: string }>(walkInQuoteRes))?.id
        ?? (await readJsonSafe<{ quoteId?: string }>(walkInQuoteRes))?.quoteId, 'quoteWithoutCustomerId');

      await login(page, 'admin');
      await page.request.get(`/api/auth/locale?locale=en&redirect=/backend/sales/quotes/${quoteWithCustomerId}`, {
        maxRedirects: 0,
      });

      // 1. Open quote with customer -> Items -> Add item -> preselect contract price & tier switching
      await page.goto(`/backend/sales/quotes/${quoteWithCustomerId}`);
      await page.getByRole('button', { name: /^Items$/i }).click();
      await page.getByRole('button', { name: /Add item/i }).first().click();

      const dialog = page.getByRole('dialog').last();
      await expect(dialog).toBeVisible();

      await selectProductInDialog(page, productSku, productTitle, 'Search product', 'Select');

      const unitPriceInput = dialog.getByPlaceholder('0.00');
      const quantityInput = dialog.getByRole('textbox', { name: 'Quantity', exact: true });

      // Contract price 85.5 preselected + badge visible
      await expect(unitPriceInput).toHaveValue('85.5');
      await expect(dialog.getByText('Price for this customer')).toBeVisible();

      // Switch quantity to 50 -> tier price 79 preselected
      await quantityInput.fill('50');
      await expect(unitPriceInput).toHaveValue('79');

      // Switch quantity back to 49 -> base contract price 85.5 restored
      await quantityInput.fill('49');
      await expect(unitPriceInput).toHaveValue('85.5');

      // Save line and verify persisted net unit price in API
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

      // 2. Reopen saved line -> change quantity to 50 -> saved price 85.5 is NOT overwritten
      await page.getByRole('row', { name: new RegExp(productTitle, 'i') }).first().click();
      const editDialog = page.getByRole('dialog').last();
      await expect(editDialog).toBeVisible();
      await expect(editDialog.getByPlaceholder('0.00')).toHaveValue('85.5');
      await editDialog.getByRole('textbox', { name: 'Quantity', exact: true }).fill('50');
      // Wait briefly for buyer-price response to settle and confirm saved amount was kept
      await expect(editDialog.getByPlaceholder('0.00')).toHaveValue('85.5');
      await page.keyboard.press('Escape');
      await expect(editDialog).toBeHidden();

      // 3. Manual override protection: type 80 -> change quantity to 50 -> stays 80
      await page.getByRole('button', { name: /Add item/i }).first().click();
      const manualDialog = page.getByRole('dialog').last();
      await expect(manualDialog).toBeVisible();
      await selectProductInDialog(page, productSku, productTitle, 'Search product', 'Select');
      await expect(manualDialog.getByPlaceholder('0.00')).toHaveValue('85.5');
      await manualDialog.getByPlaceholder('0.00').fill('80');
      await manualDialog.getByRole('textbox', { name: 'Quantity', exact: true }).fill('50');
      await expect(manualDialog.getByPlaceholder('0.00')).toHaveValue('80');
      await page.keyboard.press('Escape');
      await expect(manualDialog).toBeHidden();

      // 4. Document without customer: price stays empty and no customer badge appears
      await page.goto(`/backend/sales/quotes/${quoteWithoutCustomerId}`);
      await page.getByRole('button', { name: /^Items$/i }).click();
      await page.getByRole('button', { name: /Add item/i }).first().click();
      const noCustomerDialog = page.getByRole('dialog').last();
      await expect(noCustomerDialog).toBeVisible();
      await selectProductInDialog(page, productSku, productTitle, 'Search product', 'Select');
      await expect(noCustomerDialog.getByPlaceholder('0.00')).toHaveValue('');
      await expect(noCustomerDialog.getByText('Price for this customer')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(noCustomerDialog).toBeHidden();

      // 5. Polish locale: decimal comma formatting (85,5) + localized badge ("Cena dla tego klienta")
      await page.request.get(`/api/auth/locale?locale=pl&redirect=/backend/sales/quotes/${quoteWithCustomerId}`, {
        maxRedirects: 0,
      });
      await page.goto(`/backend/sales/quotes/${quoteWithCustomerId}`);
      await page.getByRole('button', { name: /^Pozycje$/i }).click();
      await page.getByRole('button', { name: /Dodaj pozycję/i }).first().click();
      const plDialog = page.getByRole('dialog').last();
      await expect(plDialog).toBeVisible();
      await selectProductInDialog(page, productSku, productTitle, 'Szukaj produktu', 'Wybierz');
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
      expect(linesAfterPlBody?.items?.length).toBe(2);
    } finally {
      await page.request.get('/api/auth/locale?locale=en&redirect=/backend', { maxRedirects: 0 }).catch(() => undefined);
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteWithCustomerId);
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteWithoutCustomerId);
      for (const id of priceIds) {
        await deleteEntityIfExists(request, token, '/api/catalog/prices', id);
      }
      await deleteEntityIfExists(request, token, '/api/customers/companies', companyId);
      await deleteCatalogProductIfExists(request, token, productId);
      await deleteEntityIfExists(request, token, '/api/catalog/price-kinds', grossKindId);
      await deleteEntityIfExists(request, token, '/api/catalog/price-kinds', netKindId);
    }
  });
});
