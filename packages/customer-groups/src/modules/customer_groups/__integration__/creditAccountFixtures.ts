import { expect, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures';

/**
 * Shared fixtures for the Release 5 credit-account admin API specs (TC-CGRP-035/036).
 * Accounts are created through `POST …/credit-accounts`; the ledger has no write route
 * until CG3b (`/adjust`) and reservations come from checkout, so ledger rows are seeded
 * through `pg` with the `amount_*` and `balance_after_*` Money columns. Accounts have no
 * delete route (§9), so teardown removes them through `pg` as well.
 */

export const CREDIT_ACCOUNTS_PATH = '/api/customer_groups/customer-groups/credit-accounts';

export type MoneyInputBody = { amount: string; currencyCode: string };

export type CreditAccountRow = {
  id: string;
  organization_id?: string;
  customer_id?: string;
  currency_code?: string;
  is_on_hold?: boolean;
  hold_reason?: string | null;
  updated_at?: string | null;
  creditLimit?: MoneyInputBody | null;
  exposure?: MoneyInputBody | null;
  available?: MoneyInputBody | null;
};

export type LedgerBody = {
  items?: Array<{
    id: string;
    creditAccountId: string;
    entryType: string;
    amount: MoneyInputBody;
    balanceAfter: MoneyInputBody;
    note: string | null;
  }>;
  total?: number;
  page?: number;
  pageSize?: number;
  totalPages?: number;
};

export function ledgerPath(accountId: string, query = ''): string {
  return `${CREDIT_ACCOUNTS_PATH}/${encodeURIComponent(accountId)}/ledger${query}`;
}

export async function createCreditAccountViaApi(
  request: APIRequestContext,
  token: string,
  input: { customerId: string; amount: string; currencyCode: string },
): Promise<{ id: string; updatedAt: string }> {
  const response = await apiRequest(request, 'POST', CREDIT_ACCOUNTS_PATH, {
    token,
    data: { customerId: input.customerId, creditLimit: { amount: input.amount, currencyCode: input.currencyCode } },
  });
  expect(response.status(), 'POST credit account should be 201').toBe(201);
  const body = await readJsonSafe<{ id?: string; updatedAt?: string }>(response);
  expect(typeof body?.id, 'created account should carry an id').toBe('string');
  expect(typeof body?.updatedAt, 'created account should carry updatedAt').toBe('string');
  return { id: body!.id!, updatedAt: body!.updatedAt! };
}

export async function listCreditAccounts(
  request: APIRequestContext,
  token: string,
  query: string,
): Promise<{ status: number; items: CreditAccountRow[] }> {
  const response = await apiRequest(request, 'GET', `${CREDIT_ACCOUNTS_PATH}?${query}`, { token });
  const body = await readJsonSafe<{ items?: CreditAccountRow[] }>(response);
  return { status: response.status(), items: body?.items ?? [] };
}

export type SeedLedgerEntry = {
  type: string;
  amount: string;
  balance: string;
  note: string | null;
  minutesAgo: number;
  id?: string;
  sourceType?: string;
  sourceId?: string | null;
  relatedEntryId?: string | null;
  linkedOrderId?: string | null;
  idempotencyKey?: string;
};

export async function seedLedgerEntries(input: {
  tenantId: string;
  organizationId: string;
  accountId: string;
  currencyCode: string;
  stamp: string;
  entries: SeedLedgerEntry[];
}): Promise<void> {
  await withClient(async (client) => {
    for (const [index, entry] of input.entries.entries()) {
      await client.query(
        `insert into customer_credit_ledger_entries
           (id, tenant_id, organization_id, credit_account_id, entry_type,
            amount_amount, amount_currency_code, amount_currency_decimal_places,
            source_type, source_id, related_entry_id, linked_order_id, idempotency_key,
            balance_after_amount, balance_after_currency_code, balance_after_currency_decimal_places,
            created_by_actor_type, note, created_at)
         values (coalesce($11::uuid, gen_random_uuid()), $1, $2, $3, $4, $5, $6, 2, $12, $13, $14, $15, $7, $8, $6, 2,
                 'staff_user', $9, now() - ($10 || ' minutes')::interval)`,
        [
          input.tenantId,
          input.organizationId,
          input.accountId,
          entry.type,
          entry.amount,
          input.currencyCode,
          entry.idempotencyKey ?? `qa-cgrp-credit-${input.stamp}-${input.accountId}-${index}`,
          entry.balance,
          entry.note,
          String(entry.minutesAgo),
          entry.id ?? null,
          entry.sourceType ?? 'manual',
          entry.sourceId ?? null,
          entry.relatedEntryId ?? null,
          entry.linkedOrderId ?? null,
        ],
      );
    }
  });
}

export async function deleteCreditAccountsInDb(ids: Array<string | null>): Promise<void> {
  const accountIds = ids.filter((id): id is string => typeof id === 'string');
  if (!accountIds.length) return;
  await withClient(async (client) => {
    await client.query('delete from customer_credit_ledger_entries where credit_account_id = any($1::uuid[])', [accountIds]);
    await client.query('delete from customer_credit_accounts where id = any($1::uuid[])', [accountIds]);
  }).catch(() => undefined);
}

export type ScopedActor = { roleId: string; userId: string; token: string };

export async function createScopedActor(
  request: APIRequestContext,
  adminToken: string,
  input: { tenantId: string; organizationId: string; features: string[]; label: string; stamp: string },
): Promise<ScopedActor> {
  const roleId = await createRoleFixture(request, adminToken, {
    name: `QA CGRP ${input.label} ${input.stamp}`,
    tenantId: input.tenantId,
  });
  await setRoleAclFeatures(request, adminToken, {
    roleId,
    features: input.features,
    organizations: [input.organizationId],
  });
  const email = `qa-cgrp-${input.label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${input.stamp}@test.invalid`;
  const password = 'QaValid1!Pass';
  const userId = await createUserFixture(request, adminToken, {
    email,
    password,
    organizationId: input.organizationId,
    roles: [roleId],
  });
  const token = await getAuthToken(request, email, password);
  return { roleId, userId, token };
}

export async function cleanupScopedActor(
  request: APIRequestContext,
  adminToken: string,
  actor: ScopedActor | null,
): Promise<void> {
  if (!actor) return;
  await deleteUserIfExists(request, adminToken, actor.userId);
  await deleteRoleIfExists(request, adminToken, actor.roleId);
}
