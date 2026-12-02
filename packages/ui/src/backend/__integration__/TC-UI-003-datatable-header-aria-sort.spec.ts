import { expect, test, type Page } from '@playwright/test';
import { login } from '@open-mercato/core/helpers/integration/auth';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures';

async function expectSortAnnouncements(page: Page, firstColumn: string, secondColumn: string) {
  const table = page.getByRole('table');
  const headers = table.getByRole('columnheader');
  const announcedHeaders = table.locator('thead th[aria-sort]');
  const firstSortButton = table.getByRole('button', { name: firstColumn, exact: true });
  const secondSortButton = table.getByRole('button', { name: secondColumn, exact: true });
  const firstHeader = headers.filter({ has: firstSortButton });
  const secondHeader = headers.filter({ has: secondSortButton });

  await expect(firstHeader).toBeVisible();
  await expect(secondHeader).toBeVisible();

  const initialSort = await firstHeader.getAttribute('aria-sort');
  const expectedCycle: Array<'ascending' | 'descending' | null> =
    initialSort === 'ascending'
      ? ['descending', null, 'ascending']
      : initialSort === 'descending'
        ? [null, 'ascending', 'descending']
        : ['ascending', 'descending', null];

  for (const expectedSort of expectedCycle) {
    await firstHeader.getByRole('button', { name: firstColumn, exact: true }).click();
    if (expectedSort === null) {
      await expect(firstHeader).not.toHaveAttribute('aria-sort');
      await expect(announcedHeaders).toHaveCount(0);
    } else {
      await expect(firstHeader).toHaveAttribute('aria-sort', expectedSort);
      await expect(announcedHeaders).toHaveCount(1);
    }
    await expect(secondHeader).not.toHaveAttribute('aria-sort');
  }

  await secondHeader.getByRole('button', { name: secondColumn, exact: true }).click();
  await expect(secondHeader).toHaveAttribute('aria-sort', 'ascending');
  await expect(firstHeader).not.toHaveAttribute('aria-sort');
  await expect(announcedHeaders).toHaveCount(1);
  await expect(table.locator('thead th[role="button"]')).toHaveCount(0);
}

test('TC-UI-003: DataTable sortable headers announce their sort state through aria-sort', async ({ page, request }) => {
  const token = await getAuthToken(request, 'admin');
  const prefix = `TC-UI-003 ${Date.now()}`;
  const companyIds: string[] = [];
  try {
    companyIds.push(await createCompanyFixture(request, token, `${prefix} Alpha`));
    companyIds.push(await createCompanyFixture(request, token, `${prefix} Beta`));

    await login(page, 'admin');
    await page.goto(`/backend/customers/companies?search=${encodeURIComponent(prefix)}`);
    await expect(page.getByText(`${prefix} Alpha`)).toBeVisible();

    await expectSortAnnouncements(page, 'Name', 'Email');

    await page.goto('/backend/roles');
    await expect(page.getByRole('row').nth(1)).toBeVisible();
    await expectSortAnnouncements(page, 'Role', 'Users');
  } finally {
    for (const id of companyIds) {
      await deleteEntityIfExists(request, token, '/api/customers/companies', id);
    }
  }
});
