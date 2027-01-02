import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth';
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { deleteGeneralEntityIfExists, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { deleteCurrenciesEntityIfExists, generateUniqueCurrencyCode } from '@open-mercato/core/helpers/integration/currenciesFixtures';
import {
  createAccountFixture,
  createAccountTypeFixture,
  createFiscalPeriodFixture,
  mintLedgerIdempotencyKey,
} from '@open-mercato/core/helpers/integration/ledgerFixtures';
import { createLedgerBrowserFixture } from './ledgerBrowserFixture';

export const integrationMeta = { dependsOnModules: ['audit_logs'] };

type PostBody = {
  journalEntryId?: string;
  sequenceNumber?: number;
  error?: string;
  details?: Array<{ path: Array<string | number>; message: string }>;
};

type EntryRow = {
  id: string;
  sequenceNumber: number;
  type: string;
  currencyId: string;
  description: string;
  operationDate: string;
  organizationId: string;
  lines?: Array<{ accountId: string; debit: string; credit: string }>;
};

function monthBounds(now: Date): { startDate: string; endDate: string; today: string } {
  const pad = (value: number) => String(value).padStart(2, '0');
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const lastDay = new Date(year, month, 0).getDate();
  return {
    startDate: `${year}-${pad(month)}-01`,
    endDate: `${year}-${pad(month)}-${pad(lastDay)}`,
    today: `${year}-${pad(month)}-${pad(now.getDate())}`,
  };
}

async function pickAccount(page: Page, line: number, query: string, label: RegExp): Promise<void> {
  const input = page.locator(`#manual-entry-line-${line}-account`);
  await input.click();
  await input.fill(query);
  await page.getByRole('option', { name: label }).first().click();
}

async function openPostDialog(page: Page) {
  await page.getByTestId('ledger-manual-entry-post').click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Post the journal entry?');
  return dialog;
}

const randomSlug = (prefix: string) => `${prefix}-${randomUUID().slice(0, 8)}`;

async function createTenant(request: APIRequestContext, token: string, name: string): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/directory/tenants', { token, data: { name } });
  const body = await readJsonSafe<{ id?: string }>(response);
  expect(response.status(), 'POST /api/directory/tenants should return 201').toBe(201);
  return body?.id as string;
}

function scopedHeaders(scope: { tenantId: string; organizationId: string }): Record<string, string> {
  return {
    Cookie: `om_selected_tenant=${encodeURIComponent(scope.tenantId)}; om_selected_org=${encodeURIComponent(scope.organizationId)}`,
  };
}

test.describe('TC-GL-021: manual journal entry (POST /api/ledger/journal-entries)', () => {
  test('a real user without ledger.entries.post gets 403 and still reads entries', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin');
    const { organizationId, tenantId } = getTokenContext(adminToken);
    let roleId: string | null = null;
    let userId: string | null = null;
    try {
      roleId = await createRoleFixture(request, adminToken, { name: randomSlug('QA-GL-021-view-only'), tenantId });
      await setRoleAclFeatures(request, adminToken, { roleId, features: ['ledger.entries.view'] });
      const email = `qa-gl-021-${randomUUID().slice(0, 8)}@acme.com`;
      userId = await createUserFixture(request, adminToken, { email, password: 'QaValid1!Pass', organizationId, roles: [roleId] });
      const viewOnlyToken = await getAuthToken(request, email, 'QaValid1!Pass');

      const post = await apiRequest(request, 'POST', '/api/ledger/journal-entries', {
        token: viewOnlyToken,
        data: { operationDate: '2026-11-30', description: 'QA forbidden', lines: [] },
      });
      expect(post.status(), 'POST without ledger.entries.post').toBe(403);
      const list = await apiRequest(request, 'GET', '/api/ledger/journal-entries', { token: viewOnlyToken });
      expect(list.status(), 'GET with ledger.entries.view').toBe(200);
    } finally {
      await deleteUserIfExists(request, adminToken, userId);
      await deleteRoleIfExists(request, adminToken, roleId);
    }
  });

  test('posts, refuses and replays manual entries against the real database', async ({ request }) => {
    test.setTimeout(120_000);
    const token = await getAuthToken(request, 'superadmin');
    const stamp = randomUUID();
    let tenantId: string | null = null;
    let organizationId: string | null = null;
    let currencyId: string | null = null;
    let accountTypeId: string | null = null;
    const accountIds: string[] = [];
    let headers: Record<string, string> = {};

    try {
      tenantId = await createTenant(request, token, `QA TC-GL-021 Tenant ${stamp}`);
      organizationId = await createOrganizationFixture(request, token, { name: `QA TC-GL-021 Organization ${stamp}`, tenantId });
      const scope = { tenantId, organizationId };
      headers = scopedHeaders(scope);

      const currencyResponse = await apiRequest(request, 'POST', '/api/currencies/currencies', {
        token,
        headers,
        data: { ...scope, code: generateUniqueCurrencyCode(), name: 'QA TC-GL-021 base', isBase: true },
      });
      expect(currencyResponse.status(), 'base currency created').toBe(201);
      currencyId = ((await readJsonSafe<{ id?: string }>(currencyResponse))?.id) as string;

      await createFiscalPeriodFixture(request, token, { ...scope, startDate: '2026-11-01', endDate: '2026-11-30' }, { headers });
      const lockedPeriodId = await createFiscalPeriodFixture(request, token, { ...scope, startDate: '2026-10-01', endDate: '2026-10-31' }, { headers });
      const lock = await apiRequest(request, 'POST', `/api/ledger/fiscal-periods/${lockedPeriodId}/lock`, { token, headers });
      expect(lock.status(), 'October locked').toBe(200);

      accountTypeId = await createAccountTypeFixture(request, token, { ...scope, number: '100', name: 'QA TC-GL-021', normalBalance: 'DEBIT' }, { headers });
      const cash = await createAccountFixture(request, token, { ...scope, number: '100-1', accountTypeId, description: 'QA cash' }, { headers });
      const revenue = await createAccountFixture(request, token, { ...scope, number: '100-2', accountTypeId, description: 'QA revenue' }, { headers });
      accountIds.push(cash, revenue);

      const entryBody = (description: string, credit = '123.45') => ({
        operationDate: '2026-11-30',
        documentType: 'PK',
        documentNumber: `PK/${description}`,
        description,
        lines: [
          { accountId: cash, debit: '123.45' },
          { accountId: revenue, credit },
        ],
      });
      const post = async (data: unknown, extraHeaders: Record<string, string> = {}, cookieHeaders = headers) => {
        const response = await apiRequest(request, 'POST', '/api/ledger/journal-entries', {
          token,
          headers: { ...cookieHeaders, ...extraHeaders },
          data,
        });
        return {
          status: response.status(),
          replayed: response.headers()['idempotency-replayed'] ?? null,
          body: ((await readJsonSafe<PostBody>(response)) ?? {}) as PostBody,
        };
      };
      const countEntries = () => withClient(async (client) => {
        const result = await client.query<{ count: string }>(
          'select count(*)::text as count from journal_entries where tenant_id = $1 and organization_id = $2',
          [tenantId, organizationId],
        );
        return Number(result.rows[0].count);
      });
      const readEntry = async (id: string): Promise<EntryRow> => {
        const response = await apiRequest(request, 'GET', `/api/ledger/journal-entries?id=${encodeURIComponent(id)}`, { token, headers });
        expect(response.status()).toBe(200);
        const body = (await readJsonSafe<{ items?: EntryRow[] }>(response)) ?? {};
        return (body.items ?? [])[0] as EntryRow;
      };

      const keyless = await post(entryBody('keyless'));
      expect(keyless.status, JSON.stringify(keyless.body)).toBe(201);
      expect(keyless.body.sequenceNumber).toBe(1);
      const posted = await readEntry(keyless.body.journalEntryId as string);
      expect(posted).toMatchObject({
        type: 'NORMAL',
        currencyId,
        description: 'keyless',
        operationDate: '2026-11-30',
        organizationId,
      });
      expect(posted.lines?.map((line) => [line.accountId, Number(line.debit), Number(line.credit)])).toEqual(
        expect.arrayContaining([[cash, 123.45, 0], [revenue, 0, 123.45]]),
      );
      expect(await countEntries()).toBe(1);

      const allOrganizations = { Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=__all__` };
      const refusedAll = await post(entryBody('all organizations'), {}, allOrganizations);
      expect(refusedAll.status).toBe(422);
      expect(refusedAll.body.error).toBeTruthy();
      const refusedAllKeyed = await post(entryBody('all organizations'), { 'Idempotency-Key': await mintLedgerIdempotencyKey(request, token, headers) }, allOrganizations);
      expect(refusedAllKeyed.status).toBe(422);
      expect(await countEntries()).toBe(1);

      const unbalanced = await post(entryBody('unbalanced', '123.44'));
      expect(unbalanced.status).toBe(400);
      expect(unbalanced.body.details).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: ['lines'], message: expect.any(String) })]),
      );
      expect(await countEntries()).toBe(1);

      const withCurrency = await post({ ...entryBody('client currency'), currencyId });
      expect(withCurrency.status).toBe(400);

      const locked = await post({ ...entryBody('locked'), operationDate: '2026-10-31' });
      expect(locked.status).toBe(422);
      expect(await countEntries()).toBe(1);

      const key = await mintLedgerIdempotencyKey(request, token, headers);
      const [first, second] = await Promise.all([
        post(entryBody('idempotent'), { 'Idempotency-Key': key }),
        post(entryBody('idempotent'), { 'Idempotency-Key': key }),
      ]);
      expect([first.status, second.status]).toEqual([201, 201]);
      expect(second.body).toEqual(first.body);
      expect([first.replayed, second.replayed].filter((value) => value === 'true')).toHaveLength(1);
      const third = await post(entryBody('idempotent'), { 'Idempotency-Key': key });
      expect(third).toMatchObject({ status: 201, replayed: 'true', body: first.body });
      expect(await countEntries()).toBe(2);
      expect(first.body.sequenceNumber, 'refusals above burned no sequence number').toBe(2);

      const mismatch = await post(entryBody('idempotent other'), { 'Idempotency-Key': key });
      expect(mismatch.status).toBe(422);
      expect(mismatch.body.error).toBe('idempotency_key_mismatch');
      expect(await countEntries()).toBe(2);

      const keylessAgain = await post(entryBody('keyless again'));
      expect(keylessAgain.status).toBe(201);
      expect(keylessAgain.body.sequenceNumber).toBe(3);
      expect(await countEntries()).toBe(3);
    } finally {
      for (const accountId of accountIds) {
        await deleteGeneralEntityIfExists(request, token, '/api/ledger/accounts', accountId, { headers }).catch(() => undefined);
      }
      await deleteGeneralEntityIfExists(request, token, '/api/ledger/account-types', accountTypeId, { headers }).catch(() => undefined);
      await deleteCurrenciesEntityIfExists(request, token, '/api/currencies/currencies', currencyId, { headers }).catch(() => undefined);
      await deleteOrganizationIfExists(request, token, organizationId);
      await deleteGeneralEntityIfExists(request, token, '/api/directory/tenants', tenantId);
    }
  });

  test('browser: list, New journal entry, balance, post, 400 under fields, All organizations, no permission', async ({ page, browser, request, baseURL }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    const fixture = await createLedgerBrowserFixture(request, baseURL);
    const { scope, token, headers } = fixture;
    const description = `QA TC-GL-021 UI ${randomUUID().slice(0, 8)}`;
    const cookieUrl = new URL('/', baseURL).href;
    let currencyId: string | null = null;
    let accountTypeId: string | null = null;
    const accountIds: string[] = [];
    const extraContexts: Array<{ close: () => Promise<void> }> = [];
    try {
      const currencyResponse = await apiRequest(request, 'POST', '/api/currencies/currencies', {
        token, headers, data: { ...scope, code: generateUniqueCurrencyCode(), name: 'QA TC-GL-021 UI base', isBase: true },
      });
      expect(currencyResponse.status(), 'base currency created').toBe(201);
      currencyId = ((await readJsonSafe<{ id?: string }>(currencyResponse))?.id) as string;
      const { startDate, endDate } = monthBounds(new Date());
      await createFiscalPeriodFixture(request, token, { ...scope, startDate, endDate }, { headers });
      accountTypeId = await createAccountTypeFixture(request, token, { ...scope, number: '210', name: 'QA TC-GL-021 UI', normalBalance: 'DEBIT' }, { headers });
      const cash = await createAccountFixture(request, token, { ...scope, number: '210-1', accountTypeId, description: 'QA UI cash' }, { headers });
      const revenue = await createAccountFixture(request, token, { ...scope, number: '210-2', accountTypeId, description: 'QA UI revenue' }, { headers });
      accountIds.push(cash, revenue);
      const countEntries = () => withClient(async (client) => {
        const result = await client.query<{ count: string }>(
          'select count(*)::text as count from journal_entries where tenant_id = $1 and organization_id = $2',
          [scope.tenantId, scope.organizationId],
        );
        return Number(result.rows[0].count);
      });

      await fixture.login(page, ['ledger.entries.view', 'ledger.entries.post', 'ledger.accounts.view', 'audit_logs.view_self']);
      await page.goto('/backend/ledger/journal-entries');
      const main = page.getByRole('main');
      const newEntry = main.getByRole('link', { name: 'New journal entry' });
      await expect(newEntry).toBeVisible();
      await newEntry.click();
      await expect(page).toHaveURL(/\/backend\/ledger\/journal-entries\/create$/);
      const post = page.getByTestId('ledger-manual-entry-post');
      await expect(post).toBeDisabled();

      await page.locator('#manual-entry-description').fill(description);
      await pickAccount(page, 0, '210-1', /210-1/);
      await page.locator('#manual-entry-line-0-debit').fill('100');
      await pickAccount(page, 1, '210-2', /210-2/);
      await page.locator('#manual-entry-line-1-credit').fill('99,99');
      await expect(page.getByTestId('ledger-manual-entry-balance')).toHaveText('Not balanced');
      await expect(page.getByTestId('ledger-manual-entry-blockers')).toContainText('0.01');
      await expect(post).toBeDisabled();
      await page.locator('#manual-entry-line-1-credit').fill('100');
      await expect(page.getByTestId('ledger-manual-entry-balance')).toContainText('Balanced');
      await expect(post).toBeEnabled();
      await expect(page.getByTestId('ledger-manual-entry-total-debit')).toHaveText('100.00');

      const invalid = await apiRequest(request, 'POST', '/api/ledger/journal-entries', {
        token, headers,
        data: { operationDate: monthBounds(new Date()).today, description: '   ', lines: [{ accountId: cash, debit: '1' }, { accountId: revenue, credit: '1.00001' }] },
      });
      expect(invalid.status(), 'the server refuses the invalid body').toBe(400);
      const invalidBody = await invalid.text();
      await page.route('**/api/ledger/journal-entries', async (route) => {
        if (route.request().method() !== 'POST') return route.fallback();
        await route.fulfill({ status: 400, contentType: 'application/json', body: invalidBody });
      }, { times: 1 });
      const invalidDialog = await openPostDialog(page);
      await invalidDialog.getByRole('button', { name: 'Post' }).click();
      await expect(page.locator('#manual-entry-description-error')).toBeVisible();
      await expect(page.getByTestId('ledger-manual-entry-line-1-errors')).toBeVisible();
      await expect(page).toHaveURL(/\/create$/);
      expect(await countEntries(), 'the faked 400 posted nothing').toBe(0);

      await page.locator('#manual-entry-line-1-credit').fill('100');
      await expect(post).toBeEnabled();
      const cancelDialog = await openPostDialog(page);
      await expect(cancelDialog).toContainText('This cannot be undone; it can only be corrected by a reversal.');
      await cancelDialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(cancelDialog).toBeHidden();
      await expect(page).toHaveURL(/\/create$/);
      expect(await countEntries(), 'a cancelled confirmation posts nothing').toBe(0);

      const confirmDialog = await openPostDialog(page);
      await confirmDialog.getByRole('button', { name: 'Post' }).click();
      await expect(page).toHaveURL(/\/backend\/ledger\/journal-entries\/[0-9a-f-]{36}$/);
      await expect(page.getByRole('main').getByText(description).first()).toBeVisible();
      expect(await countEntries(), 'a confirmed post posts one entry').toBe(1);

      const postedId = new URL(page.url()).pathname.split('/').pop() as string;
      const [history] = await Promise.all([
        page.waitForResponse((response) => {
          const url = new URL(response.url());
          return response.request().method() === 'GET'
            && url.pathname === '/api/audit_logs/audit-logs/actions'
            && url.searchParams.get('resourceId') === postedId;
        }),
        page.getByRole('main').getByRole('button', { name: 'Version History' }).click(),
      ]);
      expect(history.status()).toBe(200);
      const historyItems = (await history.json() as { items: Array<{ resourceKind: string; resourceId: string; actionLabel: string }> }).items;
      expect(historyItems.map((item) => [item.resourceKind, item.resourceId, item.actionLabel])).toEqual([['ledger.journal_entry', postedId, 'Post journal entry']]);
      await expect(page.getByRole('dialog').getByText('Post journal entry')).toBeVisible();
      await page.keyboard.press('Escape');

      const allContext = await browser.newContext({ viewport: { width: 1280, height: 900 }, baseURL });
      extraContexts.push(allContext);
      const allPage = await allContext.newPage();
      const unrestrictedStamp = randomUUID();
      const unrestrictedEmail = `qa-gl-021-all-${unrestrictedStamp.slice(0, 8)}@example.com`;
      const unrestrictedPassword = `Test-${unrestrictedStamp}!`;
      const unrestrictedId = await createUserFixture(request, token, { email: unrestrictedEmail, password: unrestrictedPassword, organizationId: scope.organizationId, roles: [] });
      try {
        const unrestrictedAcl = await apiRequest(request, 'PUT', '/api/auth/users/acl', {
          token, data: { userId: unrestrictedId, tenantId: scope.tenantId, organizations: null, features: ['ledger.entries.view', 'ledger.entries.post', 'ledger.accounts.view'] },
        });
        expect(unrestrictedAcl.status()).toBe(200);
        await getAuthToken(allPage.request, unrestrictedEmail, unrestrictedPassword);
        await acknowledgeGlobalNotices(allPage);
        await allContext.addCookies([
          { name: 'om_selected_tenant', value: scope.tenantId, url: cookieUrl },
          { name: 'om_selected_org', value: '__all__', url: cookieUrl },
        ]);
        await allPage.goto('/backend/ledger/journal-entries/create');
        await expect(allPage.getByTestId('ledger-manual-entry-organization-required')).toBeVisible();
        await expect(allPage.getByTestId('ledger-manual-entry-form')).toHaveCount(0);
      } finally {
        await deleteUserIfExists(request, token, unrestrictedId);
      }

      const viewContext = await browser.newContext({ viewport: { width: 1280, height: 900 }, baseURL });
      extraContexts.push(viewContext);
      const viewPage = await viewContext.newPage();
      await fixture.login(viewPage, ['ledger.entries.view', 'ledger.accounts.view']);
      await viewPage.goto('/backend/ledger/journal-entries');
      await expect(viewPage.getByRole('main').getByRole('row').nth(1)).toBeVisible();
      await expect(viewPage.getByRole('main').getByRole('link', { name: 'New journal entry' })).toHaveCount(0);
      await viewPage.goto('/backend/ledger/journal-entries/create');
      await expect(viewPage.getByTestId('ledger-manual-entry-form')).toHaveCount(0);
      expect(await countEntries()).toBe(1);
    } finally {
      for (const context of extraContexts) await context.close().catch(() => undefined);
      for (const accountId of accountIds) {
        await deleteGeneralEntityIfExists(request, token, '/api/ledger/accounts', accountId, { headers }).catch(() => undefined);
      }
      await deleteGeneralEntityIfExists(request, token, '/api/ledger/account-types', accountTypeId, { headers }).catch(() => undefined);
      await deleteCurrenciesEntityIfExists(request, token, '/api/currencies/currencies', currencyId, { headers }).catch(() => undefined);
      await fixture.cleanup();
    }
  });
});
