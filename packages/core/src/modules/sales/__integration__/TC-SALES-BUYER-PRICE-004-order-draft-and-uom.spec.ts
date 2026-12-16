import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { login } from '@open-mercato/core/helpers/integration/auth';
import {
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
  description: 'Buyer price preselection on order-create draft lines and UOM conversion tier thresholds (box -> pc)',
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

async function selectProductInDialog(page: Page, sku: string, title: string) {
  const dialog = page.getByRole('dialog').last();
  const productSearch = dialog.getByPlaceholder('Search product');
  await expect(productSearch).toBeVisible();
  await productSearch.fill(sku);
  const option = dialog.getByRole('option', { name: new RegExp(title) }).first();
  await expect(option).toBeVisible();
  await option.click();
}

/**
 * TC-SALES-BUYER-PRICE-004: Order-create draft lines (SalesDocumentForm -> SalesOrderDraftLines)
 * and UOM conversion tier lookup (box = 12 pc crossing minQuantity=50 tier) (#12375).
 */
test.describe('TC-SALES-BUYER-PRICE-004: Order draft lines and UOM conversion buyer pricing', () => {
  test('preselects UOM-converted customer contract and tier prices on order create draft lines and order detail', async ({ page, request }) => {
    test.setTimeout(45_000);
    const token = await getAuthToken(request, 'admin');
    const suffix = randomUUID().slice(0, 8);

    let netKindId: string | null = null;
    let productId: string | null = null;
    let companyId: string | null = null;
    let orderId: string | null = null;
    const priceIds: string[] = [];

    const companyName = `QA Draft UOM Corp ${suffix}`;
    const productTitle = `QA Boxed Bolt ${suffix}`;
    const productSku = `QA-BOX-BOLT-${suffix}`;

    try {
      netKindId = await createPriceKind(request, token, {
        code: `qa_bpuom_net_${suffix}`,
        title: `QA BPUOM Net ${suffix}`,
        displayMode: 'excluding-tax',
      });

      // Product with base unit `pc` and default sales unit `box` (1 box = 12 pc)
      const productRes = await apiRequest(request, 'POST', '/api/catalog/products', {
        token,
        data: {
          title: productTitle,
          sku: productSku,
          description: 'Long enough description for UOM buyer price QA integration test coverage.',
          defaultUnit: 'pc',
          defaultSalesUnit: 'box',
          defaultSalesUnitQuantity: 1,
        },
      });
      expect(productRes.status()).toBe(201);
      productId = expectId((await readJsonSafe<{ id?: string }>(productRes))?.id, 'productId');

      await createVariantFixture(request, token, {
        productId,
        name: 'Steel',
        sku: `QA-BOX-STEEL-${suffix}`,
        isDefault: true,
      });

      const conversionRes = await apiRequest(request, 'POST', '/api/catalog/product-unit-conversions', {
        token,
        data: {
          productId,
          unitCode: 'box',
          toBaseFactor: 12,
          isActive: true,
        },
      });
      expect(conversionRes.status()).toBe(201);

      companyId = await createCompanyFixture(request, token, companyName);

      // Contract price per base unit (pc): 85.50 net (1 box = 1026), tier from 50 pc: 79.00 net (1 box = 948)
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

      // Create an order with this customer for order detail test
      const orderRes = await apiRequest(request, 'POST', '/api/sales/orders', {
        token,
        retryTransport: false,
        data: {
          orderNumber: `QA-BPUOM-ORD-${suffix}`,
          currencyCode: 'USD',
          customerEntityId: companyId,
          lines: [
            {
              name: `Seed line ${suffix}`,
              currencyCode: 'USD',
              quantity: 1,
              unitPriceNet: 10,
              unitPriceGross: 12.3,
              taxRate: 23,
            },
          ],
        },
      });
      expect(orderRes.status()).toBe(201);
      orderId = expectId(
        (await readJsonSafe<{ id?: string; orderId?: string }>(orderRes))?.id
          ?? (await readJsonSafe<{ orderId?: string }>(orderRes))?.orderId,
        'orderId',
      );

      await login(page, 'admin');
      await page.request.get('/api/auth/locale?locale=en&redirect=/backend/sales/documents/create?kind=order', {
        maxRedirects: 0,
      });

      // 1. Order Create form (SalesDocumentForm -> SalesOrderDraftLines -> LineItemDialog)
      await page.goto('/backend/sales/documents/create?kind=order');

      // 1a. Opening Add item BEFORE choosing a customer must NOT preselect a buyer price
      await page.getByRole('button', { name: 'Add item', exact: true }).first().click();
      const preCustomerDialog = page.getByRole('dialog').last();
      await expect(preCustomerDialog).toBeVisible();
      await selectProductInDialog(page, productSku, productTitle);
      await expect(preCustomerDialog.getByPlaceholder('0.00')).toHaveValue('');
      await expect(preCustomerDialog.getByText('Price for this customer')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(preCustomerDialog).toBeHidden();

      // 1b. Select the customer -> reopen Add item -> UOM-converted buyer price preselects cleanly
      const customerInput = page.getByPlaceholder(/Search customers/i).first();
      await expect(customerInput).toBeVisible();
      await customerInput.fill(companyName);
      const customerOption = page.getByRole('option', { name: new RegExp(companyName) }).first();
      await expect(customerOption).toBeVisible();
      await customerOption.click();

      await page.getByRole('button', { name: 'Add item', exact: true }).first().click();
      const draftDialog = page.getByRole('dialog').last();
      await expect(draftDialog).toBeVisible();
      await selectProductInDialog(page, productSku, productTitle);

      // 1 box = 12 pc -> unit defaults to box, normalization preview shows 1 box → 12 pc, price = 85.5 * 12 = 1026
      await expect(draftDialog.getByText(/1 box\s*→\s*12 pc/i)).toBeVisible();
      await expect(draftDialog.getByPlaceholder('0.00')).toHaveValue('1026');
      await expect(draftDialog.getByText('Price for this customer')).toBeVisible();

      // 5 boxes = 60 pc >= 50 pc tier -> 79 * 12 = 948
      await draftDialog.getByRole('textbox', { name: 'Quantity', exact: true }).fill('5');
      await expect(draftDialog.getByText(/5 box\s*→\s*60 pc/i)).toBeVisible();
      await expect(draftDialog.getByPlaceholder('0.00')).toHaveValue('948');

      // Add draft line into the order creation form
      await draftDialog.getByRole('button', { name: 'Add item', exact: true }).click();
      await expect(draftDialog).toBeHidden();
      await expect(page.getByRole('row', { name: new RegExp(productTitle, 'i') })).toBeVisible();

      // 2. Existing Order detail Items tab: 1 box (1026) -> switch unit to pc -> 85.5
      await page.goto(`/backend/sales/orders/${orderId}`);
      await page.getByRole('button', { name: /^Items$/i }).click();
      await page.getByRole('button', { name: /Add item/i }).first().click();
      const orderDialog = page.getByRole('dialog').last();
      await expect(orderDialog).toBeVisible();
      await selectProductInDialog(page, productSku, productTitle);
      await expect(orderDialog.getByPlaceholder('0.00')).toHaveValue('1026');

      // Switch unit from box to pc (base)
      const unitTrigger = orderDialog.locator('[data-crud-field-id="quantityUnit"] [role="combobox"]').first();
      await unitTrigger.click();
      await page.getByRole('option', { name: /^pc\b/i }).first().click();
      await expect(orderDialog.getByPlaceholder('0.00')).toHaveValue('85.5');

      await page.keyboard.press('Escape');
      await expect(orderDialog).toBeHidden();
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId);
      for (const id of priceIds) {
        await deleteEntityIfExists(request, token, '/api/catalog/prices', id);
      }
      await deleteEntityIfExists(request, token, '/api/customers/companies', companyId);
      await deleteCatalogProductIfExists(request, token, productId);
      await deleteEntityIfExists(request, token, '/api/catalog/price-kinds', netKindId);
    }
  });
});
