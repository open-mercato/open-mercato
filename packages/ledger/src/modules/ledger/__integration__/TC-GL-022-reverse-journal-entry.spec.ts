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
  createFiscalPeriodFixture,
  seedJournalEntryInDb,
  setLedgerScopeStateInDb,
} from '@open-mercato/core/helpers/integration/ledgerFixtures';

/**
 * TC-GL-022: `POST /api/ledger/journal-entries/:id/reverse`.
 *
 * Covers: 422 no_fiscal_period when no period covers today, 422
 * fiscal_period_locked when today's period is locked, 201 with the reversal
 * dated today in the selected organization and its lines inverted, 409 with
 * the existing reversal id on a repeated request, 409 cannot_reverse_reversal,
 * 404 for a missing entry and for an entry of another organization, 422
 * organization_required under "All organizations", 403 without
 * ledger.entries.post.
 *
 * The reversal date is the database UTC day. The spec reads it from the
 * response and checks it lies between the runner's UTC day before and after
 * the call; the fiscal period spans three months around that day.
 *
 * Entries are append-only and have no DELETE route, so the throwaway tenant's
 * posted rows stay behind; the organizations and tenant are deleted.
 */

type ReverseBody = {
  journalEntryId?: string;
  sequenceNumber?: number;
  reversedEntryId?: string;
  operationDate?: string;
  reversalEntryId?: string | null;
  error?: string;
  message?: string;
};

type EntryDetail = {
  id: string;
  type?: string;
  operationDate?: string;
  lines?: Array<{ accountId?: string; debit?: string; credit?: string }>;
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

function utcDay(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * A period from the first day of the previous UTC month to the last day of
 * the next one, so it covers the database's current day whatever the
 * runner's clock says.
 */
function periodAroundToday(): { startDate: string; endDate: string } {
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const iso = (date: Date) => date.toISOString().slice(0, 10);
  return {
    startDate: iso(new Date(Date.UTC(year, month - 1, 1))),
    endDate: iso(new Date(Date.UTC(year, month + 2, 0))),
  };
}

test.describe('TC-GL-022: reverse a journal entry', () => {
  test('reverses once, on today, in the selected organization, and refuses everything else', async ({ request }) => {
    const token = await getAuthToken(request, 'superadmin');
    const stamp = randomUUID();
    const period = periodAroundToday();
    let tenantId: string | null = null;
    let organizationId: string | null = null;
    let otherOrganizationId: string | null = null;
    let currencyId: string | null = null;
    let userId: string | null = null;
    let headers: Record<string, string> = {};

    try {
      tenantId = await createTenant(request, token, `QA TC-GL-022 Tenant ${stamp}`);
      organizationId = await createOrganizationFixture(request, token, {
        name: `QA TC-GL-022 Organization ${stamp}`,
        tenantId,
      });
      otherOrganizationId = await createOrganizationFixture(request, token, {
        name: `QA TC-GL-022 Other Organization ${stamp}`,
        tenantId,
      });
      const scope = { tenantId, organizationId };
      headers = scopedHeaders(scope);
      const otherHeaders = scopedHeaders({ tenantId, organizationId: otherOrganizationId });
      const allOrganizationsHeaders = {
        Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=__all__`,
      };

      currencyId = await createCurrencyFixture(request, token, {
        code: generateUniqueCurrencyCode(),
        name: 'QA TC-GL-022 Base Currency',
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
      const equityId = await createAccountFixture(
        request, token, { ...scope, number: '801-1', accountTypeId: equityTypeId, description: 'QA capital' }, { headers },
      );

      const entryId = await seedJournalEntryInDb({
        organizationId, tenantId, currencyId,
        operationDate: period.startDate,
        lines: [
          { accountId: cashId, debit: '120.5000', credit: '0' },
          { accountId: equityId, debit: '0', credit: '120.5000' },
        ],
      });
      await setLedgerScopeStateInDb({ tenantId, organizationId, attestBaseCurrency: true });

      const reverse = async (
        id: string,
        options: { requestHeaders?: Record<string, string>; requestToken?: string; data?: unknown } = {},
      ) => {
        const response = await apiRequest(request, 'POST', `/api/ledger/journal-entries/${id}/reverse`, {
          token: options.requestToken ?? token,
          headers: options.requestHeaders ?? headers,
          data: options.data ?? {},
        });
        return { status: response.status(), body: (await readJsonSafe<ReverseBody>(response)) ?? {} };
      };

      // No fiscal period covers today yet.
      const noPeriod = await reverse(entryId);
      expect(noPeriod.status).toBe(422);
      expect(noPeriod.body.error).toBe('no_fiscal_period');

      // Today's period is locked.
      const periodId = await createFiscalPeriodFixture(
        request, token, { ...scope, ...period }, { headers },
      );
      const lock = await apiRequest(request, 'POST', `/api/ledger/fiscal-periods/${periodId}/lock`, { token, headers });
      expect(lock.status(), 'lock today\'s period').toBe(200);
      const locked = await reverse(entryId);
      expect(locked.status).toBe(422);
      expect(locked.body.error).toBe('fiscal_period_locked');
      const unlock = await apiRequest(request, 'POST', `/api/ledger/fiscal-periods/${periodId}/unlock`, { token, headers });
      expect(unlock.status(), 'unlock today\'s period').toBe(200);

      // "All organizations" is refused, never resolved to the token's home organization.
      const allOrganizations = await reverse(entryId, { requestHeaders: allOrganizationsHeaders });
      expect(allOrganizations.status).toBe(422);
      expect(allOrganizations.body.error).toBe('organization_required');

      // The entry is invisible from another organization, and a missing entry is not found.
      const foreign = await reverse(entryId, { requestHeaders: otherHeaders });
      expect(foreign.status).toBe(404);
      expect(foreign.body.error).toBe('journal_entry_not_found');
      const missing = await reverse(randomUUID());
      expect(missing.status).toBe(404);
      expect(missing.body.error).toBe('journal_entry_not_found');

      // Without ledger.entries.post the route is forbidden.
      const userEmail = `qa-gl-022-${stamp}@example.com`;
      const userPassword = `Test-${stamp}!`;
      userId = await createUserFixture(request, token, {
        email: userEmail,
        password: userPassword,
        organizationId,
        roles: [],
      });
      const grant = await apiRequest(request, 'PUT', '/api/auth/users/acl', {
        token,
        data: { userId, tenantId, organizations: [organizationId], features: ['ledger.entries.view'] },
      });
      expect(grant.status()).toBe(200);
      const viewerToken = await getAuthToken(request, userEmail, userPassword);
      const forbidden = await reverse(entryId, { requestToken: viewerToken, requestHeaders: {} });
      expect(forbidden.status).toBe(403);

      // The reversal: 201, dated on the database day, every line inverted.
      const dayBefore = utcDay();
      const reversed = await reverse(entryId, { data: { description: 'QA TC-GL-022 correction' } });
      const dayAfter = utcDay();
      expect(reversed.status).toBe(201);
      expect(reversed.body.reversedEntryId).toBe(entryId);
      const reversalDate = reversed.body.operationDate as string;
      expect(reversalDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(reversalDate >= dayBefore && reversalDate <= dayAfter, `reversal date ${reversalDate} within [${dayBefore}, ${dayAfter}]`).toBeTruthy();
      const reversalId = reversed.body.journalEntryId as string;
      expect(typeof reversalId).toBe('string');

      const detail = await apiRequest(
        request, 'GET', `/api/ledger/journal-entries?id=${encodeURIComponent(reversalId)}`, { token, headers },
      );
      expect(detail.status()).toBe(200);
      const reversal = (await readJsonSafe<{ items?: EntryDetail[] }>(detail))?.items?.[0];
      expect(reversal?.type).toBe('REVERSAL');
      const lines = reversal?.lines ?? [];
      expect(lines).toHaveLength(2);
      expect(lines.find((line) => line.accountId === cashId)).toMatchObject({ debit: '0.0000', credit: '120.5000' });
      expect(lines.find((line) => line.accountId === equityId)).toMatchObject({ debit: '120.5000', credit: '0.0000' });

      // A repeated request (double click, retry) answers 409 with the reversal that exists.
      const again = await reverse(entryId);
      expect(again.status).toBe(409);
      expect(again.body.error).toBe('journal_entry_already_reversed');
      expect(again.body.reversalEntryId).toBe(reversalId);

      // A reversal cannot itself be reversed.
      const ofReversal = await reverse(reversalId);
      expect(ofReversal.status).toBe(409);
      expect(ofReversal.body.error).toBe('cannot_reverse_reversal');
    } finally {
      await deleteUserIfExists(request, token, userId);
      await deleteCurrenciesEntityIfExists(request, token, '/api/currencies/currencies', currencyId, { headers }).catch(() => undefined);
      await deleteOrganizationIfExists(request, token, otherOrganizationId);
      await deleteOrganizationIfExists(request, token, organizationId);
      await deleteGeneralEntityIfExists(request, token, '/api/directory/tenants', tenantId);
    }
  });
});
