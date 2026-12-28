import { expect, test } from '@playwright/test';
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth';
import { addCustomLine, createSalesDocument } from '@open-mercato/core/modules/core/__integration__/helpers/salesUi';

/**
 * TC-SALES-001: Quote Creation
 * Source: .ai/qa/scenarios/TC-SALES-001-quote-creation.md
 */
test.describe('TC-SALES-001: Quote Creation', () => {
  test('should create a quote and add a line from UI', async ({ page }) => {
    test.slow();

    const lineName = `QA TC-SALES-001 ${Date.now()}`;

    await login(page, 'admin');
    const quoteId = await createSalesDocument(page, { kind: 'quote' });
    let lineSubmissions = 0;
    await page.route('**/api/sales/quote-lines', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      lineSubmissions += 1;
      const response = await route.fetch();
      const slowResponseMs = 3_500;
      await new Promise((resolve) => setTimeout(resolve, slowResponseMs));
      await route.fulfill({ response });
    });
    await addCustomLine(page, {
      name: lineName,
      quantity: 2,
      unitPriceGross: 30,
    });

    expect(lineSubmissions).toBe(1);
    expect(quoteId).toMatch(/[0-9a-f-]{36}/i);
    const row = page.getByRole('row', { name: new RegExp(lineName, 'i') });
    await expect(row).toBeVisible();
    await expect(row).toContainText('$60.00 gross');
  });
});
