import { expect, test } from '@playwright/test';
import { login } from '@open-mercato/core/helpers/integration/auth';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';

const EXPECTED_SKU_ERROR =
  'SKU must not contain control characters, invisible formatting characters, or line breaks.';

const INVALID_SKUS = [
  'QA\u200BSKU',
  'QA\u202ESKU',
  'QA\u2028SKU',
  'QA\u2029SKU',
  '\uFEFFQA-SKU',
  '\u2028QA-SKU',
  'QA-SKU\u2029',
];

type ValidationErrorResponse = {
  error?: string;
  fieldErrors?: Record<string, string>;
  details?: Array<{ path?: Array<string | number>; message?: string }>;
};

function readSkuErrorMessage(body: ValidationErrorResponse | null): string | undefined {
  const detailMessage = body?.details?.find((issue) => issue.path?.[0] === 'sku')?.message;
  return detailMessage ?? body?.fieldErrors?.sku ?? body?.error;
}

/**
 * TC-CAT-13419: Catalog SKU Invisible Formatting & Separator Validation
 * Spec: .ai/specs/2026-12-22-catalog-sku-invisible-formatting-validation.md
 */
test.describe('TC-CAT-13419: Catalog SKU Invisible Formatting Validation', () => {
  test('rejects invisible formatting and separator characters in product and variant APIs and forms', async ({ page, request }) => {
    test.slow();
    const stamp = Date.now();
    const token = await getAuthToken(request);
    let productId: string | null = null;
    let variantId: string | null = null;

    try {
      // 1. API product create rejects every disallowed invisible/separator SKU
      for (const badSku of INVALID_SKUS) {
        const res = await apiRequest(request, 'POST', '/api/catalog/products', {
          token,
          data: { title: `QA SKU Reject ${stamp}`, sku: badSku },
        });
        expect(res.status(), `product POST should reject ${JSON.stringify(badSku)}`).toBe(400);
        const body = await readJsonSafe<ValidationErrorResponse>(res);
        expect(readSkuErrorMessage(body)).toContain(EXPECTED_SKU_ERROR);
      }

      // 2. Create a valid product + variant to verify update rejection and omitted-SKU updates
      const validSku = `QA-SKU-OK-${stamp}/5+BASE#1`;
      const createProductRes = await apiRequest(request, 'POST', '/api/catalog/products', {
        token,
        data: { title: `QA SKU Valid ${stamp}`, sku: validSku },
      });
      expect(createProductRes.status()).toBe(201);
      const createdProduct = await readJsonSafe<{ id?: string }>(createProductRes);
      productId = createdProduct?.id ?? null;
      expect(productId).toBeTruthy();

      for (const badSku of INVALID_SKUS) {
        const res = await apiRequest(request, 'PUT', '/api/catalog/products', {
          token,
          data: { id: productId, sku: badSku },
        });
        expect(res.status(), `product PUT should reject ${JSON.stringify(badSku)}`).toBe(400);
        const body = await readJsonSafe<ValidationErrorResponse>(res);
        expect(readSkuErrorMessage(body)).toContain(EXPECTED_SKU_ERROR);
      }

      // Update omitting SKU succeeds
      const omitSkuRes = await apiRequest(request, 'PUT', '/api/catalog/products', {
        token,
        data: { id: productId, title: `QA SKU Valid Updated ${stamp}` },
      });
      expect(omitSkuRes.ok()).toBe(true);

      // 3. API variant create & update reject every disallowed invisible/separator SKU
      for (const badSku of INVALID_SKUS) {
        const res = await apiRequest(request, 'POST', '/api/catalog/variants', {
          token,
          data: { productId, name: `QA Var ${stamp}`, sku: badSku },
        });
        expect(res.status(), `variant POST should reject ${JSON.stringify(badSku)}`).toBe(400);
        const body = await readJsonSafe<ValidationErrorResponse>(res);
        expect(readSkuErrorMessage(body)).toContain(EXPECTED_SKU_ERROR);
      }

      const createVariantRes = await apiRequest(request, 'POST', '/api/catalog/variants', {
        token,
        data: { productId, name: `QA Var Valid ${stamp}`, sku: `QA-VAR-${stamp}` },
      });
      expect(createVariantRes.status()).toBe(201);
      const createdVariant = await readJsonSafe<{ id?: string; variantId?: string }>(createVariantRes);
      variantId = createdVariant?.variantId ?? createdVariant?.id ?? null;
      expect(variantId).toBeTruthy();

      for (const badSku of INVALID_SKUS) {
        const res = await apiRequest(request, 'PUT', '/api/catalog/variants', {
          token,
          data: { id: variantId, productId, sku: badSku },
        });
        expect(res.status(), `variant PUT should reject ${JSON.stringify(badSku)}`).toBe(400);
        const body = await readJsonSafe<ValidationErrorResponse>(res);
        expect(readSkuErrorMessage(body)).toContain(EXPECTED_SKU_ERROR);
      }

      // 4. UI: Product create wizard rejects invisible product SKU and leading-separator variant draft SKU
      await login(page, 'admin');
      await page.goto('/backend/catalog/products/create');
      await expect(page.getByRole('textbox', { name: 'e.g., PROD-001' })).toBeVisible();
      await page.getByRole('textbox', { name: 'e.g., Summer sneaker' }).fill(`QA UI Reject ${stamp}`);
      await page.getByRole('textbox', { name: 'e.g., PROD-001' }).fill(`UI\u200BBAD-${stamp}`);
      await page.locator('button[type="submit"]').first().click();
      await expect(page.getByText(EXPECTED_SKU_ERROR).first()).toBeVisible();

      // Fix product SKU, then put leading U+2028 in variant draft SKU on Variants tab
      await page.getByRole('textbox', { name: 'e.g., PROD-001' }).fill(`UI-OK-${stamp}`);
      await page.getByRole('button', { name: 'Variants' }).click();
      await page.getByRole('textbox', { name: 'e.g., SKU-001' }).fill(`\u2028VAR-BAD-${stamp}`);
      await page.locator('button[type="submit"]').first().click();
      await expect(page.getByText(EXPECTED_SKU_ERROR).first()).toBeVisible();

      // 5. UI: Standalone variant create rejects leading U+2028 SKU before trimming
      await page.goto(`/backend/catalog/products/${productId}/variants/create`);
      await expect(page.getByPlaceholder('Unique identifier')).toBeVisible();
      await page.getByPlaceholder('e.g., Blue / Small').fill(`QA Variant UI ${stamp}`);
      await page.getByPlaceholder('Unique identifier').fill(`\u2028VAR-UI-${stamp}`);
      await page.locator('button[type="submit"]').first().click();
      await expect(page.locator('p[role="alert"]').filter({ hasText: EXPECTED_SKU_ERROR })).toBeVisible();
      await expect(page.getByPlaceholder('Unique identifier')).toHaveAttribute('aria-invalid', 'true');
    } finally {
      await deleteCatalogProductIfExists(request, token, productId);
    }
  });
});
