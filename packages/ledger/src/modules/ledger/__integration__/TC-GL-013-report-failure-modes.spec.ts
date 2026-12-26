import type { MoneyInput } from '@open-mercato/shared/lib/money';
import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { deleteGeneralEntityIfExists, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { createCurrencyFixture, generateUniqueCurrencyCode } from '@open-mercato/core/helpers/integration/currenciesFixtures';
import {
  createAccountFixture,
  createAccountTypeFixture,
  createFiscalPeriodFixture,
  seedJournalEntryInDb,
  setLedgerScopeStateInDb,
} from '@open-mercato/core/helpers/integration/ledgerFixtures';

/**
 * TC-GL-013: report refusals on a real database, for both
 * `GET /api/ledger/accounts/:id/balance` and `GET /api/ledger/reports/trial-balance`.
 *
 * - no base currency, then two base currencies → 422 `accounting_policy_unavailable`;
 * - postings on an account whose account type is gone → 503 `report_hierarchy_invalid`;
 * - "all organizations" selected (`om_selected_org=__all__`) → 400 `organization_required`;
 * - a fiscal period that does not belong to an unambiguous 12-month year → 422 `fiscal_year_unavailable`.
 *
 * The API refuses to create the broken states (two bases, a deleted type that
 * still has accounts), so they are produced with direct SQL on the throwaway
 * organization. No response may carry figures.
 */

async function createTenant(request: APIRequestContext, token: string, name: string): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/directory/tenants', { token, data: { name } });
  const body = await readJsonSafe<{ id?: string }>(response);
  expect(response.status()).toBe(201);
  return body?.id as string;
}

function scopedHeaders(tenantId: string, organizationId: string): Record<string, string> {
  return { Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=${encodeURIComponent(organizationId)}` };
}

type Body = { error?: string; balance?: MoneyInput; rows?: unknown; totals?: unknown };

test.describe('TC-GL-013: report refusals on a real database', () => {
  test('refuses without a single base currency, with a missing account type, and for all organizations', async ({ request }) => {
    test.setTimeout(120_000);
    const token = await getAuthToken(request, 'superadmin');
    const stamp = randomUUID();
    let tenantId: string | null = null;
    let organizationId: string | null = null;

    try {
      tenantId = await createTenant(request, token, `QA TC-GL-013 Tenant ${stamp}`);
      organizationId = await createOrganizationFixture(request, token, { name: `QA TC-GL-013 Organization ${stamp}`, tenantId });
      const scope = { tenantId, organizationId };
      const headers = scopedHeaders(tenantId, organizationId);

      await setLedgerScopeStateInDb({ ...scope, idempotencyKeyRequired: true });
      const currencyCode = generateUniqueCurrencyCode();
      const money = (amount: string): MoneyInput => ({ amount, currencyCode });
      const firstCurrency = await createCurrencyFixture(request, token, {
        code: currencyCode, name: 'QA TC-GL-013 First', organizationId, tenantId, headers,
      });
      const secondCurrency = await createCurrencyFixture(request, token, {
        code: generateUniqueCurrencyCode(), name: 'QA TC-GL-013 Second', organizationId, tenantId, headers,
      });
      const febId = await createFiscalPeriodFixture(request, token, { ...scope, startDate: '2025-01-01', endDate: '2025-01-31' }, { headers })
        .then(() => createFiscalPeriodFixture(request, token, { ...scope, startDate: '2025-02-01', endDate: '2025-02-28' }, { headers }));
      const assetType = await createAccountTypeFixture(request, token, { ...scope, number: '101', name: 'QA assets', normalBalance: 'DEBIT' }, { headers });
      const equityType = await createAccountTypeFixture(request, token, { ...scope, number: '801', name: 'QA equity', normalBalance: 'CREDIT' }, { headers });
      const cash = await createAccountFixture(request, token, { ...scope, number: '101-1', accountTypeId: assetType, description: 'QA cash' }, { headers });
      const equity = await createAccountFixture(request, token, { ...scope, number: '801-1', accountTypeId: equityType, description: 'QA equity' }, { headers });

      const balance = async (requestHeaders = headers) => {
        const response = await apiRequest(request, 'GET', `/api/ledger/accounts/${cash}/balance?asOf=2025-02-28`, { token, headers: requestHeaders });
        return { status: response.status(), body: ((await readJsonSafe<Body>(response)) ?? {}) as Body };
      };
      const trial = async (requestHeaders = headers, periodId = febId) => {
        const response = await apiRequest(request, 'GET', `/api/ledger/reports/trial-balance?periodId=${periodId}`, { token, headers: requestHeaders });
        return { status: response.status(), body: ((await readJsonSafe<Body>(response)) ?? {}) as Body };
      };
      const expectRefusal = (result: { status: number; body: Body }, status: number, error: string) => {
        expect(result.status, error).toBe(status);
        expect(result.body.error).toBe(error);
        expect(result.body).not.toHaveProperty('balance');
        expect(result.body).not.toHaveProperty('rows');
        expect(result.body).not.toHaveProperty('totals');
      };

      // Precondition: a new organization has no base currency of its own.
      const bases = await withClient((client) => client.query<{ count: string }>(
        'select count(*)::text as count from currencies where tenant_id = $1 and organization_id = $2 and is_base = true and deleted_at is null',
        [tenantId, organizationId],
      ));
      expect(bases.rows[0].count, 'fixture organization starts without a base currency').toBe('0');

      // No base currency.
      expectRefusal(await balance(), 422, 'accounting_policy_unavailable');
      expectRefusal(await trial(), 422, 'accounting_policy_unavailable');

      // Exactly one base: both reports work.
      const promote = await apiRequest(request, 'PUT', '/api/currencies/currencies', { token, headers, data: { id: firstCurrency, isBase: true } });
      expect(promote.status()).toBe(200);
      const setBaseActive = (active: boolean) => withClient((client) => client.query(
        'update currencies set is_active = $1 where id = $2 and tenant_id = $3 and organization_id = $4',
        [active, firstCurrency, tenantId, organizationId],
      ));
      await setBaseActive(false);
      try {
        expectRefusal(await balance(), 422, 'accounting_policy_unavailable');
        expectRefusal(await trial(), 422, 'accounting_policy_unavailable');
      } finally {
        await setBaseActive(true);
      }

      // Postings are seeded through the DB (bypassing postJournalEntry), so the base they use is attested here.
      // Postings come after the base: once the scope has postings the base can no longer change.
      await seedJournalEntryInDb({
        ...scope, currencyId: firstCurrency, operationDate: '2025-01-02', sequenceNumber: 1,
        lines: [{ accountId: cash, debit: '10.0000', credit: '0' }, { accountId: equity, debit: '0', credit: '10.0000' }],
      });
      await setLedgerScopeStateInDb({ ...scope, attestBaseCurrency: true });
      const okBalance = await balance();
      expect(okBalance.status).toBe(200);
      expect(okBalance.body.balance).toEqual(money('10.0000'));
      expect((await trial()).status).toBe(200);

      await setBaseActive(false);
      try {
        const inactive = await balance();
        expect(inactive.status).toBe(200);
        expect(inactive.body.balance).toEqual(money('10.0000'));
        expect((await trial()).status).toBe(200);
      } finally {
        await setBaseActive(true);
      }

      // Two base currencies (the API never allows this; only a broken writer could produce it).
      await withClient((client) => client.query(
        'update currencies set is_base = true where id = $1 and tenant_id = $2 and organization_id = $3',
        [secondCurrency, tenantId, organizationId],
      ));
      expectRefusal(await balance(), 422, 'accounting_policy_unavailable');
      expectRefusal(await trial(), 422, 'accounting_policy_unavailable');
      await withClient((client) => client.query('update currencies set is_base = false where id = $1', [secondCurrency]));
      expect((await balance()).status).toBe(200);

      // "All organizations" selected: a balance belongs to one organization's books.
      const allOrganizations = { Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=__all__` };
      expect((await balance(allOrganizations)).body.error).toBe('organization_required');
      expect((await balance(allOrganizations)).status).toBe(400);
      expect((await trial(allOrganizations)).status).toBe(400);
      expect((await trial(allOrganizations)).body.error).toBe('organization_required');

      // A period outside any unambiguous 12-month year (it crosses the boundary of the run that starts in January).
      const longPeriod = await createFiscalPeriodFixture(request, token, { ...scope, startDate: '2025-03-01', endDate: '2026-01-31' }, { headers });
      expectRefusal(await trial(headers, longPeriod), 422, 'fiscal_year_unavailable');

      // Postings on an account whose type is gone (the API refuses to delete a type that still has accounts).
      await withClient((client) => client.query(
        'update ledger_account_types set deleted_at = now() where id = $1 and tenant_id = $2 and organization_id = $3',
        [assetType, tenantId, organizationId],
      ));
      expectRefusal(await balance(), 503, 'report_hierarchy_invalid');
      expectRefusal(await trial(), 503, 'report_hierarchy_invalid');
      await withClient((client) => client.query('update ledger_account_types set deleted_at = null where id = $1', [assetType]));
      expect((await balance()).status).toBe(200);
    } finally {
      await deleteOrganizationIfExists(request, token, organizationId);
      await deleteGeneralEntityIfExists(request, token, '/api/directory/tenants', tenantId);
    }
  });
});
