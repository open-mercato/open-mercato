import { expect, test } from '@playwright/test';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures';
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth';
import { addCustomLine, createSalesDocument } from '@open-mercato/core/modules/core/__integration__/helpers/salesUi';

/**
 * TC-SALES-002: Quote To Order Conversion
 * Source: .ai/qa/scenarios/TC-SALES-002-quote-to-order-conversion.md
 */
test.describe('TC-SALES-002: Quote To Order Conversion', () => {
  test('should convert quote into order from actions menu', async ({ page, request }) => {
    // Heavy multi-hop UI flow (login + createSalesDocument + line) routinely
    // exceeds Playwright's 20s default on a loaded ephemeral shard; opt into the
    // sanctioned per-test budget (see TC-SALES-005). Global bump is disallowed.
    test.slow();
    await login(page, 'admin');
    const token = await getAuthToken(request, 'admin');
    const quoteId = await createSalesDocument(page, { kind: 'quote', preferApi: true, token });
    let orderId: string | null = null;
    try {
      await addCustomLine(page, {
        name: `QA TC-SALES-002 ${Date.now()}`,
        quantity: 1,
        unitPriceGross: 25,
      });

      const convert = page.getByRole('menuitem', { name: 'Convert to order', exact: true });
      await expect(async () => {
        await page.mouse.move(0, 0);
        await page.getByRole('button', { name: 'Actions', exact: true }).hover();
        await expect(convert, 'Quote conversion is unavailable for this admin fixture').toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 15_000 });
      await expect(convert).toBeEnabled();
      await convert.click();

      await expect(page).toHaveURL(/\/backend\/sales\/(documents\/[0-9a-f-]{36}\?kind=order|orders\/[0-9a-f-]{36})$/i);
      orderId = new URL(page.url()).pathname.split('/').pop() ?? null;
      await expect(page.getByText(/Sales order/i).first()).toBeVisible();
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId);
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId);
    }
  });
});
