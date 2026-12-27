import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Locator, type Page, type TestInfo } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth';
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  createCompanyFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures';
import {
  createRandomCurrencyFixture,
  deleteCurrenciesEntityIfExists,
} from '@open-mercato/core/helpers/integration/currenciesFixtures';
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers';
import { openCreditTab, uniqueStamp } from './helpers';
import {
  CREDIT_ACCOUNTS_PATH,
  cleanupScopedActor,
  createCreditAccountViaApi,
  createScopedActor,
  deleteCreditAccountsInDb,
  listCreditAccounts,
  seedLedgerEntries,
  type ScopedActor,
} from './creditAccountFixtures';

export const integrationMeta = { dependsOnModules: ['customer_groups', 'customers', 'currencies', 'sales'] };

const CURRENCIES_PATH = '/api/currencies/currencies';
const COMPANIES_PATH = '/api/customers/companies';
const PEOPLE_PATH = '/api/customers/people';

/**
 * TC-CGRP-037: Release 5 step CG4 — the Credit tab on the customer company and person pages
 * (`widgets/injection/credit-panel.tsx`, spots `detail:customers.company:tabs` and
 * `detail:customers.person:tabs`).
 *
 * Covers spec §13 "UI paths (Release 5)": the empty state and create, an adjustment with the
 * undo bar, a decimal comma under the Polish locale and the prepaid warning, the
 * `available < 0` warning, an empty limit refused without a PUT (#9391 item 1), the shared
 * conflict bar on a stale edit, a long unbroken hold reason at 390 px (#9391 item 2), a release
 * entry with its translated reason and order link, company-first handling on person pages, and
 * the read-only and no-adjust views of scoped operators (D-R5-7).
 *
 * Source: .ai/specs/2026-08-14-customer-groups-and-b2b-terms.md §7.3, §13, §17 Epic E.
 */

async function attachScreenshot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  const body = await page.screenshot({ fullPage: false });
  await testInfo.attach(name, { body, contentType: 'image/png' });
}

async function dismissGdprNotice(page: Page): Promise<void> {
  const notice = page.getByTestId('enterprise-gdpr-notice');
  if (await notice.isVisible().catch(() => false)) {
    await notice.getByRole('button', { name: 'Acknowledge' }).click();
    await expect(notice).toHaveCount(0);
  }
}

async function openCustomerCredit(page: Page, path: string, tabLabel = 'Credit', activityLabel = 'Activity'): Promise<void> {
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await openCreditTab(page, tabLabel, activityLabel);
  await dismissGdprNotice(page);
}

function accountCard(page: Page, accountId: string): Locator {
  return page.getByTestId(`credit-account-${accountId}`);
}

async function fillCrudField(dialog: Locator, fieldId: string, value: string): Promise<void> {
  const input = dialog.locator(`[data-crud-field-id="${fieldId}"]`).locator('input, textarea').first();
  await input.fill(value);
}

async function readAccount(request: APIRequestContext, token: string, accountId: string) {
  const { items } = await listCreditAccounts(request, token, `id=${accountId}`);
  return items[0] ?? null;
}

async function adjustViaApi(
  request: APIRequestContext,
  token: string,
  accountId: string,
  amount: { amount: string; currencyCode: string },
): Promise<void> {
  const response = await apiRequest(request, 'POST', `${CREDIT_ACCOUNTS_PATH}/${accountId}/adjust`, {
    token,
    data: { amount, note: 'QA seed exposure', idempotencyKey: randomUUID() },
  });
  expect(response.status(), 'seed adjustment should be 200').toBe(200);
}

test.describe('TC-CGRP-037: credit panel on customer pages', () => {
  test('credit sections receive the viewed customer after a successful read', async ({ page, request }, testInfo) => {
    test.setTimeout(60_000);
    const token = await getAuthToken(request, 'admin');
    const companyId = await createCompanyFixture(request, token, `QA Credit section ${uniqueStamp()}`);
    try {
      await page.addInitScript(() => {
        const widgetId = 'customer_groups.injection.credit-section-probe';
        const moduleId = 'customer_groups';
        const appendFixture = (name: string, fixture: object) => {
          let registry: unknown[] | undefined;
          Object.defineProperty(window, name, {
            configurable: true,
            get: () => registry,
            set: (entries: unknown[]) => {
              registry = entries.includes(fixture) ? entries : [...entries, fixture];
            },
          });
        };
        appendFixture('__openMercatoCoreInjectionTables__', {
          moduleId, table: { 'detail:customer_groups.credit:sections': [widgetId] },
        });
        appendFixture('__openMercatoCoreInjectionWidgetEntries__', {
          moduleId, key: widgetId, widgetId, source: 'app',
          loader: async () => ({
            metadata: { id: widgetId, title: 'Credit section probe', features: ['customer_groups.credit.view'] },
            Widget: ({ context }: { context: { customerId: string } }) => `Credit section for ${context.customerId}`,
          }),
        });
      });
      await setAuthSessionCookies(page, token, { locale: 'en' });
      await openCustomerCredit(page, `/backend/customers/companies-v2/${companyId}`);
      await expect(page.getByText('No credit account', { exact: true })).toBeVisible();
      const panel = page.getByRole('tabpanel', { name: 'Credit', exact: true });
      await expect(panel).toContainText(`Credit section for ${companyId}`);
      await testInfo.attach('company-credit-section', { body: await panel.screenshot(), contentType: 'image/png' });
    } finally {
      await deleteEntityIfExists(request, token, COMPANIES_PATH, companyId);
    }
  });

  test('company: create, adjust with undo bar, decimal comma, warnings, edit validation, conflict and hold', async ({
    page,
    request,
  }, testInfo) => {
    test.setTimeout(300_000);
    const adminToken = await getAuthToken(request, 'admin');
    const stamp = uniqueStamp();
    const currencyIds: string[] = [];
    const accountIds: string[] = [];
    let companyId: string | null = null;

    try {
      const currency = await createRandomCurrencyFixture(request, adminToken, { name: `QA CGRP 037 ${stamp}`, decimalPlaces: 2 });
      currencyIds.push(currency.id);
      const secondCurrency = await createRandomCurrencyFixture(request, adminToken, {
        name: `QA CGRP 037 B ${stamp}`,
        decimalPlaces: 2,
      });
      currencyIds.push(secondCurrency.id);
      companyId = await createCompanyFixture(request, adminToken, `QA CGRP 037 Company ${stamp}`);
      const companyPath = `/backend/customers/companies-v2/${companyId}`;

      await setAuthSessionCookies(page, adminToken, { locale: 'en' });
      await openCustomerCredit(page, companyPath);
      await expect(page.getByText('No credit account', { exact: true })).toBeVisible({ timeout: 20_000 });
      await expect(
        page.getByText('Payments are not settled automatically. Record a received payment as a negative adjustment.'),
      ).toBeVisible();
      await attachScreenshot(page, testInfo, 'company-empty-desktop');

      await page.getByRole('button', { name: 'Create credit account' }).click();
      const createDialog = page.getByRole('dialog', { name: 'Create credit account' });
      await expect(createDialog).toBeVisible();
      await fillCrudField(createDialog, 'currencyCode', currency.code.toLowerCase());
      await fillCrudField(createDialog, 'creditLimit', '1000');
      await createDialog.getByRole('button', { name: 'Create', exact: true }).click();
      await expect(createDialog).toHaveCount(0, { timeout: 15_000 });

      const { items: created } = await listCreditAccounts(request, adminToken, `customerId=${companyId}`);
      expect(created, 'the UI-created account is readable through the API').toHaveLength(1);
      const accountId = created[0].id;
      accountIds.push(accountId);
      const card = accountCard(page, accountId);
      await expect(card.getByTestId('credit-account-exposure')).toContainText('0');
      await expect(card.getByTestId('credit-account-limit')).toContainText('1,000');
      await expect(card.getByTestId('credit-account-available')).toContainText('1,000');

      await card.getByRole('button', { name: 'Post credit adjustment' }).click();
      const adjustDialog = page.getByRole('dialog', { name: 'Post credit adjustment' });
      await fillCrudField(adjustDialog, 'amount', '150');
      await fillCrudField(adjustDialog, 'note', `QA goodwill ${stamp}`);
      await adjustDialog.getByRole('button', { name: 'Post adjustment' }).click();
      await expect(adjustDialog).toHaveCount(0, { timeout: 15_000 });
      await expect(page.getByRole('status').filter({ hasText: 'Last operation:' })).toBeVisible({ timeout: 10_000 });
      await expect(card.getByTestId('credit-account-exposure')).toContainText('150');
      await card.getByRole('button', { name: 'Show ledger' }).click();
      const adjustRow = card.getByRole('row').filter({ hasText: `QA goodwill ${stamp}` });
      await expect(adjustRow).toBeVisible({ timeout: 15_000 });
      await expect(adjustRow.getByText('Adjustment', { exact: true })).toBeVisible();

      await setAuthSessionCookies(page, adminToken, { locale: 'pl' });
      await openCustomerCredit(page, companyPath, 'Kredyt', 'Aktywność');
      await accountCard(page, accountId).getByRole('button', { name: 'Zaksięguj korektę kredytu' }).click();
      const plAdjust = page.getByRole('dialog', { name: 'Zaksięguj korektę kredytu' });
      await fillCrudField(plAdjust, 'amount', '-1200,50');
      await fillCrudField(plAdjust, 'note', `QA payment ${stamp}`);
      await plAdjust.getByRole('button', { name: 'Zaksięguj korektę' }).click();
      await expect(plAdjust).toHaveCount(0, { timeout: 15_000 });
      await expect(accountCard(page, accountId).getByTestId('credit-account-warning-prepaid')).toBeVisible({ timeout: 15_000 });
      const prepaid = await readAccount(request, adminToken, accountId);
      expect(prepaid?.exposure).toEqual({ amount: '-1050.5', currencyCode: currency.code });
      await attachScreenshot(page, testInfo, 'company-prepaid-pl-desktop');

      await setAuthSessionCookies(page, adminToken, { locale: 'en' });
      const secondAccount = await createCreditAccountViaApi(request, adminToken, {
        customerId: companyId,
        amount: '500',
        currencyCode: secondCurrency.code,
      });
      accountIds.push(secondAccount.id);
      await adjustViaApi(request, adminToken, secondAccount.id, { amount: '200', currencyCode: secondCurrency.code });

      await openCustomerCredit(page, companyPath);
      const secondCard = accountCard(page, secondAccount.id);
      await expect(secondCard).toBeVisible({ timeout: 20_000 });

      const putRequests: string[] = [];
      page.on('request', (sent) => {
        if (sent.method() === 'PUT' && sent.url().includes(CREDIT_ACCOUNTS_PATH)) putRequests.push(sent.url());
      });
      await secondCard.getByRole('button', { name: 'Edit credit account' }).click();
      let editDialog = page.getByRole('dialog', { name: 'Edit credit account' });
      await fillCrudField(editDialog, 'creditLimit', '');
      await editDialog.getByRole('button', { name: 'Save' }).click();
      await expect(editDialog.locator('[data-crud-field-id="creditLimit"]')).toContainText(/limit|required/i);
      expect(putRequests, 'an empty limit never reaches the server').toHaveLength(0);
      await fillCrudField(editDialog, 'creditLimit', '0');
      await editDialog.getByRole('button', { name: 'Save' }).click();
      await expect(editDialog).toHaveCount(0, { timeout: 15_000 });
      await expect(secondCard.getByTestId('credit-account-warning-below-zero')).toBeVisible({ timeout: 15_000 });
      await attachScreenshot(page, testInfo, 'company-available-below-zero-desktop');

      await secondCard.getByRole('button', { name: 'Edit credit account' }).click();
      editDialog = page.getByRole('dialog', { name: 'Edit credit account' });
      await expect(editDialog).toBeVisible();
      const beforeConflict = await readAccount(request, adminToken, secondAccount.id);
      const concurrent = await apiRequest(request, 'PUT', CREDIT_ACCOUNTS_PATH, {
        token: adminToken,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: new Date(beforeConflict!.updated_at as string).toISOString() },
        data: {
          id: secondAccount.id,
          creditLimit: { amount: '777', currencyCode: secondCurrency.code },
          isOnHold: false,
          holdReason: null,
        },
      });
      expect(concurrent.status(), 'the concurrent API update should succeed').toBe(200);
      await fillCrudField(editDialog, 'creditLimit', '555');
      await editDialog.getByRole('button', { name: 'Save' }).click();
      await expect(page.getByTestId('record-conflict-banner')).toBeVisible({ timeout: 15_000 });
      const afterConflict = await readAccount(request, adminToken, secondAccount.id);
      expect(afterConflict?.creditLimit).toEqual({ amount: '777', currencyCode: secondCurrency.code });

      await page.setViewportSize({ width: 390, height: 844 });
      await openCustomerCredit(page, companyPath);
      const narrowCard = accountCard(page, secondAccount.id);
      await expect(narrowCard).toBeVisible({ timeout: 20_000 });
      await narrowCard.getByRole('button', { name: 'Edit credit account' }).click();
      editDialog = page.getByRole('dialog', { name: 'Edit credit account' });
      await editDialog.locator('[data-crud-field-id="isOnHold"]').getByRole('checkbox').check();
      await fillCrudField(editDialog, 'holdReason', 'x'.repeat(400));
      await editDialog.getByRole('button', { name: 'Save' }).click();
      await expect(editDialog).toHaveCount(0, { timeout: 15_000 });
      await expect(narrowCard.getByText('On hold', { exact: true })).toBeVisible({ timeout: 15_000 });
      const overflows = await page.evaluate(() => {
        const root = document.scrollingElement;
        return root ? root.scrollWidth > root.clientWidth : false;
      });
      expect(overflows, 'a long unbroken hold reason must not cause sideways scroll at 390 px').toBe(false);
      await attachScreenshot(page, testInfo, 'company-on-hold-390');
    } finally {
      if (companyId) {
        const { items: leftovers } = await listCreditAccounts(request, adminToken, `customerId=${companyId}`).catch(() => ({ items: [] }));
        accountIds.push(...leftovers.map((account) => account.id));
      }
      await deleteCreditAccountsInDb(accountIds);
      await deleteEntityIfExists(request, adminToken, COMPANIES_PATH, companyId);
      for (const currencyId of currencyIds) {
        await deleteCurrenciesEntityIfExists(request, adminToken, CURRENCIES_PATH, currencyId);
      }
    }
  });

  test('ledger release entry shows its translated reason and links the order', async ({ page, request }, testInfo) => {
    test.setTimeout(180_000);
    const adminToken = await getAuthToken(request, 'admin');
    const { tenantId, organizationId } = getTokenContext(adminToken);
    const stamp = uniqueStamp();
    let currencyId: string | null = null;
    let companyId: string | null = null;
    let accountId: string | null = null;

    try {
      const currency = await createRandomCurrencyFixture(request, adminToken, { name: `QA CGRP 037 L ${stamp}`, decimalPlaces: 2 });
      currencyId = currency.id;
      companyId = await createCompanyFixture(request, adminToken, `QA CGRP 037 Ledger ${stamp}`);
      accountId = (await createCreditAccountViaApi(request, adminToken, {
        customerId: companyId,
        amount: '1000',
        currencyCode: currency.code,
      })).id;
      const reserveId = randomUUID();
      const orderId = randomUUID();
      await seedLedgerEntries({
        tenantId,
        organizationId,
        accountId,
        currencyCode: currency.code,
        stamp,
        entries: [
          { id: reserveId, type: 'reserve', amount: '300', balance: '300', note: null, minutesAgo: 10, sourceType: 'checkout', linkedOrderId: orderId },
          { type: 'release', amount: '-300', balance: '0', note: 'order_cancelled', minutesAgo: 5, sourceType: 'checkout', relatedEntryId: reserveId },
        ],
      });

      await setAuthSessionCookies(page, adminToken, { locale: 'en' });
      await openCustomerCredit(page, `/backend/customers/companies-v2/${companyId}`);
      const card = accountCard(page, accountId);
      await card.getByRole('button', { name: 'Show ledger' }).click();
      const releaseRow = card.getByRole('row').filter({ hasText: 'Order cancelled' });
      await expect(releaseRow).toBeVisible({ timeout: 15_000 });
      await expect(releaseRow.getByText('Release', { exact: true })).toBeVisible();
      await expect(releaseRow.getByRole('link', { name: 'View order' })).toHaveAttribute('href', `/backend/sales/orders/${orderId}`);
      await expect(card.getByRole('row').filter({ hasText: 'order_cancelled' })).toHaveCount(0);
      await attachScreenshot(page, testInfo, 'company-ledger-release-desktop');
    } finally {
      await deleteCreditAccountsInDb([accountId]);
      await deleteEntityIfExists(request, adminToken, COMPANIES_PATH, companyId);
      await deleteCurrenciesEntityIfExists(request, adminToken, CURRENCIES_PATH, currencyId);
    }
  });

  test('person pages: a person with a company links to it, a person without one can create', async ({ page, request }, testInfo) => {
    test.setTimeout(180_000);
    const adminToken = await getAuthToken(request, 'admin');
    const stamp = uniqueStamp();
    let companyId: string | null = null;
    let linkedPersonId: string | null = null;
    let soloPersonId: string | null = null;

    try {
      const companyName = `QA CGRP 037 Employer ${stamp}`;
      companyId = await createCompanyFixture(request, adminToken, companyName);
      linkedPersonId = await createPersonFixture(request, adminToken, {
        firstName: 'QA',
        lastName: `CGRP037 Linked ${stamp}`,
        displayName: `QA CGRP037 Linked ${stamp}`,
        companyEntityId: companyId,
      });
      soloPersonId = await createPersonFixture(request, adminToken, {
        firstName: 'QA',
        lastName: `CGRP037 Solo ${stamp}`,
        displayName: `QA CGRP037 Solo ${stamp}`,
      });

      await setAuthSessionCookies(page, adminToken, { locale: 'en' });
      await openCustomerCredit(page, `/backend/customers/people-v2/${linkedPersonId}`);
      await expect(page.getByText(`Credit for ${companyName} is managed on the company page.`)).toBeVisible({ timeout: 20_000 });
      await expect(page.getByRole('link', { name: 'Open the company page' })).toHaveAttribute(
        'href',
        `/backend/customers/companies-v2/${companyId}`,
      );
      await expect(page.getByRole('button', { name: 'Create credit account' })).toHaveCount(0);
      await attachScreenshot(page, testInfo, 'person-with-company-desktop');
      await page.setViewportSize({ width: 390, height: 844 });
      await openCustomerCredit(page, `/backend/customers/people-v2/${linkedPersonId}`);
      await expect(page.getByText(`Credit for ${companyName} is managed on the company page.`)).toBeVisible({ timeout: 20_000 });
      await attachScreenshot(page, testInfo, 'person-with-company-390');

      await page.setViewportSize({ width: 1280, height: 900 });
      await openCustomerCredit(page, `/backend/customers/people-v2/${soloPersonId}`);
      await expect(page.getByRole('button', { name: 'Create credit account' })).toBeVisible({ timeout: 20_000 });
      await expect(page.getByRole('link', { name: 'Open the company page' })).toHaveCount(0);
    } finally {
      await deleteEntityIfExists(request, adminToken, PEOPLE_PATH, linkedPersonId);
      await deleteEntityIfExists(request, adminToken, PEOPLE_PATH, soloPersonId);
      await deleteEntityIfExists(request, adminToken, COMPANIES_PATH, companyId);
    }
  });

  test('scoped operators: credit.view is read-only, credit.manage adds create and edit but not adjust', async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    const adminToken = await getAuthToken(request, 'admin');
    const { tenantId, organizationId } = getTokenContext(adminToken);
    const stamp = uniqueStamp();
    let currencyId: string | null = null;
    let companyId: string | null = null;
    let accountId: string | null = null;
    let viewer: ScopedActor | null = null;
    let manager: ScopedActor | null = null;

    try {
      const currency = await createRandomCurrencyFixture(request, adminToken, { name: `QA CGRP 037 S ${stamp}`, decimalPlaces: 2 });
      currencyId = currency.id;
      companyId = await createCompanyFixture(request, adminToken, `QA CGRP 037 Scoped ${stamp}`);
      accountId = (await createCreditAccountViaApi(request, adminToken, {
        customerId: companyId,
        amount: '1000',
        currencyCode: currency.code,
      })).id;
      const baseFeatures = ['customers.companies.view', 'customers.people.view', 'customer_groups.credit.view'];
      viewer = await createScopedActor(request, adminToken, {
        tenantId,
        organizationId,
        features: baseFeatures,
        label: 'Credit Viewer',
        stamp,
      });
      manager = await createScopedActor(request, adminToken, {
        tenantId,
        organizationId,
        features: [...baseFeatures, 'customer_groups.credit.manage'],
        label: 'Credit Manager',
        stamp,
      });
      const companyPath = `/backend/customers/companies-v2/${companyId}`;

      await setAuthSessionCookies(page, viewer.token, { locale: 'en' });
      await openCustomerCredit(page, companyPath);
      const viewerCard = accountCard(page, accountId);
      await expect(viewerCard).toBeVisible({ timeout: 20_000 });
      await viewerCard.getByRole('button', { name: 'Show ledger' }).click();
      await expect(viewerCard.getByText('No ledger entries yet.')).toBeVisible({ timeout: 15_000 });
      await expect(page.getByRole('button', { name: 'Create credit account' })).toHaveCount(0);
      await expect(viewerCard.getByRole('button', { name: 'Edit credit account' })).toHaveCount(0);
      await expect(viewerCard.getByRole('button', { name: 'Post credit adjustment' })).toHaveCount(0);

      await page.context().clearCookies();
      await setAuthSessionCookies(page, manager.token, { locale: 'en' });
      await openCustomerCredit(page, companyPath);
      const managerCard = accountCard(page, accountId);
      await expect(managerCard).toBeVisible({ timeout: 20_000 });
      await expect(page.getByRole('button', { name: 'Create credit account' })).toBeVisible();
      await expect(managerCard.getByRole('button', { name: 'Edit credit account' })).toBeVisible();
      await expect(managerCard.getByRole('button', { name: 'Post credit adjustment' })).toHaveCount(0);
    } finally {
      await cleanupScopedActor(request, adminToken, viewer);
      await cleanupScopedActor(request, adminToken, manager);
      await deleteCreditAccountsInDb([accountId]);
      await deleteEntityIfExists(request, adminToken, COMPANIES_PATH, companyId);
      await deleteCurrenciesEntityIfExists(request, adminToken, CURRENCIES_PATH, currencyId);
    }
  });
});
