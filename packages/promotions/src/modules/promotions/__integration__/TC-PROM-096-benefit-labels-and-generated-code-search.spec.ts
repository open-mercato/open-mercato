import { expect, test } from '@playwright/test';
import { login } from '@open-mercato/core/helpers/integration/auth';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  createPromotionFixture,
  deleteCodeIfExists,
  deletePromotionIfExists,
  uniqueStamp,
} from './helpers';

/**
 * TC-PROM-096: benefit buyer-facing label discoverability (#7704) and generated-code
 * search in both the promotional codes list and generated-codes modal (#7712).
 */
test.describe('TC-PROM-096: benefit labels and generated-code discovery', () => {
  test('benefit label is immediately editable in default locale and accepts additional translations', async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);
    const token = await getAuthToken(request, 'admin');
    const stamp = uniqueStamp();
    let promotionId: string | null = null;

    try {
      const fixture = await createPromotionFixture(request, token, {
        name: `QA PROM 096 Labels ${stamp}`,
      });
      promotionId = fixture.id;

      await login(page, 'admin');
      await page.goto(`/backend/promotions/${promotionId}`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByText('Loading rule tree...')).toHaveCount(0, { timeout: 20_000 });

      await page.getByRole('button', { name: 'Add benefit' }).first().click();

      // Default locale input is immediately visible with buyer-facing name, hint, and inline required error.
      const primaryInput = page.getByLabel('Promotion name shown to the buyer');
      await expect(primaryInput).toBeVisible();
      await expect(primaryInput).toHaveAttribute('aria-invalid', 'true');
      await expect(
        page.getByText('Shown to buyers in the cart and checkout, e.g. 10% off your order.'),
      ).toBeVisible();
      await expect(
        page.getByText('At least one label is required before this benefit can be saved.'),
      ).toBeVisible();

      await primaryInput.fill('10% off your order');
      await expect(primaryInput).toHaveValue('10% off your order');
      await expect(
        page.getByText('At least one label is required before this benefit can be saved.'),
      ).toHaveCount(0);

      // Add a second translation via "+ Add locale".
      await page.getByRole('combobox', { name: 'Locale code (e.g. en)' }).click();
      await page.getByRole('option', { name: 'pl', exact: true }).click();
      await page.getByRole('button', { name: 'Add locale' }).click();
      await page.getByLabel('Promotion name shown to the buyer (pl)').fill('10% rabatu na zamówienie');

      await page.getByRole('button', { name: 'Save rules' }).click();
      await expect(page.getByText('Rule tree saved').first()).toBeVisible();

      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByText('Loading rule tree...')).toHaveCount(0, { timeout: 20_000 });
      await page.getByRole('button', { name: 'Expand Labels section' }).click();
      await expect(page.getByLabel('Promotion name shown to the buyer (en)')).toHaveValue('10% off your order');
      await expect(page.getByLabel('Promotion name shown to the buyer (pl)')).toHaveValue('10% rabatu na zamówienie');
    } finally {
      await deletePromotionIfExists(request, token, promotionId);
    }
  });

  test('searching a generated code finds its pool with highlighted status and filters the generated-codes modal', async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);
    const token = await getAuthToken(request, 'admin');
    const stamp = uniqueStamp();
    const poolName = `QA PROM 096 Pool ${stamp}`;
    let codeId: string | null = null;

    try {
      const createResponse = await apiRequest(request, 'POST', '/api/promotions/codes', {
        token,
        data: {
          name: poolName,
          type: 'dynamic',
          prefix: 'H-',
          length: 8,
          amount: 3,
          usage: 'single',
          active: true,
        },
      });
      expect(createResponse.status()).toBe(201);
      const created = await readJsonSafe<{ id?: string }>(createResponse);
      codeId = created?.id ?? null;
      expect(codeId).toBeTruthy();

      // Wait for the background worker to populate the generated codes.
      let generatedCodes: Array<{ id: string; code: string; active: boolean }> = [];
      await expect
        .poll(
          async () => {
            const resp = await apiRequest(
              request,
              'GET',
              `/api/promotions/codes/${codeId}/generated?page=1&pageSize=10`,
              { token },
            );
            const body = await readJsonSafe<{ items?: Array<{ id: string; code: string; active: boolean }> }>(resp);
            generatedCodes = body?.items ?? [];
            return generatedCodes.length;
          },
          { timeout: 30_000, message: 'dynamic pool never generated codes' },
        )
        .toBe(3);

      const targetCode = generatedCodes[0]!.code;
      const otherCode = generatedCodes[1]!.code;

      await login(page, 'admin');
      const initialList = page.waitForResponse(
        (response) =>
          response.url().includes('/api/promotions/codes')
          && response.request().method() === 'GET'
          && response.ok(),
      );
      await page.goto('/backend/codes', { waitUntil: 'domcontentloaded' });
      await initialList;
      const listSearch = page.getByPlaceholder('Search promotional codes...');
      await expect(listSearch).toBeVisible();

      // Search with lowercase input to verify case-insensitive normalized discovery.
      const searchResponse = page.waitForResponse(
        (response) =>
          response.request().method() === 'GET'
          && new URL(response.url()).pathname === '/api/promotions/codes'
          && new URL(response.url()).searchParams.get('search')?.toLowerCase() === targetCode.toLowerCase()
          && response.ok(),
      );
      await listSearch.fill(targetCode.toLowerCase());
      await expect(listSearch).toHaveValue(targetCode.toLowerCase());
      await searchResponse;
      const matchedRow = page.getByRole('row', { name: new RegExp(poolName) });
      await expect(matchedRow).toBeVisible({ timeout: 15_000 });
      const highlight = matchedRow.locator(`[data-matched-generated-code="${targetCode}"]`);
      await expect(highlight).toBeVisible();
      await expect(highlight).toContainText(targetCode);
      await expect(highlight).toContainText('Active');

      // Open the pool detail page and search inside the Generated codes modal.
      await matchedRow.getByRole('link', { name: poolName }).click();
      await page.waitForURL(`**/backend/codes/${codeId}`);
      await page.getByRole('button', { name: 'View generated codes' }).click();

      const modal = page.getByRole('dialog');
      await expect(modal).toBeVisible();
      const modalSearch = modal.getByPlaceholder('Search generated codes...');
      await expect(modalSearch).toBeVisible();
      await modalSearch.fill(targetCode.toLowerCase());

      await expect(modal.getByText(targetCode)).toBeVisible({ timeout: 15_000 });
      await expect(modal.getByText(otherCode)).toHaveCount(0);
    } finally {
      await deleteCodeIfExists(request, token, codeId);
    }
  });
});
