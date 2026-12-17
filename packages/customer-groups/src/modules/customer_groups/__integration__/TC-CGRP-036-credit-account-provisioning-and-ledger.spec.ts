import { expect, test, type APIResponse } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures';
import {
  createRandomCurrencyFixture,
  deleteCurrenciesEntityIfExists,
} from '@open-mercato/core/helpers/integration/currenciesFixtures';
import {
  OPTIMISTIC_LOCK_CONFLICT_CODE,
  OPTIMISTIC_LOCK_HEADER_NAME,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers';
import { uniqueStamp } from './helpers';
import {
  CREDIT_ACCOUNTS_PATH,
  deleteCreditAccountsInDb,
  ledgerPath,
  listCreditAccounts,
  seedLedgerEntries,
  type CreditAccountRow,
  type LedgerBody,
} from './creditAccountFixtures';

export const integrationMeta = { dependsOnModules: ['customer_groups', 'customers', 'currencies'] };

const COMPANIES_PATH = '/api/customers/companies';
const CURRENCIES_PATH = '/api/currencies/currencies';
const UNDO_PATH = '/api/audit_logs/audit-logs/actions/undo';

function readUndoToken(response: APIResponse): string {
  const header = response.headers()['x-om-operation'] ?? '';
  const encoded = header.startsWith('omop:') ? header.slice(5) : '';
  expect(encoded, 'the command-bound PUT must carry an omop: operation payload').not.toBe('');
  const payload = JSON.parse(decodeURIComponent(encoded)) as { undoToken?: string };
  expect(typeof payload.undoToken, 'the operation payload carries an undo token').toBe('string');
  return payload.undoToken as string;
}

function lockHeader(updatedAt: string | null | undefined): Record<string, string> {
  expect(typeof updatedAt, 'the row must expose updated_at for optimistic locking').toBe('string');
  return { [OPTIMISTIC_LOCK_HEADER_NAME]: new Date(updatedAt as string).toISOString() };
}

/**
 * TC-CGRP-036: Release 5 step CG3a — operator provisioning (`POST …/credit-accounts`),
 * the audited limit and hold update (`PUT`, command `customer_groups.credit_account.update`)
 * and the read-only ledger (`GET …/credit-accounts/:id/ledger`).
 *
 * - POST returns the account with a MoneyInput limit; a duplicate answers 409
 *   credit_account_exists; a 0-dp currency answers 400 credit_currency_unsupported; a JSON
 *   number or an over-precise amount answers 400 invalid_amount; isOnHold needs a reason;
 * - list and detail carry creditLimit, exposure and available as MoneyInput plus updated_at;
 * - a stale lock header answers 409; a limit change is undone through the operation token;
 *   turning the hold off clears the reason;
 * - the ledger is newest first, paginated, with MoneyInput amounts and the decrypted note.
 *
 * Source: .ai/specs/2026-08-14-customer-groups-and-b2b-terms.md §5.4, §5.5, §9.
 */
test.describe('TC-CGRP-036: credit account provisioning, update and ledger', () => {
  test('provision, refuse bad input, update with lock and undo, read the ledger', async ({ request }) => {
    test.slow();
    const adminToken = await getAuthToken(request, 'admin');
    const { tenantId, organizationId } = getTokenContext(adminToken);
    const stamp = uniqueStamp();

    let currencyId: string | null = null;
    let zeroDecimalCurrencyId: string | null = null;
    let companyId: string | null = null;
    let accountId: string | null = null;

    try {
      const currency = await createRandomCurrencyFixture(request, adminToken, {
        name: `QA CGRP 036 ${stamp}`,
        decimalPlaces: 2,
      });
      currencyId = currency.id;
      const zeroDecimalCurrency = await createRandomCurrencyFixture(request, adminToken, {
        name: `QA CGRP 036 0dp ${stamp}`,
        decimalPlaces: 0,
      });
      zeroDecimalCurrencyId = zeroDecimalCurrency.id;
      companyId = await createCompanyFixture(request, adminToken, `QA CGRP 036 Company ${stamp}`);

      // --- POST: shape ---
      const createResponse = await apiRequest(request, 'POST', CREDIT_ACCOUNTS_PATH, {
        token: adminToken,
        data: { customerId: companyId, creditLimit: { amount: '2500.50', currencyCode: currency.code.toLowerCase() } },
      });
      expect(createResponse.status(), 'POST should be 201').toBe(201);
      const created = await readJsonSafe<{
        id?: string;
        organizationId?: string;
        customerId?: string;
        currencyCode?: string;
        creditLimit?: { amount: string; currencyCode: string };
        isOnHold?: boolean;
        updatedAt?: string;
      }>(createResponse);
      accountId = created?.id ?? null;
      expect(typeof accountId).toBe('string');
      expect(created).toMatchObject({
        organizationId,
        customerId: companyId,
        currencyCode: currency.code,
        creditLimit: { amount: '2500.5', currencyCode: currency.code },
        isOnHold: false,
      });
      expect(typeof created?.updatedAt).toBe('string');

      // --- POST: duplicate and refusals ---
      const duplicateResponse = await apiRequest(request, 'POST', CREDIT_ACCOUNTS_PATH, {
        token: adminToken,
        data: { customerId: companyId, creditLimit: { amount: '10.00', currencyCode: currency.code } },
      });
      expect(duplicateResponse.status(), 'duplicate POST must 409').toBe(409);
      expect((await readJsonSafe<{ code?: string }>(duplicateResponse))?.code).toBe('credit_account_exists');

      const zeroDecimalResponse = await apiRequest(request, 'POST', CREDIT_ACCOUNTS_PATH, {
        token: adminToken,
        data: { customerId: companyId, creditLimit: { amount: '1000', currencyCode: zeroDecimalCurrency.code } },
      });
      expect(zeroDecimalResponse.status(), 'a 0-dp currency must 400').toBe(400);
      expect((await readJsonSafe<{ code?: string }>(zeroDecimalResponse))?.code).toBe('credit_currency_unsupported');

      for (const amount of [10, '10.005']) {
        const invalidAmountResponse = await apiRequest(request, 'POST', CREDIT_ACCOUNTS_PATH, {
          token: adminToken,
          data: { customerId: companyId, creditLimit: { amount, currencyCode: currency.code } },
        });
        expect(invalidAmountResponse.status(), `amount ${JSON.stringify(amount)} must 400`).toBe(400);
        expect((await readJsonSafe<{ code?: string }>(invalidAmountResponse))?.code).toBe('invalid_amount');
      }

      const holdWithoutReasonResponse = await apiRequest(request, 'POST', CREDIT_ACCOUNTS_PATH, {
        token: adminToken,
        data: {
          customerId: companyId,
          creditLimit: { amount: '10.00', currencyCode: currency.code },
          isOnHold: true,
        },
      });
      expect(holdWithoutReasonResponse.status(), 'isOnHold without holdReason must 400').toBe(400);

      // --- list and detail: MoneyInput values plus updated_at ---
      const expectedRow = {
        id: accountId,
        customer_id: companyId,
        currency_code: currency.code,
        is_on_hold: false,
        creditLimit: { amount: '2500.5', currencyCode: currency.code },
        exposure: { amount: '0', currencyCode: currency.code },
        available: { amount: '2500.5', currencyCode: currency.code },
      };
      const list = await listCreditAccounts(request, adminToken, `customerId=${encodeURIComponent(companyId)}`);
      expect(list.status).toBe(200);
      expect(list.items).toHaveLength(1);
      expect(list.items[0]).toMatchObject(expectedRow);
      expect(list.items[0]).not.toHaveProperty('credit_limit_amount');
      const readDetail = async (): Promise<CreditAccountRow> => {
        const detail = await listCreditAccounts(request, adminToken, `id=${accountId}`);
        expect(detail.status).toBe(200);
        expect(detail.items).toHaveLength(1);
        return detail.items[0];
      };
      const initial = await readDetail();
      expect(initial).toMatchObject(expectedRow);
      expect(typeof initial.updated_at).toBe('string');

      // --- PUT: limit change, stale lock, undo ---
      const limitChangeResponse = await apiRequest(request, 'PUT', CREDIT_ACCOUNTS_PATH, {
        token: adminToken,
        data: { id: accountId, creditLimit: { amount: '4000.00', currencyCode: currency.code } },
        headers: lockHeader(initial.updated_at),
      });
      expect(limitChangeResponse.status(), 'PUT with the current lock should be 200').toBe(200);
      const undoToken = readUndoToken(limitChangeResponse);
      const afterChange = await readDetail();
      expect(afterChange.creditLimit).toEqual({ amount: '4000', currencyCode: currency.code });

      const staleResponse = await apiRequest(request, 'PUT', CREDIT_ACCOUNTS_PATH, {
        token: adminToken,
        data: { id: accountId, creditLimit: { amount: '1.00', currencyCode: currency.code } },
        headers: lockHeader(initial.updated_at),
      });
      expect(staleResponse.status(), 'PUT with a stale lock must 409').toBe(409);
      expect((await readJsonSafe<{ code?: string }>(staleResponse))?.code).toBe(OPTIMISTIC_LOCK_CONFLICT_CODE);

      const undoResponse = await apiRequest(request, 'POST', UNDO_PATH, { token: adminToken, data: { undoToken } });
      expect(undoResponse.status(), 'undo should be 200').toBe(200);
      const afterUndo = await readDetail();
      expect(afterUndo.creditLimit, 'undo restores the previous limit').toEqual({
        amount: '2500.5',
        currencyCode: currency.code,
      });

      // --- PUT: hold on, then off clears the reason ---
      const holdOnResponse = await apiRequest(request, 'PUT', CREDIT_ACCOUNTS_PATH, {
        token: adminToken,
        data: { id: accountId, isOnHold: true, holdReason: `Payment overdue ${stamp}` },
        headers: lockHeader(afterUndo.updated_at),
      });
      expect(holdOnResponse.status(), 'hold on should be 200').toBe(200);
      const onHold = await readDetail();
      expect(onHold).toMatchObject({ is_on_hold: true, hold_reason: `Payment overdue ${stamp}` });

      const holdOffResponse = await apiRequest(request, 'PUT', CREDIT_ACCOUNTS_PATH, {
        token: adminToken,
        data: { id: accountId, isOnHold: false },
        headers: lockHeader(onHold.updated_at),
      });
      expect(holdOffResponse.status(), 'hold off should be 200').toBe(200);
      const offHold = await readDetail();
      expect(offHold.is_on_hold).toBe(false);
      expect(offHold.hold_reason ?? null, 'turning the hold off clears the reason').toBeNull();

      // --- ledger: newest first, paginated, MoneyInput, decrypted note ---
      await seedLedgerEntries({
        tenantId,
        organizationId,
        accountId: accountId!,
        currencyCode: currency.code,
        stamp,
        entries: [
          { type: 'adjust', amount: '100.00', balance: '100.00', note: `Opening balance ${stamp}`, minutesAgo: 30 },
          { type: 'reserve', amount: '50.00', balance: '150.00', note: null, minutesAgo: 20 },
          { type: 'adjust', amount: '-25.00', balance: '125.00', note: `Payment received ${stamp}`, minutesAgo: 10 },
        ],
      });
      const firstPageResponse = await apiRequest(request, 'GET', ledgerPath(accountId!, '?pageSize=2'), {
        token: adminToken,
      });
      expect(firstPageResponse.status(), 'ledger should be 200').toBe(200);
      const firstPage = (await firstPageResponse.json()) as LedgerBody;
      expect(firstPage).toMatchObject({ total: 3, page: 1, pageSize: 2, totalPages: 2 });
      expect((firstPage.items ?? []).map((entry) => [entry.entryType, entry.amount, entry.balanceAfter, entry.note])).toEqual([
        [
          'adjust',
          { amount: '-25', currencyCode: currency.code },
          { amount: '125', currencyCode: currency.code },
          `Payment received ${stamp}`,
        ],
        [
          'reserve',
          { amount: '50', currencyCode: currency.code },
          { amount: '150', currencyCode: currency.code },
          null,
        ],
      ]);
      const secondPageResponse = await apiRequest(request, 'GET', ledgerPath(accountId!, '?pageSize=2&page=2'), {
        token: adminToken,
      });
      const secondPage = (await secondPageResponse.json()) as LedgerBody;
      expect((secondPage.items ?? []).map((entry) => entry.note)).toEqual([`Opening balance ${stamp}`]);
      const oversizedResponse = await apiRequest(request, 'GET', ledgerPath(accountId!, '?pageSize=101'), {
        token: adminToken,
      });
      expect(oversizedResponse.status(), 'pageSize above 100 must 400').toBe(400);

      const withExposure = await readDetail();
      expect(withExposure.exposure, 'exposure follows the ledger').toEqual({ amount: '125', currencyCode: currency.code });
    } finally {
      await deleteCreditAccountsInDb([accountId]);
      await deleteEntityIfExists(request, adminToken, COMPANIES_PATH, companyId);
      await deleteCurrenciesEntityIfExists(request, adminToken, CURRENCIES_PATH, zeroDecimalCurrencyId);
      await deleteCurrenciesEntityIfExists(request, adminToken, CURRENCIES_PATH, currencyId);
    }
  });
});
