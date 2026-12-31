import { expect, test } from '@playwright/test';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { login } from '@open-mercato/core/helpers/integration/auth';
import { createCompanyFixture, createDealFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures';

/**
 * TC-CRM-9230: Link deals bottom sheet fills the full 375px phone viewport (#9230).
 *
 * Inline width/maxWidth on LinkEntityDialog's DialogContent used to override
 * DialogContent's mobile `w-full`, pinning a 343px sheet to the left edge with a
 * 32px gap on the right.
 */
test.describe('TC-CRM-9230: Link deals mobile bottom sheet width', () => {
  test('fills 375x667 viewport with balanced edges and keeps desktop modal centered', async ({ page, request }) => {
    test.slow();

    const stamp = Date.now();
    const dealTitle = `QA Mobile Link Deal ${stamp}`;
    let adminToken: string | null = null;
    let companyId: string | null = null;
    let dealId: string | null = null;

    try {
      adminToken = await getAuthToken(request, 'admin');
      companyId = await createCompanyFixture(request, adminToken, `QA Mobile Link Company ${stamp}`);
      dealId = await createDealFixture(request, adminToken, { title: dealTitle });

      await login(page, 'admin');

      await page.setViewportSize({ width: 375, height: 667 });
      await page.goto(`/backend/customers/companies-v2/${companyId}?tab=deals`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 15_000 });
      await page.getByRole('button', { name: 'Link existing deal' }).click();
      const phoneDialog = page.getByRole('dialog', { name: /^Link deal/ });
      await expect(phoneDialog).toBeVisible();
      const phoneBox = await phoneDialog.boundingBox();
      expect(phoneBox).not.toBeNull();
      expect(Math.abs(phoneBox!.x), 'phone sheet starts flush with left edge').toBeLessThanOrEqual(1);
      expect(Math.abs(phoneBox!.width - 375), 'phone sheet spans full 375px width').toBeLessThanOrEqual(1);
      const phoneOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(phoneOverflow, 'phone: no horizontal page overflow').toBeLessThanOrEqual(0);
      await phoneDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(phoneDialog).toBeHidden();

      await page.setViewportSize({ width: 1280, height: 900 });
      await page.getByRole('button', { name: 'Link existing deal' }).click();
      const desktopDialog = page.getByRole('dialog', { name: /^Link deal/ });
      await expect(desktopDialog).toBeVisible();
      const desktopBox = await desktopDialog.boundingBox();
      expect(desktopBox).not.toBeNull();
      expect(Math.abs(desktopBox!.width - 896), 'desktop modal stays 896px (lg:max-w-4xl) wide').toBeLessThanOrEqual(1);
      expect(Math.abs(desktopBox!.x + desktopBox!.width / 2 - 640), 'desktop modal stays centered').toBeLessThanOrEqual(2);
      await desktopDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(desktopDialog).toBeHidden();
    } finally {
      await deleteEntityIfExists(request, adminToken, '/api/customers/deals', dealId);
      await deleteEntityIfExists(request, adminToken, '/api/customers/companies', companyId);
    }
  });
});
