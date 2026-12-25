import { expect, test } from '@playwright/test';
import { login } from '@open-mercato/core/helpers/integration/auth';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createPersonFixture, deletePersonIfExists } from '@open-mercato/core/helpers/integration/crmFixtures';

export const integrationMeta = {
  dependsOnModules: ['customers'],
};

const PEOPLE_FIXTURE_COUNT = 22;

test.use({ viewport: { width: 1280, height: 720 } });

test.describe('TC-UI-009: virtualized DataTable fits the space left in the viewport', () => {
  let token: string | null = null;
  const personIds: string[] = [];

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request, 'admin');
    const suffix = Date.now();
    for (let index = 0; index < PEOPLE_FIXTURE_COUNT; index += 1) {
      personIds.push(
        await createPersonFixture(request, token, {
          firstName: 'Viewport',
          lastName: `Height ${suffix}-${index}`,
          displayName: `QA Viewport Height ${suffix}-${index}`,
        }),
      );
    }
  });

  test.afterAll(async ({ request }) => {
    for (const personId of personIds) {
      await deletePersonIfExists(request, token, personId);
    }
  });

  test('People list scrolls inside the table and keeps the pagination footer on screen', async ({ page }) => {
    await login(page, 'admin');
    await page.goto('/backend/customers/people');
    await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true');

    const table = page.locator('table[data-slot="table"]').first();
    await expect(table.locator('tbody tr').nth(4)).toBeVisible();

    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight))
      .toBeLessThanOrEqual(1);

    const scrollOwner = await table.evaluate((element) => {
      const owner = element.parentElement as HTMLElement;
      return { scrollHeight: owner.scrollHeight, clientHeight: owner.clientHeight };
    });
    expect(scrollOwner.scrollHeight).toBeGreaterThan(scrollOwner.clientHeight);

    await expect(page.locator('nav[data-slot="pagination"]').first()).toBeInViewport({ ratio: 1 });
  });
});
