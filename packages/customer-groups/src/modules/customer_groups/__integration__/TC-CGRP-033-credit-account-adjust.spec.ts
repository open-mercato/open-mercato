import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures';
import {
  createRandomCurrencyFixture,
  deleteCurrenciesEntityIfExists,
} from '@open-mercato/core/helpers/integration/currenciesFixtures';
import {
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { deserializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata';
import { cleanupSecondTenantActor, createSecondTenantActor, uniqueStamp, type SecondTenantActor } from './helpers';
import {
  CREDIT_ACCOUNTS_PATH,
  cleanupScopedActor,
  createCreditAccountViaApi,
  createScopedActor,
  deleteCreditAccountsInDb,
  ledgerPath,
  listCreditAccounts,
  type LedgerBody,
  type MoneyInputBody,
  type ScopedActor,
} from './creditAccountFixtures';

export const integrationMeta = { dependsOnModules: ['customer_groups', 'customers', 'currencies'] };

const COMPANIES_PATH = '/api/customers/companies';
const CURRENCIES_PATH = '/api/currencies/currencies';
const UNDO_PATH = '/api/audit_logs/audit-logs/actions/undo';
const REDO_PATH = '/api/audit_logs/audit-logs/actions/redo';

type AdjustEntry = {
  entryId: string;
  creditAccountId: string;
  entryType: string;
  amount: MoneyInputBody;
  balanceAfter: MoneyInputBody;
  idempotencyKey: string;
  relatedEntryId: string | null;
  linkedOrderId: string | null;
};

type ErrorBody = { error?: string; code?: string };

type LedgerItem = NonNullable<LedgerBody['items']>[number] & { relatedEntryId: string | null; idempotencyKey: string };

type AdjustLedger = { total?: number; items?: LedgerItem[] };

function adjustPath(accountId: string): string {
  return `${CREDIT_ACCOUNTS_PATH}/${encodeURIComponent(accountId)}/adjust`;
}

async function postAdjust(request: APIRequestContext, token: string, accountId: string, data: unknown) {
  return apiRequest(request, 'POST', adjustPath(accountId), { token, data });
}

async function readLedger(request: APIRequestContext, token: string, accountId: string): Promise<AdjustLedger> {
  const response = await apiRequest(request, 'GET', ledgerPath(accountId), { token });
  expect(response.status(), 'ledger read should be 200').toBe(200);
  return (await readJsonSafe<AdjustLedger>(response)) ?? {};
}

async function accountRow(request: APIRequestContext, token: string, accountId: string) {
  const list = await listCreditAccounts(request, token, `id=${accountId}`);
  expect(list.status).toBe(200);
  const row = list.items.find((item) => item.id === accountId);
  expect(row, 'account row should be listed').toBeTruthy();
  return row!;
}

/**
 * TC-CGRP-033: Release 5 step CG3b — `POST …/credit-accounts/:id/adjust` posts a signed
 * manual adjustment through the undoable command `customer_groups.credit.adjust`.
 *
 * - +150 creates an `adjust` entry and exposure 150;
 * - undo through the generic audit-log route (while the adjustment is still the latest
 *   action on the account) appends a linked −150 entry and deletes nothing; redo posts a
 *   new +150 entry; undoing the redo brings exposure back to 0;
 * - −50 drives exposure to −50, so available exceeds the limit (D-R5-CG3);
 * - a client idempotency key replays the original entry; the same key with another amount
 *   or on another account answers 409 idempotency_key_mismatch (#8820);
 * - invalid amounts, a missing note and an extra body field answer 400;
 * - credit.view + credit.manage without credit.adjust answers 403;
 * - a second tenant and a second organization get the unknown-id 404; an adjustment on
 *   company A's account leaves company B's account in the same organization unchanged.
 *
 * Source: .ai/specs/2026-08-14-customer-groups-and-b2b-terms.md §5.5, §6.5, §9, §9.2, §13.
 */
test.describe('TC-CGRP-033: credit account adjust', () => {
  test('adjust, undo, redo, negative exposure, idempotency, validation, ACL and isolation', async ({ request }) => {
    test.slow();
    const adminToken = await getAuthToken(request, 'admin');
    const superadminToken = await getAuthToken(request, 'superadmin');
    const { tenantId, organizationId: orgA } = getTokenContext(adminToken);
    const stamp = uniqueStamp();

    let currencyId: string | null = null;
    let otherCurrencyId: string | null = null;
    let companyAId: string | null = null;
    let companyBId: string | null = null;
    let accountAId: string | null = null;
    let accountBId: string | null = null;
    let crossTenantActor: SecondTenantActor | null = null;
    let orgB: string | null = null;
    let orgBActor: ScopedActor | null = null;
    let noAdjustActor: ScopedActor | null = null;

    try {
      const currency = await createRandomCurrencyFixture(request, adminToken, {
        name: `QA CGRP 033 ${stamp}`,
        decimalPlaces: 2,
      });
      currencyId = currency.id;
      const otherCurrency = await createRandomCurrencyFixture(request, adminToken, {
        name: `QA CGRP 033 Other ${stamp}`,
        decimalPlaces: 2,
      });
      otherCurrencyId = otherCurrency.id;
      const money = (amount: string): MoneyInputBody => ({ amount, currencyCode: currency.code });

      companyAId = await createCompanyFixture(request, adminToken, `QA CGRP 033 Company A ${stamp}`);
      companyBId = await createCompanyFixture(request, adminToken, `QA CGRP 033 Company B ${stamp}`);
      accountAId = (await createCreditAccountViaApi(request, adminToken, {
        customerId: companyAId,
        amount: '1000.00',
        currencyCode: currency.code,
      })).id;
      accountBId = (await createCreditAccountViaApi(request, adminToken, {
        customerId: companyBId,
        amount: '500.00',
        currencyCode: currency.code,
      })).id;

      noAdjustActor = await createScopedActor(request, adminToken, {
        tenantId,
        organizationId: orgA,
        features: ['customer_groups.credit.view', 'customer_groups.credit.manage', 'audit_logs.view_self', 'audit_logs.view_tenant', 'audit_logs.undo_self', 'audit_logs.undo_tenant', 'audit_logs.redo_self', 'audit_logs.redo_tenant'],
        label: '033 No Adjust',
        stamp,
      });

      // --- +150 ---
      const upResponse = await postAdjust(request, adminToken, accountAId, {
        amount: money('150.00'),
        note: `Goodwill ${stamp}`,
      });
      expect(upResponse.status(), `adjust failed: ${await upResponse.text()}`).toBe(200);
      const up = (await readJsonSafe<{ entry?: AdjustEntry }>(upResponse))?.entry;
      expect(up).toEqual(
        expect.objectContaining({
          creditAccountId: accountAId,
          entryType: 'adjust',
          amount: money('150'),
          balanceAfter: money('150'),
          relatedEntryId: null,
          linkedOrderId: null,
        }),
      );
      expect(up!.idempotencyKey).toMatch(/^adjust:auto:/);
      const operation = deserializeOperationMetadata(upResponse.headers()['x-om-operation']);
      expect(operation?.undoToken, 'the response must carry an undo token').toBeTruthy();
      expect(operation?.commandId).toBe('customer_groups.credit.adjust');
      expect(operation?.resourceId).toBe(accountAId);
      expect((await accountRow(request, adminToken, accountAId)).exposure).toEqual(money('150'));
      const ledgerAfterUp = await readLedger(request, adminToken, accountAId);
      expect(ledgerAfterUp.items?.map((entry) => [entry.id, entry.entryType, entry.note])).toEqual([
        [up!.entryId, 'adjust', `Goodwill ${stamp}`],
      ]);

      // --- undo appends the inverse entry, deletes nothing ---
      const deniedUndo = await apiRequest(request, 'POST', UNDO_PATH, {
        token: noAdjustActor.token,
        data: { undoToken: operation?.undoToken },
      });
      expect(deniedUndo.status(), 'audit replay does not grant credit.adjust').toBe(403);
      expect((await readLedger(request, adminToken, accountAId)).total).toBe(1);
      expect((await accountRow(request, adminToken, accountAId)).exposure).toEqual(money('150'));
      const undoResponse = await apiRequest(request, 'POST', UNDO_PATH, {
        token: adminToken,
        data: { undoToken: operation?.undoToken },
      });
      expect(undoResponse.status(), `undo failed: ${await undoResponse.text()}`).toBe(200);
      const ledgerAfterUndo = await readLedger(request, adminToken, accountAId);
      expect(ledgerAfterUndo.total).toBe(2);
      const reversal = ledgerAfterUndo.items?.find((entry) => entry.id !== up!.entryId);
      expect(reversal?.amount).toEqual(money('-150'));
      expect(reversal?.relatedEntryId).toBe(up!.entryId);
      expect(reversal?.idempotencyKey).toBe(`undo:${up!.entryId}`);
      expect(ledgerAfterUndo.items?.some((entry) => entry.id === up!.entryId), 'the forward entry stays').toBe(true);
      expect((await accountRow(request, adminToken, accountAId)).exposure).toEqual(money('0'));

      // --- redo posts a new entry, and its own undo reverses it ---
      const deniedRedo = await apiRequest(request, 'POST', REDO_PATH, {
        token: noAdjustActor.token,
        data: { logId: operation?.id },
      });
      expect(deniedRedo.status(), 'audit redo does not grant credit.adjust').toBe(403);
      expect((await readLedger(request, adminToken, accountAId)).total).toBe(2);
      expect((await accountRow(request, adminToken, accountAId)).exposure).toEqual(money('0'));
      const redoResponse = await apiRequest(request, 'POST', REDO_PATH, {
        token: adminToken,
        data: { logId: operation?.id },
      });
      expect(redoResponse.status(), `redo failed: ${await redoResponse.text()}`).toBe(200);
      const redo = await readJsonSafe<{ undoToken?: string | null }>(redoResponse);
      const ledgerAfterRedo = await readLedger(request, adminToken, accountAId);
      expect(ledgerAfterRedo.total).toBe(3);
      const redoEntry = ledgerAfterRedo.items?.find(
        (entry) => entry.id !== up!.entryId && entry.id !== reversal?.id,
      );
      expect(redoEntry?.amount).toEqual(money('150'));
      expect((await accountRow(request, adminToken, accountAId)).exposure).toEqual(money('150'));
      expect(redo?.undoToken, 'redo returns a fresh undo token').toBeTruthy();
      const undoRedoResponse = await apiRequest(request, 'POST', UNDO_PATH, {
        token: adminToken,
        data: { undoToken: redo?.undoToken },
      });
      expect(undoRedoResponse.status(), `undo of redo failed: ${await undoRedoResponse.text()}`).toBe(200);
      expect((await readLedger(request, adminToken, accountAId)).total).toBe(4);
      expect((await accountRow(request, adminToken, accountAId)).exposure).toEqual(money('0'));

      // --- −50: exposure below zero, available above the limit (D-R5-CG3) ---
      const downResponse = await postAdjust(request, adminToken, accountAId, {
        amount: money('-50'),
        note: `Payment received ${stamp}`,
      });
      expect(downResponse.status(), `negative adjust failed: ${await downResponse.text()}`).toBe(200);
      const down = (await readJsonSafe<{ entry?: AdjustEntry }>(downResponse))?.entry;
      expect(down?.amount).toEqual(money('-50'));
      expect(down?.balanceAfter).toEqual(money('-50'));
      const rowAfterDown = await accountRow(request, adminToken, accountAId);
      expect(rowAfterDown.exposure).toEqual(money('-50'));
      expect(rowAfterDown.available).toEqual(money('1050'));

      // --- client idempotency key ---
      const keyed = { amount: money('25.00'), note: `Keyed ${stamp}`, idempotencyKey: `qa-033-${stamp}` };
      const firstKeyed = await postAdjust(request, adminToken, accountAId, keyed);
      expect(firstKeyed.status()).toBe(200);
      const firstKeyedEntry = (await readJsonSafe<{ entry?: AdjustEntry }>(firstKeyed))?.entry;
      expect(firstKeyedEntry?.idempotencyKey).toBe(`adjust:client:qa-033-${stamp}`);
      const replayKeyed = await postAdjust(request, adminToken, accountAId, keyed);
      expect(replayKeyed.status(), 'a replayed key answers 200').toBe(200);
      expect((await readJsonSafe<{ entry?: AdjustEntry }>(replayKeyed))?.entry?.entryId).toBe(firstKeyedEntry?.entryId);
      const keyedLedger = await readLedger(request, adminToken, accountAId);
      expect(keyedLedger.items?.filter((entry) => entry.id === firstKeyedEntry?.entryId)).toHaveLength(1);
      expect(keyedLedger.total).toBe(6);
      const mismatchAmount = await postAdjust(request, adminToken, accountAId, { ...keyed, amount: money('26') });
      expect(mismatchAmount.status(), 'same key, other amount').toBe(409);
      expect((await readJsonSafe<ErrorBody>(mismatchAmount))?.code).toBe('idempotency_key_mismatch');
      const mismatchAccount = await postAdjust(request, adminToken, accountBId, keyed);
      expect(mismatchAccount.status(), 'same key, other account').toBe(409);
      const mismatchAccountBody = await readJsonSafe<ErrorBody>(mismatchAccount);
      expect(mismatchAccountBody?.code).toBe('idempotency_key_mismatch');
      expect(mismatchAccountBody?.error).toBeTruthy();
      expect(mismatchAccountBody?.error).not.toContain('[internal]');

      // --- validation ---
      const invalidAmounts: unknown[] = [
        150,
        { amount: 150, currencyCode: currency.code },
        { amount: '10', currencyCode: otherCurrency.code },
        money('10.005'),
        money('0'),
      ];
      for (const amount of invalidAmounts) {
        const response = await postAdjust(request, adminToken, accountAId, { amount, note: 'invalid' });
        expect(response.status(), `amount ${JSON.stringify(amount)} must 400`).toBe(400);
        expect((await readJsonSafe<ErrorBody>(response))?.code).toBe('invalid_amount');
      }
      const missingNote = await postAdjust(request, adminToken, accountAId, { amount: money('10') });
      expect(missingNote.status(), 'a missing note must 400').toBe(400);
      expect((await readJsonSafe<ErrorBody>(missingNote))?.error).toBeTruthy();
      const extraField = await postAdjust(request, adminToken, accountAId, {
        amount: money('10'),
        note: 'extra',
        customerId: companyBId,
      });
      expect(extraField.status(), 'an extra body field must 400').toBe(400);
      expect((await readLedger(request, adminToken, accountAId)).total, 'refused requests write nothing').toBe(6);

      // --- company B in the same organization is untouched ---
      const rowB = await accountRow(request, adminToken, accountBId);
      expect(rowB.exposure).toEqual(money('0'));
      expect((await readLedger(request, adminToken, accountBId)).total).toBe(0);

      // --- credit.view + credit.manage without credit.adjust ---
      const noAdjust = await postAdjust(request, noAdjustActor.token, accountAId, { amount: money('10'), note: 'x' });
      expect(noAdjust.status(), 'credit.adjust is required').toBe(403);

      // --- isolation ---
      const unknown = await postAdjust(request, adminToken, companyAId, { amount: money('10'), note: 'x' });
      expect(unknown.status(), 'an unknown id must 404').toBe(404);
      const unknownBody = await readJsonSafe<ErrorBody>(unknown);

      crossTenantActor = await createSecondTenantActor(request, superadminToken, stamp, [
        'customer_groups.credit.view',
        'customer_groups.credit.adjust',
      ]);
      const crossTenant = await postAdjust(request, crossTenantActor.token, accountAId, { amount: money('10'), note: 'x' });
      expect(crossTenant.status(), 'a second tenant must 404').toBe(404);
      expect(await readJsonSafe<ErrorBody>(crossTenant)).toEqual(unknownBody);

      orgB = await createOrganizationFixture(request, adminToken, { name: `QA CGRP 033 Org B ${stamp}`, tenantId });
      orgBActor = await createScopedActor(request, adminToken, {
        tenantId,
        organizationId: orgB,
        features: ['customer_groups.credit.view', 'customer_groups.credit.adjust'],
        label: '033 Org B',
        stamp,
      });
      const orgBAdjust = await postAdjust(request, orgBActor.token, accountAId, { amount: money('10'), note: 'x' });
      expect(orgBAdjust.status(), 'a second organization must 404').toBe(404);
      expect(await readJsonSafe<ErrorBody>(orgBAdjust)).toEqual(unknownBody);
      expect((await readLedger(request, adminToken, accountAId)).total, 'foreign callers write nothing').toBe(6);
    } finally {
      await cleanupScopedActor(request, adminToken, orgBActor);
      await deleteOrganizationIfExists(request, adminToken, orgB);
      await cleanupScopedActor(request, adminToken, noAdjustActor);
      await cleanupSecondTenantActor(request, superadminToken, crossTenantActor);
      await deleteCreditAccountsInDb([accountAId, accountBId]);
      await deleteEntityIfExists(request, adminToken, COMPANIES_PATH, companyAId);
      await deleteEntityIfExists(request, adminToken, COMPANIES_PATH, companyBId);
      await deleteCurrenciesEntityIfExists(request, adminToken, CURRENCIES_PATH, currencyId);
      await deleteCurrenciesEntityIfExists(request, adminToken, CURRENCIES_PATH, otherCurrencyId);
    }
  });
});
