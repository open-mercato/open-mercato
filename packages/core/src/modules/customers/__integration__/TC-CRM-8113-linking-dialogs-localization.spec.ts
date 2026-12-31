import { expect, test, type Locator, type Page } from '@playwright/test';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth';
import {
  createCompanyFixture,
  createDealFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures';

/**
 * TC-CRM-8113: CRM linking dialogs use Polish translations, proper company noun,
 * accusative confirm button grammar, and keep their footer inset (#8113).
 */
const DIALOG_FOOTER = 'xpath=ancestor::*[@data-slot="dialog-footer"][1]';
const MIN_HORIZONTAL_INSET_PX = 16;
const MIN_BOTTOM_INSET_PX = 12;

type Box = { x: number; y: number; width: number; height: number };

async function boxOf(locator: Locator, label: string): Promise<Box> {
  const box = await locator.boundingBox();
  expect(box, `${label} should have a bounding box`).not.toBeNull();
  return box!;
}

async function expectLocalizedFooterInset(
  page: Page,
  dialog: Locator,
  expectedCounter: string,
  expectedConfirmLabel: string,
  label: string,
) {
  const footer = dialog.getByRole('button', { name: 'Anuluj', exact: true }).locator(DIALOG_FOOTER);
  const count = footer.getByText(expectedCounter, { exact: true });
  const confirmButton = footer.getByRole('button', { name: expectedConfirmLabel, exact: true });
  await expect(count).toBeVisible();
  await expect(confirmButton).toBeVisible();

  const [dialogBox, footerBox, countBox, buttonBox] = await Promise.all([
    boxOf(dialog, `${label}: dialog`),
    boxOf(footer, `${label}: footer`),
    boxOf(count, `${label}: counter`),
    boxOf(confirmButton, `${label}: confirm button`),
  ]);

  const dialogRight = dialogBox.x + dialogBox.width;
  const dialogBottom = dialogBox.y + dialogBox.height;

  expect(footerBox.x, `${label}: footer left edge inside dialog`).toBeGreaterThanOrEqual(dialogBox.x - 1);
  expect(footerBox.x + footerBox.width, `${label}: footer right edge inside dialog`).toBeLessThanOrEqual(dialogRight + 1);
  expect(Math.abs(footerBox.width - dialogBox.width), `${label}: footer spans dialog width`).toBeLessThanOrEqual(2);

  expect(countBox.x - dialogBox.x, `${label}: counter left inset`).toBeGreaterThanOrEqual(MIN_HORIZONTAL_INSET_PX);
  expect(dialogRight - (buttonBox.x + buttonBox.width), `${label}: confirm button right inset`).toBeGreaterThanOrEqual(MIN_HORIZONTAL_INSET_PX);
  expect(dialogBottom - (buttonBox.y + buttonBox.height), `${label}: confirm button bottom inset`).toBeGreaterThanOrEqual(MIN_BOTTOM_INSET_PX);

  const pageOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(pageOverflow, `${label}: no horizontal page overflow`).toBeLessThanOrEqual(0);
}

test.describe('TC-CRM-8113: CRM linking dialogs localization and footer inset', () => {
  test('renders Polish counter, link settings, company noun, confirm grammar, and inset footer', async ({
    page,
    request,
    baseURL,
  }) => {
    test.slow();

    const stamp = Date.now();
    const personOneName = `QA Link One ${stamp}`;
    const personTwoName = `QA Link Two ${stamp}`;
    const companyTwoName = `QA Link Company Two ${stamp}`;
    let adminToken: string | null = null;
    let companyOneId: string | null = null;
    let companyTwoId: string | null = null;
    let personOneId: string | null = null;
    let personTwoId: string | null = null;
    let dealId: string | null = null;

    try {
      adminToken = await getAuthToken(request, 'admin');
      companyOneId = await createCompanyFixture(request, adminToken, `QA Link Company One ${stamp}`);
      companyTwoId = await createCompanyFixture(request, adminToken, companyTwoName);
      personOneId = await createPersonFixture(request, adminToken, {
        firstName: 'QA Link',
        lastName: `One ${stamp}`,
        displayName: personOneName,
      });
      personTwoId = await createPersonFixture(request, adminToken, {
        firstName: 'QA Link',
        lastName: `Two ${stamp}`,
        displayName: personTwoName,
      });
      dealId = await createDealFixture(request, adminToken, {
        title: `QA Link Deal ${stamp}`,
        companyIds: [companyOneId],
      });

      const resolvedBaseUrl = baseURL ?? new URL(process.env.PLAYWRIGHT_BASE_URL ?? 'http://127.0.0.1:3000').origin;
      await setAuthSessionCookies(page, adminToken, { baseUrl: resolvedBaseUrl, locale: 'pl' });
      await page.setViewportSize({ width: 1280, height: 900 });

      // 1) Company -> People linking dialog in Polish.
      await page.goto(`/backend/customers/companies-v2/${companyOneId}?tab=people`, {
        waitUntil: 'domcontentloaded',
      });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 15_000 });
      await page.getByRole('button', { name: 'Podepnij istniejącą osobę', exact: true }).click();
      const peopleDialog = page.getByRole('dialog', { name: 'Powiąż osoby' });
      await expect(peopleDialog).toBeVisible();
      await expectLocalizedFooterInset(
        page,
        peopleDialog,
        'Wybrano 0 osób',
        'Powiąż osobę',
        'company-people-0',
      );

      const searchPeople = peopleDialog.getByPlaceholder('Szukaj wszystkich osób…');
      await searchPeople.fill(`QA Link One ${stamp}`);
      const personOneRow = peopleDialog.getByRole('button', { name: new RegExp(personOneName) }).first();
      await expect(personOneRow).toBeVisible();
      await personOneRow.click();
      await expect(personOneRow).toHaveAttribute('aria-pressed', 'true');
      await expectLocalizedFooterInset(
        page,
        peopleDialog,
        'Wybrano 1 osobę',
        'Powiąż osobę',
        'company-people-1',
      );

      await expect(peopleDialog.getByText('Ustawienia powiązania', { exact: true })).toBeVisible();
      await expect(peopleDialog.getByText('Rola w firmie', { exact: true })).toBeVisible();
      await expect(peopleDialog.getByText('Ustaw jako GŁÓWNY kontakt', { exact: true })).toBeVisible();
      await expect(
        peopleDialog.getByText('Pojawi się na górze listy kontaktów firmy', { exact: true }),
      ).toBeVisible();
      await expect(peopleDialog.getByText('Role at company')).toHaveCount(0);
      await expect(peopleDialog.getByText('Set as PRIMARY contact')).toHaveCount(0);
      await expect(peopleDialog.getByText('Will appear at the top of company contacts')).toHaveCount(0);

      await searchPeople.fill(`QA Link Two ${stamp}`);
      const personTwoRow = peopleDialog.getByRole('button', { name: new RegExp(personTwoName) }).first();
      await expect(personTwoRow).toBeVisible();
      await personTwoRow.click();
      await expect(peopleDialog.getByText('Wybrano 2 osoby', { exact: true })).toBeVisible();

      await peopleDialog.getByRole('button', { name: 'Anuluj', exact: true }).click();
      await expect(peopleDialog).toBeHidden();
      await expect(page.getByRole('button', { name: 'Podepnij istniejącą osobę', exact: true })).toBeFocused();

      // 2) Deal -> Companies linking dialog in Polish.
      await page.goto(`/backend/customers/deals/${dealId}?tab=companies`, {
        waitUntil: 'domcontentloaded',
      });
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 15_000 });
      await page.getByRole('button', { name: 'Zarządzaj powiązaniami', exact: true }).click();
      const companiesDialog = page.getByRole('dialog', { name: 'Powiąż firmy' });
      await expect(companiesDialog).toBeVisible();
      await expect(
        companiesDialog.getByText('Powiąż istniejącą firmę z tą szansą', { exact: true }),
      ).toBeVisible();
      await expectLocalizedFooterInset(
        page,
        companiesDialog,
        'Wybrano 1 firmę',
        'Powiąż firmę',
        'deal-companies-1',
      );
      await expect(companiesDialog.getByRole('button', { name: 'Powiąż firma' })).toHaveCount(0);
      await expect(companiesDialog.getByText(/person selected|people selected|Wybrano \d+ osob/i)).toHaveCount(0);

      const searchCompanies = companiesDialog.getByPlaceholder('Szukaj wszystkich firm…');
      await searchCompanies.fill(companyTwoName);
      const companyTwoRow = companiesDialog.getByRole('button', { name: new RegExp(companyTwoName) }).first();
      await expect(companyTwoRow).toBeVisible();
      await companyTwoRow.click();
      await expect(companyTwoRow).toHaveAttribute('aria-pressed', 'true');
      await expectLocalizedFooterInset(
        page,
        companiesDialog,
        'Wybrano 2 firmy',
        'Powiąż firmę',
        'deal-companies-2',
      );

      await companiesDialog.getByRole('button', { name: 'Anuluj', exact: true }).click();
      await expect(companiesDialog).toBeHidden();
      await expect(page.getByRole('button', { name: 'Zarządzaj powiązaniami', exact: true })).toBeFocused();
    } finally {
      await page.context().clearCookies({ name: 'locale' }).catch(() => {});
      await deleteEntityIfExists(request, adminToken, '/api/customers/deals', dealId);
      await deleteEntityIfExists(request, adminToken, '/api/customers/people', personTwoId);
      await deleteEntityIfExists(request, adminToken, '/api/customers/people', personOneId);
      await deleteEntityIfExists(request, adminToken, '/api/customers/companies', companyTwoId);
      await deleteEntityIfExists(request, adminToken, '/api/customers/companies', companyOneId);
    }
  });
});
