import { expect, test } from '@playwright/test';
import { login } from '@open-mercato/core/helpers/integration/auth';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createPersonFixture, deletePersonIfExists } from '@open-mercato/core/helpers/integration/crmFixtures';

export const integrationMeta = {
  dependsOnModules: ['customers'],
};

test.use({ viewport: { width: 1280, height: 800 } });

test.describe('TC-UI-012: flat DataTable variant', () => {
  let token: string | null = null;
  let personId: string | null = null;

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request, 'admin');
    const suffix = Date.now();
    personId = await createPersonFixture(request, token, {
      firstName: 'Flat',
      lastName: `Variant ${suffix}`,
      displayName: `QA Flat Variant ${suffix}`,
    });
  });

  test.afterAll(async ({ request }) => {
    await deletePersonIfExists(request, token, personId);
  });

  test('People list has no card frame and one divider above the pinned header cells', async ({ page }) => {
    await login(page, 'admin');
    await page.goto('/backend/customers/people');
    await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true');

    const table = page.locator('table[data-slot="table"]').first();
    await expect(table.locator('tbody tr').first()).toBeVisible();

    const surface = await table.evaluate((element) => {
      const container = element.closest('[data-component-handle]') as HTMLElement;
      const containerStyle = getComputedStyle(container);
      const header = element.querySelector('thead') as HTMLElement;
      const divider = getComputedStyle(header, '::after');
      const pinnedHeaderLayers = Array.from(header.querySelectorAll('th'))
        .filter((cell) => getComputedStyle(cell).position === 'sticky')
        .map((cell) => Number(getComputedStyle(cell).zIndex) || 0);
      return {
        borderTopWidth: containerStyle.borderTopWidth,
        borderRadius: containerStyle.borderTopLeftRadius,
        dividerHeight: divider.height,
        dividerWidth: parseFloat(divider.width),
        headerWidth: header.getBoundingClientRect().width,
        dividerLayer: Number(divider.zIndex) || 0,
        pinnedHeaderLayers,
      };
    });

    expect(surface.borderTopWidth).toBe('0px');
    expect(surface.borderRadius).toBe('0px');
    expect(surface.dividerHeight).toBe('1px');
    expect(surface.dividerWidth).toBeGreaterThanOrEqual(surface.headerWidth - 1);
    expect(surface.pinnedHeaderLayers.length).toBeGreaterThan(0);
    for (const layer of surface.pinnedHeaderLayers) {
      expect(surface.dividerLayer).toBeGreaterThan(layer);
    }
  });
});
