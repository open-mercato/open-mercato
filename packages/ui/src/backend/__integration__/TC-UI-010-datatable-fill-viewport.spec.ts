import { expect, test } from '@playwright/test';
import { login } from '@open-mercato/core/helpers/integration/auth';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createPersonFixture, deletePersonIfExists } from '@open-mercato/core/helpers/integration/crmFixtures';

export const integrationMeta = {
  dependsOnModules: ['customers'],
};

const PEOPLE_FIXTURE_COUNT = 22;
const MAX_GAP_BELOW_PAGINATION = 120;

test.use({ viewport: { width: 1280, height: 1600 } });

test.describe('TC-UI-010: fillViewport DataTable takes the full height of the window', () => {
  let token: string | null = null;
  const personIds: string[] = [];

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request, 'admin');
    const suffix = Date.now();
    for (let index = 0; index < PEOPLE_FIXTURE_COUNT; index += 1) {
      personIds.push(
        await createPersonFixture(request, token, {
          firstName: 'Fill',
          lastName: `Viewport ${suffix}-${index}`,
          displayName: `QA Fill Viewport ${suffix}-${index}`,
        }),
      );
    }
  });

  test.afterAll(async ({ request }) => {
    for (const personId of personIds) {
      await deletePersonIfExists(request, token, personId);
    }
  });

  test('People list stretches to the bottom of a tall window even when one page of rows is shorter', async ({ page }) => {
    await login(page, 'admin');
    await page.goto('/backend/customers/people');
    await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true');

    const table = page.locator('table[data-slot="table"]').first();
    await expect(table.locator('tbody tr').nth(4)).toBeVisible();

    await expect
      .poll(() => table.evaluate((element) => (element.parentElement as HTMLElement).style.height))
      .toMatch(/px$/);

    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight))
      .toBeLessThanOrEqual(1);

    const pagination = page.locator('nav[data-slot="pagination"]').first();
    await expect(pagination).toBeInViewport({ ratio: 1 });
    const gapBelowPagination = await pagination.evaluate(
      (element) => window.innerHeight - element.getBoundingClientRect().bottom,
    );
    expect(gapBelowPagination).toBeLessThanOrEqual(MAX_GAP_BELOW_PAGINATION);
  });
});
