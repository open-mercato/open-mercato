import { expect, test } from '@playwright/test';
import { login } from '@open-mercato/core/helpers/integration/auth';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createPersonFixture, deletePersonIfExists } from '@open-mercato/core/helpers/integration/crmFixtures';

export const integrationMeta = {
  dependsOnModules: ['customers'],
};

test.use({ viewport: { width: 820, height: 800 } });

test.describe('TC-UI-013: column resize grips stay under pinned header cells', () => {
  let token: string | null = null;
  let personId: string | null = null;

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request, 'admin');
    const suffix = Date.now();
    personId = await createPersonFixture(request, token, {
      firstName: 'Resize',
      lastName: `Grip ${suffix}`,
      displayName: `QA Resize Grip ${suffix}`,
    });
  });

  test.afterAll(async ({ request }) => {
    await deletePersonIfExists(request, token, personId);
  });

  test('scrolled column grips do not paint over the pinned People header', async ({ page }) => {
    await login(page, 'admin');
    await page.goto('/backend/customers/people');
    await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true');

    const table = page.locator('table[data-slot="table"]').first();
    await expect(table.locator('tbody tr').first()).toBeVisible();
    await expect(table.locator('thead [role="separator"]').first()).toBeAttached();

    const overflow = await table.evaluate((element) => {
      const owner = element.parentElement as HTMLElement;
      return owner.scrollWidth - owner.clientWidth;
    });
    expect(overflow).toBeGreaterThan(0);

    await table.evaluate((element) => {
      const owner = element.parentElement as HTMLElement;
      owner.scrollLeft = owner.scrollWidth;
    });

    const result = await table.evaluate(async (element) => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
      const pinnedCells = Array.from(element.querySelectorAll('thead th')).filter(
        (cell) => getComputedStyle(cell).position === 'sticky' && getComputedStyle(cell).left !== 'auto',
      );
      let foreignGripHits = 0;
      for (const cell of pinnedCells) {
        const rect = cell.getBoundingClientRect();
        for (let x = rect.left + 2; x < rect.right - 8; x += 2) {
          const hit = document.elementFromPoint(x, rect.top + rect.height / 2);
          const grip = hit?.closest('[role="separator"]');
          if (grip && grip.closest('th') !== cell) foreignGripHits += 1;
        }
      }
      return { pinnedCells: pinnedCells.length, foreignGripHits };
    });

    expect(result.pinnedCells).toBeGreaterThan(0);
    expect(result.foreignGripHits).toBe(0);
  });
});
