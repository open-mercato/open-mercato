import { expect, test } from '@playwright/test';
import { login } from '@open-mercato/core/helpers/integration/auth';

export const integrationMeta = {
  dependsOnModules: ['customers'],
};

const CONTAINED_CONTENT_MAX_WIDTH = 1536;

test.use({ viewport: { width: 1920, height: 1000 } });

async function readMainWidth(page: import('@playwright/test').Page): Promise<number> {
  const main = page.locator('main').first();
  await expect(main).toBeVisible();
  return main.evaluate((element) => element.getBoundingClientRect().width);
}

test.describe('TC-UI-011: pages can opt in to full-width AppShell content', () => {
  test('People list uses the full content width and other pages stay contained', async ({ page }) => {
    await login(page, 'admin');

    await page.goto('/backend/customers/people');
    await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true');
    await expect(page.locator('table[data-slot="table"]').first()).toBeVisible();
    await expect.poll(() => readMainWidth(page)).toBeGreaterThan(CONTAINED_CONTENT_MAX_WIDTH);

    await page.goto('/backend/customers/people/create');
    await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true');
    await expect.poll(() => readMainWidth(page)).toBeLessThanOrEqual(CONTAINED_CONTENT_MAX_WIDTH);
  });
});
