import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth';
import {
  createOrganizationFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { deleteGeneralEntityIfExists, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { deleteCurrenciesEntityIfExists, generateUniqueCurrencyCode } from '@open-mercato/core/helpers/integration/currenciesFixtures';
import {
  createAccountFixture,
  createAccountTypeFixture,
  createFiscalPeriodFixture,
} from '@open-mercato/core/helpers/integration/ledgerFixtures';
import { createLedgerBrowserFixture } from './ledgerBrowserFixture';

const POSTING_FEATURES = ['ledger.entries.view', 'ledger.entries.post', 'ledger.accounts.view'];
const AUTH_IDENTITY_USER_STORAGE_KEY = 'om:auth:identity:user';

type Scope = { tenantId: string; organizationId: string };

function monthBounds(now: Date): { startDate: string; endDate: string } {
  const pad = (value: number) => String(value).padStart(2, '0');
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const lastDay = new Date(year, month, 0).getDate();
  return { startDate: `${year}-${pad(month)}-01`, endDate: `${year}-${pad(month)}-${pad(lastDay)}` };
}

function scopedHeaders(scope: Scope): Record<string, string> {
  return { Cookie: `om_selected_tenant=${encodeURIComponent(scope.tenantId)}; om_selected_org=${encodeURIComponent(scope.organizationId)}` };
}

async function createBaseCurrency(request: APIRequestContext, token: string, scope: Scope): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/currencies/currencies', {
    token,
    headers: scopedHeaders(scope),
    data: { ...scope, code: generateUniqueCurrencyCode(), name: 'QA TC-GL-027 base', isBase: true },
  });
  expect(response.status(), 'base currency created').toBe(201);
  return ((await readJsonSafe<{ id?: string }>(response))?.id) as string;
}

async function selectOrganization(page: Page, baseUrl: string, scope: Scope): Promise<void> {
  const url = new URL('/', baseUrl).href;
  await page.context().addCookies([
    { name: 'om_selected_tenant', value: scope.tenantId, url },
    { name: 'om_selected_org', value: scope.organizationId, url },
  ]);
}

async function openCreatePage(page: Page): Promise<void> {
  await page.goto('/backend/ledger/journal-entries/create');
  await expect(page.getByTestId('ledger-manual-entry-form')).toBeVisible();
}

async function suggestionNumbers(page: Page, line: number): Promise<string[]> {
  const input = page.locator(`#manual-entry-line-${line}-account`);
  await input.click();
  const options = page.getByRole('option');
  await expect(options.first()).toBeVisible();
  const texts = await options.allTextContents();
  await input.press('Escape');
  return texts.map((text) => text.trim().split(' ')[0]);
}

async function pickAccount(page: Page, line: number, number: string): Promise<void> {
  const input = page.locator(`#manual-entry-line-${line}-account`);
  await input.click();
  await input.fill(number);
  await page.getByRole('option', { name: new RegExp(number) }).first().click();
}

async function postEntry(page: Page, description: string, debitAccount: string, creditAccount: string): Promise<void> {
  await page.locator('#manual-entry-description').fill(description);
  await pickAccount(page, 0, debitAccount);
  await page.locator('#manual-entry-line-0-debit').fill('10');
  await pickAccount(page, 1, creditAccount);
  await page.locator('#manual-entry-line-1-credit').fill('10');
  await page.getByTestId('ledger-manual-entry-post').click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Post' }).click();
  await expect(page).toHaveURL(/\/backend\/ledger\/journal-entries\/[0-9a-f-]{36}$/);
}

async function recentAccountKeys(page: Page): Promise<string[]> {
  return page.evaluate(() => Object.keys(window.localStorage).filter((key) => key.startsWith('om.ledger.recentAccounts.')));
}

test.describe('TC-GL-027: recently used accounts first in the manual journal entry account field', () => {
  test('a second entry suggests the first entry accounts first; another user and another organization do not see the list', async ({ page, request, baseURL }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    const fixture = await createLedgerBrowserFixture(request, baseURL);
    const { scope, token, headers } = fixture;
    const stamp = randomUUID().slice(0, 8);
    const currencyIds: Array<{ id: string; headers: Record<string, string> }> = [];
    const accounts: Array<{ id: string; headers: Record<string, string> }> = [];
    const accountTypes: Array<{ id: string; headers: Record<string, string> }> = [];
    let otherOrganizationId: string | null = null;
    let multiOrgUserId: string | null = null;
    try {
      otherOrganizationId = await createOrganizationFixture(request, token, { tenantId: scope.tenantId, name: `QA TC-GL-027 other ${stamp}` });
      const otherScope = { tenantId: scope.tenantId, organizationId: otherOrganizationId };
      const otherHeaders = scopedHeaders(otherScope);
      const { startDate, endDate } = monthBounds(new Date());

      currencyIds.push({ id: await createBaseCurrency(request, token, scope), headers });
      await createFiscalPeriodFixture(request, token, { ...scope, startDate, endDate }, { headers });
      const typeId = await createAccountTypeFixture(request, token, { ...scope, number: '270', name: 'QA TC-GL-027', normalBalance: 'DEBIT' }, { headers });
      accountTypes.push({ id: typeId, headers });
      for (const suffix of ['1', '2', '3']) {
        const id = await createAccountFixture(request, token, { ...scope, number: `270-${suffix}`, accountTypeId: typeId, description: `QA 027 ${suffix}` }, { headers });
        accounts.push({ id, headers });
      }

      currencyIds.push({ id: await createBaseCurrency(request, token, otherScope), headers: otherHeaders });
      const otherTypeId = await createAccountTypeFixture(request, token, { ...otherScope, number: '271', name: 'QA TC-GL-027 other', normalBalance: 'DEBIT' }, { headers: otherHeaders });
      accountTypes.push({ id: otherTypeId, headers: otherHeaders });
      for (const suffix of ['1', '2']) {
        const id = await createAccountFixture(request, token, { ...otherScope, number: `271-${suffix}`, accountTypeId: otherTypeId, description: `QA 027 other ${suffix}` }, { headers: otherHeaders });
        accounts.push({ id, headers: otherHeaders });
      }

      const email = `qa-gl-027-${stamp}@example.com`;
      const password = `Test-${randomUUID()}!`;
      multiOrgUserId = await createUserFixture(request, token, { email, password, organizationId: scope.organizationId, roles: [] });
      const acl = await apiRequest(request, 'PUT', '/api/auth/users/acl', {
        token,
        data: { userId: multiOrgUserId, tenantId: scope.tenantId, organizations: [scope.organizationId, otherOrganizationId], features: POSTING_FEATURES },
      });
      expect(acl.status()).toBe(200);
      await getAuthToken(page.request, email, password);
      await acknowledgeGlobalNotices(page);
      await selectOrganization(page, baseURL as string, scope);

      await openCreatePage(page);
      await expect.poll(() => page.evaluate((key) => window.localStorage.getItem(key), AUTH_IDENTITY_USER_STORAGE_KEY)).toBe(multiOrgUserId);
      const defaultOrder = await suggestionNumbers(page, 0);
      expect([...defaultOrder].sort()).toEqual(['270-1', '270-2', '270-3']);
      await postEntry(page, `QA TC-GL-027 first ${stamp}`, '270-3', '270-2');

      await openCreatePage(page);
      expect(await suggestionNumbers(page, 0), 'the first entry accounts come first').toEqual(['270-3', '270-2', '270-1']);
      await postEntry(page, `QA TC-GL-027 second ${stamp}`, '270-1', '270-3');

      await openCreatePage(page);
      expect(await suggestionNumbers(page, 1), 'the latest entry accounts come first').toEqual(['270-1', '270-3', '270-2']);

      await selectOrganization(page, baseURL as string, otherScope);
      await openCreatePage(page);
      expect((await suggestionNumbers(page, 0)).sort(), 'another organization shows only its own accounts').toEqual(['271-1', '271-2']);
      expect(await recentAccountKeys(page)).toEqual([`om.ledger.recentAccounts.${scope.organizationId}.${multiOrgUserId}`]);

      await page.context().clearCookies();
      await fixture.login(page, POSTING_FEATURES);
      await openCreatePage(page);
      await expect.poll(() => page.evaluate((key) => window.localStorage.getItem(key), AUTH_IDENTITY_USER_STORAGE_KEY)).not.toBe(multiOrgUserId);
      expect(await suggestionNumbers(page, 0), 'another user in the same browser sees the default order').toEqual(defaultOrder);
      expect(await recentAccountKeys(page)).toEqual([`om.ledger.recentAccounts.${scope.organizationId}.${multiOrgUserId}`]);
    } finally {
      for (const account of accounts) {
        await deleteGeneralEntityIfExists(request, token, '/api/ledger/accounts', account.id, { headers: account.headers }).catch(() => undefined);
      }
      for (const accountType of accountTypes) {
        await deleteGeneralEntityIfExists(request, token, '/api/ledger/account-types', accountType.id, { headers: accountType.headers }).catch(() => undefined);
      }
      for (const currency of currencyIds) {
        await deleteCurrenciesEntityIfExists(request, token, '/api/currencies/currencies', currency.id, { headers: currency.headers }).catch(() => undefined);
      }
      await deleteUserIfExists(request, token, multiOrgUserId);
      await deleteOrganizationIfExists(request, token, otherOrganizationId);
      await fixture.cleanup();
    }
  });
});
