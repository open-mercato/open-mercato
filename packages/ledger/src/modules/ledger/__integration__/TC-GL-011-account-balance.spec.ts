import type { MoneyInput } from '@open-mercato/shared/lib/money';
import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  createOrganizationFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { deleteGeneralEntityIfExists, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  createCurrencyFixture,
  generateUniqueCurrencyCode,
  deleteCurrenciesEntityIfExists,
} from '@open-mercato/core/helpers/integration/currenciesFixtures';
import {
  createAccountFixture,
  createAccountTypeFixture,
  seedJournalEntryInDb,
  setLedgerScopeStateInDb,
} from '@open-mercato/core/helpers/integration/ledgerFixtures';

/**
 * TC-GL-011: `GET /api/ledger/accounts/:id/balance` against real postings.
 *
 * Spec: .ai/specs/2026-09-09-general-ledger-account-balances.md (Phase 1
 * reporting pilot, API Contracts). Covers: the normal-balance sign for DEBIT
 * and CREDIT accounts, the accounting-date (`operationDate`) cut-off, exact
 * four-digit decimal strings, the base `currencyId`, the default as-of day,
 * the selected organization (not the token's home organization), 400 for a
 * malformed date, 404 for a missing, deleted or foreign-organization account,
 * 422 for a future date, and 403 without `ledger.reports.view`.
 *
 * Journal entries are seeded through the DB (no posting route in Phase 1).
 * Entries are append-only and have no DELETE route, so the throwaway tenant's
 * posted rows stay behind; the organization and tenant are deleted.
 */

type BalanceBody = {
  accountId?: string;
  asOf?: string;
  balance?: MoneyInput;
  currencyId?: string;
  currency?: unknown;
  balanceInAccountCurrency?: unknown;
  error?: string;
  message?: string;
};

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

test.describe('TC-GL-011: account balance as of a date', () => {
  test('returns the normal-side balance from posted lines in the selected organization', async ({ request }) => {
    const token = await getAuthToken(request, 'superadmin');
    const stamp = randomUUID();
    let tenantId: string | null = null;
    let organizationId: string | null = null;
    let otherOrganizationId: string | null = null;
    let currencyId: string | null = null;
    let userId: string | null = null;
    let headers: Record<string, string> = {};

    try {
      tenantId = await createTenant(request, token, `QA TC-GL-011 Tenant ${stamp}`);
      organizationId = await createOrganizationFixture(request, token, {
        name: `QA TC-GL-011 Organization ${stamp}`,
        tenantId,
      });
      otherOrganizationId = await createOrganizationFixture(request, token, {
        name: `QA TC-GL-011 Other Organization ${stamp}`,
        tenantId,
      });
      const scope = { tenantId, organizationId };
      headers = scopedHeaders(scope);
      const otherHeaders = scopedHeaders({ tenantId, organizationId: otherOrganizationId });

      const currencyCode = generateUniqueCurrencyCode();
      const money = (amount: string): MoneyInput => ({ amount, currencyCode });
      currencyId = await createCurrencyFixture(request, token, {
        code: currencyCode,
        name: 'QA TC-GL-011 Base Currency',
        organizationId,
        tenantId,
        headers,
      });
      const promote = await apiRequest(request, 'PUT', '/api/currencies/currencies', {
        token,
        headers,
        data: { id: currencyId, isBase: true },
      });
      expect(promote.status(), 'the fixture currency becomes the base currency').toBe(200);

      const assetTypeId = await createAccountTypeFixture(
        request, token, { ...scope, number: '101', name: 'QA assets', normalBalance: 'DEBIT' }, { headers },
      );
      const equityTypeId = await createAccountTypeFixture(
        request, token, { ...scope, number: '801', name: 'QA equity', normalBalance: 'CREDIT' }, { headers },
      );
      const cashId = await createAccountFixture(
        request, token, { ...scope, number: '101-1', accountTypeId: assetTypeId, description: 'QA cash' }, { headers },
      );
      const bankId = await createAccountFixture(
        request, token, { ...scope, number: '101-2', accountTypeId: assetTypeId, description: 'QA bank' }, { headers },
      );
      const equityId = await createAccountFixture(
        request, token, { ...scope, number: '801-1', accountTypeId: equityTypeId, description: 'QA capital' }, { headers },
      );
      const unusedId = await createAccountFixture(
        request, token, { ...scope, number: '101-9', accountTypeId: assetTypeId, description: 'QA unused' }, { headers },
      );

      await seedJournalEntryInDb({
        organizationId, tenantId, currencyId,
        operationDate: '2026-01-15',
        lines: [
          { accountId: cashId, debit: '100.1234', credit: '0' },
          { accountId: equityId, debit: '0', credit: '100.1234' },
        ],
      });
      await seedJournalEntryInDb({
        organizationId, tenantId, currencyId,
        operationDate: '2026-02-10',
        lines: [
          { accountId: bankId, debit: '50.0000', credit: '0' },
          { accountId: cashId, debit: '0', credit: '30.0001' },
          { accountId: equityId, debit: '0', credit: '19.9999' },
        ],
      });

      const balance = async (accountId: string, query = '', requestHeaders = headers, requestToken = token) => {
        const response = await apiRequest(
          request, 'GET', `/api/ledger/accounts/${accountId}/balance${query}`, { token: requestToken, headers: requestHeaders },
        );
        return { status: response.status(), body: (await readJsonSafe<BalanceBody>(response)) ?? {} };
      };

      // Reports stay disabled until the organization requires Idempotency-Key on account creates.
      const gated = await balance(cashId, '?asOf=2026-01-31');
      expect(gated.status).toBe(503);
      expect(gated.body.error).toBe('reporting_not_activated');
      expect(gated.body).not.toHaveProperty('balance');
      await setLedgerScopeStateInDb({ tenantId: tenantId as string, organizationId: organizationId as string, idempotencyKeyRequired: true, attestBaseCurrency: true });
      await setLedgerScopeStateInDb({ tenantId: tenantId as string, organizationId: otherOrganizationId as string, idempotencyKeyRequired: true });

      // Before the first posting every balance is zero.
      const beforeFirst = await balance(cashId, '?asOf=2026-01-14');
      expect(beforeFirst.status).toBe(200);
      expect(beforeFirst.body).toEqual({
        accountId: cashId,
        asOf: '2026-01-14',
        balance: money('0.0000'),
        currencyId,
        currency: null,
        balanceInAccountCurrency: null,
      });

      // After the January entry: DEBIT and CREDIT accounts both show a positive balance on their normal side.
      expect((await balance(cashId, '?asOf=2026-01-31')).body.balance).toEqual(money('100.1234'));
      expect((await balance(equityId, '?asOf=2026-01-31')).body.balance).toEqual(money('100.1234'));
      expect((await balance(bankId, '?asOf=2026-01-31')).body.balance).toEqual(money('0.0000'));

      // The February entry counts from its accounting date, inclusive.
      expect((await balance(cashId, '?asOf=2026-02-09')).body.balance).toEqual(money('100.1234'));
      expect((await balance(cashId, '?asOf=2026-02-10')).body.balance).toEqual(money('70.1233'));
      expect((await balance(bankId, '?asOf=2026-02-10')).body.balance).toEqual(money('50.0000'));
      expect((await balance(equityId, '?asOf=2026-02-10')).body.balance).toEqual(money('120.1233'));
      expect((await balance(unusedId, '?asOf=2026-02-10')).body.balance).toEqual(money('0.0000'));

      // Without asOf the current UTC day applies and includes every past posting.
      const today = await balance(cashId);
      expect(today.status).toBe(200);
      expect(today.body.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(today.body.balance).toEqual(money('70.1233'));

      // Input validation and refusals carry no figures.
      const badDate = await balance(cashId, '?asOf=2026-02-30');
      expect(badDate.status).toBe(400);
      expect(badDate.body.error).toBe('invalid_input');
      expect(badDate.body).not.toHaveProperty('balance');

      const future = await balance(cashId, '?asOf=2099-12-31');
      expect(future.status).toBe(422);
      expect(future.body.error).toBe('report_future_date_unsupported');
      expect(future.body).not.toHaveProperty('balance');

      const missing = await balance(randomUUID());
      expect(missing.status).toBe(404);
      expect(missing.body.error).toBe('account_not_found');

      // The selected organization decides: the same account is invisible from another organization.
      const foreign = await balance(cashId, '?asOf=2026-02-10', otherHeaders);
      expect(foreign.status).toBe(404);
      expect(foreign.body).not.toHaveProperty('balance');

      // A deleted account is not found.
      const deleteUnused = await apiRequest(request, 'DELETE', `/api/ledger/accounts?id=${unusedId}`, { token, headers });
      expect(deleteUnused.status(), 'an account without postings can be deleted').toBe(200);
      expect((await balance(unusedId)).status).toBe(404);

      // Without ledger.reports.view the route is forbidden; with it the user reads their selected organization.
      const userEmail = `qa-gl-011-${stamp}@example.com`;
      const userPassword = `Test-${stamp}!`;
      userId = await createUserFixture(request, token, {
        email: userEmail,
        password: userPassword,
        organizationId,
        roles: [],
      });
      const grant = async (features: string[]) => {
        const response = await apiRequest(request, 'PUT', '/api/auth/users/acl', {
          token,
          data: { userId, tenantId, organizations: [organizationId], features },
        });
        expect(response.status()).toBe(200);
      };
      await grant(['ledger.accounts.view']);
      const viewerToken = await getAuthToken(request, userEmail, userPassword);
      expect((await balance(cashId, '?asOf=2026-02-10', {}, viewerToken)).status).toBe(403);

      await grant(['ledger.accounts.view', 'ledger.reports.view']);
      const reporterToken = await getAuthToken(request, userEmail, userPassword);
      const reporter = await balance(cashId, '?asOf=2026-02-10', {}, reporterToken);
      expect(reporter.status).toBe(200);
      expect(reporter.body.balance).toEqual(money('70.1233'));
    } finally {
      await deleteUserIfExists(request, token, userId);
      await deleteCurrenciesEntityIfExists(request, token, '/api/currencies/currencies', currencyId, { headers }).catch(() => undefined);
      await deleteOrganizationIfExists(request, token, otherOrganizationId);
      await deleteOrganizationIfExists(request, token, organizationId);
      await deleteGeneralEntityIfExists(request, token, '/api/directory/tenants', tenantId);
    }
  });
});
