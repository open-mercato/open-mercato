import { expect, test } from '@playwright/test';
import { login } from '@open-mercato/core/helpers/integration/auth';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';

/**
 * TC-CAT-001: Create New Product
 * Source: .ai/qa/scenarios/TC-CAT-001-product-creation.md
 */
test.describe('TC-CAT-001: Create New Product', () => {
  test('should create a product from catalog create form', async ({ page, request }) => {
    test.slow();
    const productName = `QA TC-CAT-001 ${Date.now()}`;
    const sku = `QA-CAT-001-${Date.now()}/5+BASE#ABB space`;
    const token = await getAuthToken(request);
    let productId: string | null = null;

    try {
      await login(page, 'admin');
      await page.goto('/backend/catalog/products/create');

      await expect(page.getByRole('button', { name: 'Create product' }).last()).toBeVisible();
      await page.getByRole('button', { name: 'Variants' }).click();
      await page.getByRole('textbox', { name: 'e.g., SKU-001' }).fill(`QA-CAT-001-VAR-${Date.now()}`);
      await page.getByRole('button', { name: 'General data' }).click();

      const productSkuInput = page.getByRole('textbox', { name: 'e.g., PROD-001' });
      await productSkuInput.fill(sku);
      await expect(productSkuInput).toHaveValue(sku);

      const titleInput = page.getByRole('textbox', { name: 'e.g., Summer sneaker' });
      await titleInput.fill(productName);
      await expect(titleInput).toHaveValue(productName);

      const descriptionInput = page.getByRole('textbox', { name: 'Describe the product...' });
      await descriptionInput.fill('This is a catalog QA description long enough to satisfy SEO validation checks in create flow.');
      await expect(descriptionInput).toHaveValue('This is a catalog QA description long enough to satisfy SEO validation checks in create flow.');

      const createProductButton = page
        .locator('button[type="submit"]')
        .filter({ hasText: /^Create product$|catalog\.products\.actions\.create/i })
        .first();
      await expect(createProductButton).toBeEnabled();
      const createResponsePromise = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          response.url().includes('/api/catalog/products'),
      );
      await createProductButton.click();
      const createResponse = await createResponsePromise;
      const created = JSON.parse(await createResponse.text()) as { id?: string };
      productId = created?.id ?? null;
      expect(createResponse.ok()).toBe(true);

      await expect(page).toHaveURL(
        /\/backend\/catalog\/products\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
        { timeout: 20_000 },
      );
      const createdProductId = page.url().split('/').at(-1) ?? '';
      expect(createdProductId).toBe(productId);
      expect(createdProductId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
      await page.reload();
      await expect(page.getByRole('textbox', { name: 'e.g., PROD-001' })).toHaveValue(sku);
      const readback = await apiRequest(request, 'GET', `/api/catalog/products?id=${productId}`, { token });
      expect(readback.ok()).toBe(true);
      const body = await readJsonSafe<{ items: Array<{ id: string; sku: string }> }>(readback);
      expect(body?.items.find((item) => item.id === productId)?.sku).toBe(sku);
    } finally {
      await deleteCatalogProductIfExists(request, token, productId);
    }
  });
});
