import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { getAuthToken, apiRequest } from '@open-mercato/core/helpers/integration/api';
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth';
import { createCurrencyFixture, deleteCurrenciesEntityIfExists } from '@open-mercato/core/helpers/integration/currenciesFixtures';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { fillControlledInput } from '@open-mercato/core/helpers/integration/ui';
import {
  PROMOTIONS_PATH,
  createPromotionFixture,
  getPromotionDetail,
  promotionTreePath,
  uniqueStamp,
} from './helpers';
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers';

test.use({ locale: 'pl-PL', timezoneId: 'Europe/Warsaw' });

const windowDates = {
  startsAt: '2026-10-01T00:00:00.000Z',
  endsAt: '2026-10-31T23:59:59.999Z',
};
const currenciesPath = '/api/currencies/currencies';

function dateTrigger(page: Page, field: string) {
  return page.getByRole('button', { name: field, exact: true });
}

async function chooseDate(page: Page, field: string, day: string) {
  const trigger = dateTrigger(page, field);
  const calendar = page.getByRole('dialog');
  const dayButton = calendar.getByRole('button', { name: day, exact: true });
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (await dayButton.isVisible().catch(() => false)) break;
    await trigger.click({ timeout: 2_000 }).catch(() => {});
    if (await expect(dayButton).toBeVisible({ timeout: 1_500 }).then(() => true).catch(() => false)) break;
  }
  await expect(dayButton).toBeVisible({ timeout: 5_000 });
  await dayButton.click();
  await calendar.getByRole('button', { name: 'Zastosuj', exact: true }).click();
  await expect(calendar).toBeHidden({ timeout: 5_000 });
}

async function expectOctoberDates(page: Page) {
  await expect(dateTrigger(page, 'Zaczyna się')).toHaveText('1 paź 2026');
  await expect(dateTrigger(page, 'Kończy się')).toHaveText('31 paź 2026');
}

async function ensureUsdCurrency(request: APIRequestContext, token: string): Promise<string | null> {
  const options = await apiRequest(request, 'GET', `${currenciesPath}/options?limit=100`, { token });
  expect(options.ok()).toBeTruthy();
  const currencyOptions = await readJsonSafe<{ items: { value: string }[] }>(options);
  if (!currencyOptions?.items.some(({ value }) => value === 'USD')) {
    return createCurrencyFixture(request, token, { code: 'USD', name: 'US Dollar' });
  }
  return null;
}

async function deletePromotionBestEffort(request: APIRequestContext, token: string, promotionId: string | null) {
  if (!promotionId) return;
  try {
    const detail = await getPromotionDetail(request, token, promotionId);
    await apiRequest(request, 'DELETE', `${PROMOTIONS_PATH}?id=${promotionId}`, {
      token,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: detail.updatedAt },
    });
  } catch {
    // Best-effort cleanup so a closed request context on timeout never masks the real failure.
  }
}

test.describe('TC-PROM-085: Polish promotion form', () => {
  test('shows Polish rule validation feedback without internal references', async ({ page, request, baseURL }) => {
    const token = await getAuthToken(request, 'admin');
    const fixture = await createPromotionFixture(request, token);

    try {
      await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'pl' });
      await page.goto(`/backend/promotions/${fixture.id}`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByText('D-R4-27', { exact: false })).toHaveCount(0);
      await page.getByRole('button', { name: 'Dodaj korzyść', exact: true }).click();
      await page.getByRole('combobox', { name: 'Kod języka (np. en)' }).click();
      await page.getByRole('option', { name: 'pl', exact: true }).click();
      await page.getByRole('button', { name: 'Dodaj język', exact: true }).click();
      await page.getByPlaceholder('Tekst etykiety').fill('Rabat');

      const value = page.locator('label').filter({ hasText: /^Wartość$/ }).getByRole('textbox');
      for (const [input, message] of [
        ['-10', 'Wpisz liczbę nieujemną'],
        ['150', 'Rabat procentowy nie może przekraczać 100'],
      ]) {
        await value.fill(input);
        const [rejected] = await Promise.all([
          page.waitForResponse((response) =>
            new URL(response.url()).pathname === promotionTreePath(fixture.id) && response.request().method() === 'PUT',
          { timeout: 10_000 }),
          page.getByRole('button', { name: 'Zapisz reguły', exact: true }).click(),
        ]);
        expect(rejected.status()).toBe(422);
        await expect(page.getByText(message, { exact: false })).toBeVisible();
      }
    } finally {
      await deletePromotionBestEffort(request, token, fixture.id);
    }
  });

  test('persists comma decimals and October dates from the Polish create form', async ({ page, request, baseURL }) => {
    const token = await getAuthToken(request, 'admin');
    let promotionId: string | null = null;
    let currencyId: string | null = null;

    try {
      currencyId = await ensureUsdCurrency(request, token);
      await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'pl' });
      await page.clock.setFixedTime(new Date('2026-10-15T12:00:00.000Z'));

      const currenciesLoaded = page.waitForResponse(
        (response) => response.request().method() === 'GET' && new URL(response.url()).pathname === `${currenciesPath}/options`,
        { timeout: 10_000 },
      );
      await page.goto('/backend/promotions/create', { waitUntil: 'domcontentloaded' });
      await currenciesLoaded;

      const name = `QA PROM 085 ${uniqueStamp()}`;
      await fillControlledInput(page.getByRole('textbox', { name: /^Nazwa/ }), name);
      await chooseDate(page, 'Zaczyna się', 'czwartek, 1 października 2026');
      await chooseDate(page, 'Kończy się', 'sobota, 31 października 2026');

      const budget = page.getByRole('textbox', { name: 'Maksymalny budżet' });
      const currency = page.getByRole('combobox', { name: 'Waluta budżetu' });
      const savePromotion = page.getByRole('button', { name: 'Zapisz promocję', exact: true }).first();
      await fillControlledInput(budget, '1500,50');
      await currency.click();
      const usdOption = page.getByRole('option', { name: /^USD - / });
      await expect(usdOption).toBeVisible({ timeout: 5_000 });
      await usdOption.click();

      const [created] = await Promise.all([
        page.waitForResponse(
          (response) => new URL(response.url()).pathname === PROMOTIONS_PATH && response.request().method() === 'POST',
          { timeout: 10_000 },
        ),
        savePromotion.click(),
      ]);
      const createdBody = await created.json() as { id?: string };
      if (createdBody.id) promotionId = createdBody.id;
      expect(created.status(), 'the Polish create form accepts a comma budget').toBe(201);
      promotionId = expectId(promotionId, 'the create response identifies the promotion');
      await page.waitForURL(`**/backend/promotions/${promotionId}`, { timeout: 10_000 });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(budget).toHaveValue('1500,50');
      await expect(currency).toContainText('USD');
      await expectOctoberDates(page);
      expect(await getPromotionDetail(request, token, promotionId)).toMatchObject({
        ...windowDates,
        maxBudget: '1500.50',
        budgetCurrency: 'USD',
      });
    } finally {
      try {
        await deletePromotionBestEffort(request, token, promotionId);
      } finally {
        await deleteCurrenciesEntityIfExists(request, token, currenciesPath, currencyId).catch(() => {});
      }
    }
  });

  test('persists comma benefit rules and rejects mixed separators at mobile width', async ({ page, request, baseURL }) => {
    const token = await getAuthToken(request, 'admin');
    let promotionId: string | null = null;
    let currencyId: string | null = null;

    try {
      currencyId = await ensureUsdCurrency(request, token);
      const fixture = await createPromotionFixture(request, token, {
        ...windowDates,
        maxBudget: '1500.50',
        budgetCurrency: 'USD',
      });
      promotionId = fixture.id;

      await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'pl' });
      await page.clock.setFixedTime(new Date('2026-10-15T12:00:00.000Z'));
      await page.goto(`/backend/promotions/${promotionId}`, { waitUntil: 'domcontentloaded' });

      const budget = page.getByRole('textbox', { name: 'Maksymalny budżet' });
      const savePromotion = page.getByRole('button', { name: 'Zapisz promocję', exact: true }).first();
      await expect(budget).toHaveValue('1500,50');
      await expectOctoberDates(page);

      await page.getByRole('button', { name: 'Dodaj korzyść', exact: true }).click();
      const value = page.locator('label').filter({ hasText: /^Wartość$/ }).getByRole('textbox');
      await value.fill('10,5');
      await page.getByRole('combobox', { name: 'Kod języka (np. en)' }).click();
      await page.getByRole('option', { name: 'pl', exact: true }).click();
      await page.getByRole('button', { name: 'Dodaj język', exact: true }).click();
      await page.getByPlaceholder('Tekst etykiety').fill('Rabat październikowy');
      const treePath = promotionTreePath(promotionId);
      const [savedTree] = await Promise.all([
        page.waitForResponse((response) =>
          new URL(response.url()).pathname === treePath && response.request().method() === 'PUT',
        { timeout: 10_000 }),
        page.getByRole('button', { name: 'Zapisz reguły', exact: true }).click(),
      ]);
      expect(savedTree.ok(), 'the rule tree accepts a comma benefit').toBeTruthy();
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(value).toHaveValue('10,5');
      await expect(page.getByText('Rabat 10,5% — każda pozycja', { exact: true })).toBeVisible();
      await expect(budget).toHaveValue('1500,50');
      await expectOctoberDates(page);
      expect(await getPromotionDetail(request, token, promotionId)).toMatchObject({
        ...windowDates,
        maxBudget: '1500.50',
        budgetCurrency: 'USD',
        ruleGroupTree: { benefits: [{ config: { value: '10.5' } }] },
      });

      await page.setViewportSize({ width: 390, height: 844 });
      await expectOctoberDates(page);
      await expect(budget).toBeVisible();
      const budgetBounds = await budget.boundingBox();
      expect(budgetBounds?.x).toBeGreaterThanOrEqual(0);
      expect(budgetBounds && budgetBounds.x + budgetBounds.width).toBeLessThanOrEqual(390);
      await budget.fill('1,500.50');
      await savePromotion.scrollIntoViewIfNeeded();
      const [rejected] = await Promise.all([
        page.waitForResponse(
          (response) => new URL(response.url()).pathname === PROMOTIONS_PATH && response.request().method() === 'PUT',
          { timeout: 10_000 },
        ),
        savePromotion.click(),
      ]);
      expect(rejected.status()).toBe(400);
      await expect(page.getByText('Wpisz liczbę nieujemną', { exact: true })).toBeVisible();
      await expect(page.getByText('Must be a non-negative decimal string', { exact: true })).toHaveCount(0);
      await expect(budget).toHaveValue('1,500.50');
      await expect(budget).toHaveAttribute('aria-invalid', 'true');
      await expect(budget).toHaveAttribute('aria-description', /Wpisz liczbę nieujemną/);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(budget).toHaveValue('1500,50');
      await expect(value).toHaveValue('10,5');
      await expectOctoberDates(page);
    } finally {
      try {
        await deletePromotionBestEffort(request, token, promotionId);
      } finally {
        await deleteCurrenciesEntityIfExists(request, token, currenciesPath, currencyId).catch(() => {});
      }
    }
  });

  test('shows October 31 for a persisted UTC end-of-day timestamp', async ({ page, request, baseURL }) => {
    const token = await getAuthToken(request, 'admin');
    const fixture = await createPromotionFixture(request, token, windowDates);

    try {
      await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'pl' });
      await page.goto(`/backend/promotions/${fixture.id}`, { waitUntil: 'domcontentloaded' });
      await expectOctoberDates(page);
    } finally {
      await deletePromotionBestEffort(request, token, fixture.id);
    }
  });

  test('keeps tier controls reachable and persists mobile edits in Polish', async ({ page, request, baseURL }) => {
    const token = await getAuthToken(request, 'admin');
    let promotionId: string | null = null;
    let currencyId: string | null = null;

    try {
      currencyId = await ensureUsdCurrency(request, token);

      const fixture = await createPromotionFixture(request, token, { eligibleCurrencies: ['USD'] });
      promotionId = fixture.id;
      const treePath = promotionTreePath(promotionId);
      const seeded = await apiRequest(request, 'PUT', treePath, {
        token,
        data: {
          updatedAt: fixture.updatedAt,
          root: {
            id: fixture.rootGroupId,
            operator: 'and',
            sortOrder: 0,
            rules: [],
            benefits: [{
              benefitType: 'tiered_discount',
              appliesTo: 'order',
              config: {
                tiers: [
                  { threshold: '1500.50', discountType: 'percentage', value: '10.50' },
                  { threshold: '2000.00', discountType: 'fixed', value: '2.50' },
                ],
                labels: { pl: 'Progi QA' },
              },
            }],
            children: [],
          },
        },
      });
      expect(seeded.status(), 'create independent tiered-discount fixture').toBe(200);

      await page.setViewportSize({ width: 375, height: 812 });
      await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'pl' });
      await page.goto(`/backend/promotions/${promotionId}`, { waitUntil: 'domcontentloaded' });
      const thresholds = page.getByRole('textbox', { name: 'Próg (netto)', exact: true });
      const values = page.getByRole('textbox', { name: 'Wartość', exact: true });
      const discountTypes = page.locator('label').filter({ hasText: /^Typ rabatu/ }).getByRole('combobox');
      const removeTier = page.getByRole('button', { name: 'Usuń poziom', exact: true });
      for (const controls of [thresholds, values, discountTypes, removeTier]) {
        await expect(controls).toHaveCount(2);
        for (const control of await controls.all()) {
          await expect(control).toBeVisible();
          const bounds = await control.boundingBox();
          expect(bounds?.x, 'tier control starts inside the mobile viewport').toBeGreaterThanOrEqual(0);
          expect(bounds && bounds.x + bounds.width, 'tier control ends inside the mobile viewport').toBeLessThanOrEqual(375);
        }
      }
      await expect(thresholds.first()).toHaveValue('1500,50');
      await expect(values.first()).toHaveValue('10,50');
      await thresholds.first().fill('1600,25');
      await values.first().fill('12,50');
      await discountTypes.first().click();
      await page.getByRole('option', { name: 'Kwota stała', exact: true }).click();
      await expect(discountTypes.first()).toContainText('Kwota stała');
      await removeTier.last().click();
      await expect(thresholds).toHaveCount(1);
      await expect(removeTier).toBeDisabled();

      const [saved] = await Promise.all([
        page.waitForResponse(
          (response) => new URL(response.url()).pathname === treePath && response.request().method() === 'PUT',
          { timeout: 10_000 },
        ),
        page.getByRole('button', { name: 'Zapisz reguły', exact: true }).click(),
      ]);
      expect(saved.status(), 'save mobile tier edits').toBe(200);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(thresholds).toHaveCount(1);
      await expect(thresholds).toHaveValue('1600,25');
      await expect(values).toHaveValue('12,50');
      await expect(discountTypes).toContainText('Kwota stała');
      await expect(removeTier).toBeDisabled();
      const detail = await getPromotionDetail(request, token, promotionId);
      expect(detail.ruleGroupTree?.benefits).toHaveLength(1);
      expect(detail.ruleGroupTree?.benefits[0].config.tiers).toEqual([
        { threshold: '1600.25', discountType: 'fixed', value: '12.50' },
      ]);
    } finally {
      try {
        await deletePromotionBestEffort(request, token, promotionId);
      } finally {
        await deleteCurrenciesEntityIfExists(request, token, currenciesPath, currencyId).catch(() => {});
      }
    }
  });
});
