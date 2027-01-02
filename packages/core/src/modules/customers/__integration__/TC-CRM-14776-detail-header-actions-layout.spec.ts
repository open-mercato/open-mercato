import { test, expect, type Page } from '@playwright/test';
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth';
import { getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api';
import {
  createCompanyFixture,
  createDealFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures';

/**
 * TC-CRM-14776: header actions leave room for the record name.
 *
 * Injection widgets render as direct children of the actions row, so the test adds plain buttons there.
 */
async function expectNameToFitNextToManyActions(page: Page, path: string, name: string) {
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  const heading = page.getByRole('heading', { name, exact: true, level: 1 });
  await expect(heading).toBeVisible();
  const history = page.getByRole('button', { name: 'Version History' }).first();
  await expect(history).toBeVisible();

  await history.evaluate((button) => {
    for (let index = 1; index <= 8; index += 1) {
      const action = document.createElement('button');
      action.textContent = `Injected action ${index}`;
      action.className = 'whitespace-nowrap px-3';
      button.parentElement?.prepend(action);
    }
  });

  await expect
    .poll(() => heading.evaluate((element) => element.clientWidth > 0 && element.scrollWidth <= element.clientWidth))
    .toBe(true);
  const overflowing = await history.evaluate((button) => {
    const viewportWidth = document.documentElement.clientWidth;
    return Array.from(button.parentElement?.children ?? [])
      .filter((child) => child.getBoundingClientRect().right > viewportWidth).length;
  });
  expect(overflowing).toBe(0);
}

test.describe('TC-CRM-14776: detail header actions layout', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('keeps the company, person and deal name readable next to many injected actions', async ({ page, request }) => {
    const stamp = Date.now();
    const companyName = `Northwind Traders ${stamp}`;
    const personName = `Ada Lovelace ${stamp}`;
    const dealTitle = `Annual renewal ${stamp}`;
    let token: string | null = null;
    let companyId: string | null = null;
    let personId: string | null = null;
    let dealId: string | null = null;

    try {
      token = await getAuthToken(request);
      companyId = await createCompanyFixture(request, token, companyName);
      personId = await createPersonFixture(request, token, {
        firstName: 'Ada',
        lastName: 'Lovelace',
        displayName: personName,
        companyEntityId: companyId,
      });
      dealId = await createDealFixture(request, token, { title: dealTitle, companyIds: [companyId] });

      await login(page, 'admin');
      await expectNameToFitNextToManyActions(page, `/backend/customers/companies-v2/${companyId}`, companyName);
      await expectNameToFitNextToManyActions(page, `/backend/customers/people-v2/${personId}`, personName);
      await expectNameToFitNextToManyActions(page, `/backend/customers/deals/${dealId}`, dealTitle);
    } finally {
      await deleteEntityIfExists(request, token, '/api/customers/deals', dealId);
      await deleteEntityIfExists(request, token, '/api/customers/people', personId);
      await deleteEntityIfExists(request, token, '/api/customers/companies', companyId);
    }
  });
});
