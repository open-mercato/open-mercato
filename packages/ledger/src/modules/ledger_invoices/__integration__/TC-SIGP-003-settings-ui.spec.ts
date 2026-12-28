import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { ENTERPRISE_GDPR_NOTICE_ACK_COOKIE } from '@open-mercato/shared/lib/enterprise/gdpr-warning';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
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
import { deleteGeneralEntityIfExists, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { createAccountFixture, createAccountTypeFixture } from '@open-mercato/core/helpers/integration/ledgerFixtures';

/**
 * TC-SIGP-003: Browser UI integration test for `/backend/ledger_invoices/settings`.
 *
 * Covers the end-to-end UI flows missing from API-only TC-SIGP-002:
 * - A narrow role holding only `ledger_invoices.settings.manage`
 *   (no `ledger.accounts.view`) loads the page, picks receivable and VAT output
 *   accounts from `/api/ledger_invoices/settings/accounts`, toggles
 *   `postingEnabled`, saves, and sees persisted values after a full reload.
 * - A stale save in the browser after a concurrent API update receives 409,
 *   surfaces the optimistic-lock conflict banner, and does not overwrite the
 *   newer saved settings.
 * - A user without `ledger_invoices.settings.manage` cannot render
 *   the settings form and receives 403 from the settings API.
 */

const SETTINGS_PAGE_PATH = '/backend/ledger_invoices/settings';
const SETTINGS_API_PATH = '/api/ledger_invoices/settings';
const QA_PASSWORD = 'QaSettingsUi1!Pass';

const randomSlug = (prefix: string) => `${prefix}-${randomUUID().slice(0, 8)}`;

async function createTenant(request: APIRequestContext, token: string, name: string): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/directory/tenants', { token, data: { name } });
  const body = await readJsonSafe<{ id?: string }>(response);
  expect(response.status(), 'POST /api/directory/tenants should return 201').toBe(201);
  const id = body?.id;
  expect(typeof id === 'string' && id.length > 0).toBeTruthy();
  return id as string;
}

function scopedHeaders(scope: { tenantId: string; organizationId: string }): Record<string, string> {
  return {
    Cookie: [
      `om_selected_tenant=${encodeURIComponent(scope.tenantId)}`,
      `om_selected_org=${encodeURIComponent(scope.organizationId)}`,
    ].join('; '),
  };
}

async function loginAsUser(page: Page, email: string, password: string): Promise<void> {
  const form = new URLSearchParams();
  form.set('email', email);
  form.set('password', password);
  const response = await page.request.post('/api/auth/login', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    data: form.toString(),
  });
  expect(response.ok(), `login should succeed for ${email}`).toBeTruthy();
  await page.context().addCookies([{ name: ENTERPRISE_GDPR_NOTICE_ACK_COOKIE, value: 'ack', url: new URL(response.url()).origin }]);
  await page.goto('/backend', { waitUntil: 'domcontentloaded' });
  await page.waitForURL(/\/backend(?:\/.*)?$/, { timeout: 10_000 }).catch(() => undefined);
}

test.describe('TC-SIGP-003: sales invoice GL posting settings browser UI', () => {
  test('saves settings through the UI, persists across reload, surfaces 409 conflicts, and blocks unauthorized users', async ({
    page,
    request,
  }) => {
    test.slow();
    const superadminToken = await getAuthToken(request, 'superadmin');
    const stamp = randomUUID();

    let tenantId: string | null = null;
    let organizationId: string | null = null;
    let accountTypeId: string | null = null;
    let receivableAccountId: string | null = null;
    let vatAccountId: string | null = null;
    let roundingAccountId: string | null = null;
    let managerRoleId: string | null = null;
    let managerUserId: string | null = null;
    let unauthRoleId: string | null = null;
    let unauthUserId: string | null = null;
    let headers: Record<string, string> = {};

    try {
      tenantId = await createTenant(request, superadminToken, `QA TC-SIGP-003 Tenant ${stamp}`);
      organizationId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-SIGP-003 Org ${stamp}`,
        tenantId,
      });
      headers = scopedHeaders({ tenantId, organizationId });

      accountTypeId = await createAccountTypeFixture(
        request,
        superadminToken,
        { organizationId, tenantId, number: randomSlug('qa-sigp003-type'), name: 'QA SIGP003 Type', normalBalance: 'DEBIT' },
        { headers },
      );

      const receivableNum = randomSlug('200-ui');
      const vatNum = randomSlug('221-ui');
      const roundingNum = randomSlug('760-ui');

      receivableAccountId = await createAccountFixture(
        request,
        superadminToken,
        { organizationId, tenantId, number: receivableNum, description: 'Receivable UI', accountTypeId },
        { headers },
      );
      vatAccountId = await createAccountFixture(
        request,
        superadminToken,
        { organizationId, tenantId, number: vatNum, description: 'Output VAT UI', accountTypeId },
        { headers },
      );
      roundingAccountId = await createAccountFixture(
        request,
        superadminToken,
        { organizationId, tenantId, number: roundingNum, description: 'Rounding UI', accountTypeId },
        { headers },
      );

      managerRoleId = await createRoleFixture(request, superadminToken, {
        name: randomSlug('qa-sigp003-mgr'),
        tenantId,
      });
      await setRoleAclFeatures(request, superadminToken, {
        roleId: managerRoleId,
        features: ['ledger_invoices.settings.manage'],
        organizations: null,
      });
      const managerEmail = `qa-sigp003-mgr-${stamp.slice(0, 8)}@example.com`;
      managerUserId = await createUserFixture(request, superadminToken, {
        email: managerEmail,
        password: QA_PASSWORD,
        organizationId,
        roles: [managerRoleId],
        name: 'QA SIGP003 Manager',
      });

      unauthRoleId = await createRoleFixture(request, superadminToken, {
        name: randomSlug('qa-sigp003-noaccess'),
        tenantId,
      });
      await setRoleAclFeatures(request, superadminToken, {
        roleId: unauthRoleId,
        features: ['ledger.accounts.view'],
        organizations: null,
      });
      const unauthEmail = `qa-sigp003-noaccess-${stamp.slice(0, 8)}@example.com`;
      unauthUserId = await createUserFixture(request, superadminToken, {
        email: unauthEmail,
        password: QA_PASSWORD,
        organizationId,
        roles: [unauthRoleId],
        name: 'QA SIGP003 NoAccess',
      });

      // 1. Narrow settings manager opens the page, selects accounts, enables posting, saves, reloads.
      await loginAsUser(page, managerEmail, QA_PASSWORD);
      await page.goto(SETTINGS_PAGE_PATH, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: /sales invoice posting settings/i })).toBeVisible({ timeout: 15_000 });

      const receivableInput = page.getByLabel(/receivable account/i);
      const vatInput = page.getByLabel(/output vat account/i);
      const postingCheckbox = page.getByRole('checkbox', { name: /enable sales invoice posting for this organization/i });

      await expect(receivableInput).toBeVisible({ timeout: 10_000 });
      await receivableInput.click();
      await receivableInput.fill(receivableNum);
      await page.getByRole('option', { name: new RegExp(receivableNum) }).first().click({ timeout: 10_000 });

      await vatInput.click();
      await vatInput.fill(vatNum);
      await page.getByRole('option', { name: new RegExp(vatNum) }).first().click({ timeout: 10_000 });

      await postingCheckbox.check();

      await page.getByRole('button', { name: /save settings/i }).first().click();
      await expect(page.getByText(/settings saved/i)).toBeVisible({ timeout: 15_000 });

      // Reload and confirm persisted values.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: /sales invoice posting settings/i })).toBeVisible({ timeout: 15_000 });
      await expect(page.getByLabel(/receivable account/i)).toHaveValue(new RegExp(receivableNum), { timeout: 10_000 });
      await expect(page.getByLabel(/output vat account/i)).toHaveValue(new RegExp(vatNum), { timeout: 10_000 });
      await expect(postingCheckbox).toBeChecked();
      await expect(page.getByText(/saving these settings does not post any invoice/i)).toBeVisible();

      // 2. Concurrent API update advances updatedAt; browser save with stale version must hit 409.
      const currentRes = await apiRequest(request, 'GET', SETTINGS_API_PATH, { token: superadminToken, headers });
      expect(currentRes.status()).toBe(200);
      const currentBody = (await readJsonSafe<{ updatedAt: string | null }>(currentRes))!;
      expect(currentBody.updatedAt).toBeTruthy();

      const concurrentPut = await apiRequest(request, 'PUT', SETTINGS_API_PATH, {
        token: superadminToken,
        headers,
        data: {
          receivableAccountId,
          vatOutputAccountId: vatAccountId,
          roundingAccountId,
          postingEnabled: false,
          updatedAt: currentBody.updatedAt,
        },
      });
      expect(concurrentPut.status(), 'concurrent API save should succeed').toBe(200);

      // Now submit from the stale browser tab and expect a 409 response + visible conflict feedback.
      const staleResponsePromise = page.waitForResponse(
        (res) => res.url().includes(SETTINGS_API_PATH) && res.request().method() === 'PUT',
      );
      await postingCheckbox.uncheck();
      await page.getByRole('button', { name: /save settings/i }).first().click();
      const staleResponse = await staleResponsePromise;
      expect(staleResponse.status(), 'stale browser save should return 409').toBe(409);
      await expect(page.getByTestId('record-conflict-banner')).toBeVisible();

      // Confirm the newer API value (`roundingAccountId`) was preserved.
      const afterConflict = await readJsonSafe<{ roundingAccountId: string | null; postingEnabled: boolean }>(
        await apiRequest(request, 'GET', SETTINGS_API_PATH, { token: superadminToken, headers }),
      );
      expect(afterConflict?.roundingAccountId).toBe(roundingAccountId);
      expect(afterConflict?.postingEnabled).toBe(false);

      // 3. Unauthorized user is refused by API (403) and does not get the settings form.
      const unauthToken = await getAuthToken(request, unauthEmail, QA_PASSWORD);
      const unauthApi = await apiRequest(request, 'GET', SETTINGS_API_PATH, { token: unauthToken, headers });
      expect(unauthApi.status(), 'unauthorized role should receive 403 from settings API').toBe(403);

      await loginAsUser(page, unauthEmail, QA_PASSWORD);
      await page.goto(SETTINGS_PAGE_PATH, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('button', { name: /save settings/i })).toHaveCount(0);
    } finally {
      await deleteUserIfExists(request, superadminToken, managerUserId);
      await deleteRoleIfExists(request, superadminToken, managerRoleId);
      await deleteUserIfExists(request, superadminToken, unauthUserId);
      await deleteRoleIfExists(request, superadminToken, unauthRoleId);
      if (tenantId) {
        await withClient((client) =>
          client.query('delete from module_configs where module_id = $1 and tenant_id = $2', ['ledger_invoices', tenantId]),
        );
      }
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/ledger/accounts', receivableAccountId, { headers });
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/ledger/accounts', vatAccountId, { headers });
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/ledger/accounts', roundingAccountId, { headers });
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/ledger/account-types', accountTypeId, { headers });
      await deleteOrganizationIfExists(request, superadminToken, organizationId);
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', tenantId);
    }
  });
});
