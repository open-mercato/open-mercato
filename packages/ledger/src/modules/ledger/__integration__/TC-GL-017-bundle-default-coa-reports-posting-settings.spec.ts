import type { MoneyInput } from '@open-mercato/shared/lib/money';
import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures';
import {
  createCurrencyFixture,
  deleteCurrenciesEntityIfExists,
  generateUniqueCurrencyCode,
} from '@open-mercato/core/helpers/integration/currenciesFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { deleteGeneralEntityIfExists, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  createFiscalPeriodFixture,
  seedJournalEntryInDb,
  setLedgerScopeStateInDb,
} from '@open-mercato/core/helpers/integration/ledgerFixtures';

/**
 * TC-GL-017: Cross-PR integration verification combining:
 * - #6439: Default Polish Chart of Accounts import on a fresh Directory organization
 * - #11389: Sales invoice GL posting settings referencing imported accounts (200-1, 221-1)
 * - #12003: Account balance, trial balance reporting, and base-currency posting fence
 *   over journal entries posted to imported accounts (100-1, 130-1).
 */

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

async function findAccountByNumber(
  request: APIRequestContext,
  token: string,
  headers: Record<string, string>,
  number: string,
): Promise<string> {
  const res = await apiRequest(request, 'GET', `/api/ledger/accounts?search=${encodeURIComponent(number)}&pageSize=50`, {
    token,
    headers,
  });
  expect(res.status(), `GET /api/ledger/accounts?search=${number}`).toBe(200);
  const body = (await readJsonSafe<{ items?: Array<{ id: string; number: string }> }>(res)) ?? {};
  const match = (body.items ?? []).find((item) => item.number === number);
  expect(match, `imported account ${number} should exist`).toBeTruthy();
  return match!.id;
}

test.describe('TC-GL-017: default chart of accounts + posting settings + balances + base-currency fence', () => {
  test('imported accounts wire cleanly into posting settings, balance/trial-balance reports, and base-currency fence', async ({
    request,
  }) => {
    test.slow();
    const token = await getAuthToken(request, 'superadmin');
    const stamp = randomUUID();
    let tenantId: string | null = null;
    let organizationId: string | null = null;
    let baseCurrencyId: string | null = null;
    let altCurrencyId: string | null = null;
    let headers: Record<string, string> = {};

    try {
      tenantId = await createTenant(request, token, `QA TC-GL-017 Tenant ${stamp}`);
      organizationId = await createOrganizationFixture(request, token, {
        name: `QA TC-GL-017 Org ${stamp}`,
        tenantId,
      });
      headers = scopedHeaders({ tenantId, organizationId });

      // 1. Set up two currencies and promote the base currency.
      const currencyCode = generateUniqueCurrencyCode();
      const money = (amount: string): MoneyInput => ({ amount, currencyCode });
      baseCurrencyId = await createCurrencyFixture(request, token, {
        code: currencyCode,
        name: 'QA TC-GL-017 Base Currency',
        organizationId,
        tenantId,
        headers,
      });
      altCurrencyId = await createCurrencyFixture(request, token, {
        code: generateUniqueCurrencyCode(),
        name: 'QA TC-GL-017 Alt Currency',
        organizationId,
        tenantId,
        headers,
      });
      const promoteBase = await apiRequest(request, 'PUT', '/api/currencies/currencies', {
        token,
        headers,
        data: { id: baseCurrencyId, isBase: true },
      });
      expect(promoteBase.status(), 'promoting base currency should succeed before postings').toBe(200);

      // 2. Import the default Polish Chart of Accounts (#6439).
      const importRes = await apiRequest(request, 'POST', '/api/ledger/accounts/import-default-chart-of-accounts', {
        token,
        headers,
      });
      expect(importRes.status(), 'default chart import should return 200').toBe(200);
      const importBody = await readJsonSafe<{ ok: boolean; createdAccountTypeCount: number; createdAccountCount: number }>(importRes);
      expect(importBody).toMatchObject({ ok: true, createdAccountTypeCount: 42, createdAccountCount: 46 });

      const cashId = await findAccountByNumber(request, token, headers, '100-1');
      const bankId = await findAccountByNumber(request, token, headers, '130-1');
      const receivableId = await findAccountByNumber(request, token, headers, '200-1');
      const vatOutputId = await findAccountByNumber(request, token, headers, '221-1');

      // 3. Configure sales invoice GL posting settings (#11389) using imported accounts.
      const optionsRes = await apiRequest(request, 'GET', '/api/sales_invoices_gl_posting/settings/accounts', {
        token,
        headers,
      });
      expect(optionsRes.status()).toBe(200);
      const optionsBody = await readJsonSafe<{ items?: Array<{ id: string; number: string }> }>(optionsRes);
      const offeredIds = (optionsBody?.items ?? []).map((item) => item.id);
      expect(offeredIds).toContain(receivableId);
      expect(offeredIds).toContain(vatOutputId);

      const saveSettings = await apiRequest(request, 'PUT', '/api/sales_invoices_gl_posting/settings', {
        token,
        headers,
        data: {
          receivableAccountId: receivableId,
          vatOutputAccountId: vatOutputId,
          roundingAccountId: null,
          postingEnabled: true,
          updatedAt: null,
        },
      });
      expect(saveSettings.status(), 'saving posting settings with imported accounts should succeed').toBe(200);

      // 4. Create fiscal periods (Jan = go-live period, Feb = reported period), seed entries on imported accounts, activate reporting (#12003).
      await createFiscalPeriodFixture(
        request,
        token,
        { organizationId, tenantId, startDate: '2026-01-01', endDate: '2026-01-31' },
        { headers },
      );
      const febPeriodId = await createFiscalPeriodFixture(
        request,
        token,
        { organizationId, tenantId, startDate: '2026-02-01', endDate: '2026-02-28' },
        { headers },
      );
      await seedJournalEntryInDb({
        organizationId,
        tenantId,
        currencyId: baseCurrencyId,
        operationDate: '2026-01-05',
        sequenceNumber: 1,
        lines: [
          { accountId: cashId, debit: '100.0000', credit: '0' },
          { accountId: bankId, debit: '0', credit: '100.0000' },
        ],
      });
      await seedJournalEntryInDb({
        organizationId,
        tenantId,
        currencyId: baseCurrencyId,
        operationDate: '2026-02-15',
        sequenceNumber: 2,
        lines: [
          { accountId: cashId, debit: '250.5000', credit: '0' },
          { accountId: bankId, debit: '0', credit: '250.5000' },
        ],
      });
      await setLedgerScopeStateInDb({
        tenantId,
        organizationId,
        idempotencyKeyRequired: true,
        attestBaseCurrency: true,
      });

      // 5. Verify account balance and trial balance (#12003) reflect the postings on imported accounts.
      const cashBalanceRes = await apiRequest(request, 'GET', `/api/ledger/accounts/${cashId}/balance?asOf=2026-02-28`, {
        token,
        headers,
      });
      expect(cashBalanceRes.status()).toBe(200);
      const cashBalance = await readJsonSafe<{ balance?: MoneyInput; currencyId?: string }>(cashBalanceRes);
      expect(cashBalance).toMatchObject({ balance: money('350.5000'), currencyId: baseCurrencyId });

      const trialRes = await apiRequest(
        request,
        'GET',
        `/api/ledger/reports/trial-balance?periodId=${encodeURIComponent(febPeriodId)}&page=1&pageSize=100`,
        { token, headers },
      );
      expect(trialRes.status()).toBe(200);
      const trialBody = await readJsonSafe<{
        zeroSumCheck?: boolean;
        totals?: { periodDebit: MoneyInput; periodCredit: MoneyInput; ytdDebit: MoneyInput; ytdCredit: MoneyInput };
        rows?: Array<{ accountId: string | null; periodDebit: MoneyInput; periodCredit: MoneyInput; closingBalance: MoneyInput }>;
      }>(trialRes);
      expect(trialBody?.zeroSumCheck).toBe(true);
      expect(trialBody?.totals).toMatchObject({
        periodDebit: money('250.5000'),
        periodCredit: money('250.5000'),
        ytdDebit: money('350.5000'),
        ytdCredit: money('350.5000'),
      });
      expect(trialBody?.rows?.find((row) => row.accountId === cashId)).toMatchObject({
        periodDebit: money('250.5000'),
        periodCredit: money('0.0000'),
        closingBalance: money('350.5000'),
      });

      // 6. Verify base-currency posting fence (#12003) blocks base-currency change after posting.
      const blockedPromote = await apiRequest(request, 'PUT', '/api/currencies/currencies', {
        token,
        headers,
        data: { id: altCurrencyId, isBase: true },
      });
      expect(blockedPromote.status(), 'base currency change must be fenced with 409 after posting').toBe(409);
      const blockedBody = await readJsonSafe<{ code?: string }>(blockedPromote);
      expect(blockedBody?.code).toBe('base_currency_locked');
    } finally {
      if (tenantId) {
        await withClient((client) =>
          client.query('delete from module_configs where module_id = $1 and tenant_id = $2', ['sales_invoices_gl_posting', tenantId]),
        );
      }
      await deleteCurrenciesEntityIfExists(request, token, '/api/currencies/currencies', altCurrencyId, { headers }).catch(() => undefined);
      await deleteCurrenciesEntityIfExists(request, token, '/api/currencies/currencies', baseCurrencyId, { headers }).catch(() => undefined);
      await deleteOrganizationIfExists(request, token, organizationId);
      await deleteGeneralEntityIfExists(request, token, '/api/directory/tenants', tenantId);
    }
  });
});
