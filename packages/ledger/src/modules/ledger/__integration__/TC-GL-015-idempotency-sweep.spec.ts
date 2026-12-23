import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { deleteGeneralEntityIfExists, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { createAccountTypeFixture, mintLedgerIdempotencyKey } from '@open-mercato/core/helpers/integration/ledgerFixtures';

/**
 * TC-GL-015: `mercato ledger sweep-idempotency` on a real database.
 *
 * Spec: .ai/specs/2026-09-09-general-ledger-account-balances.md, "Approved
 * account-create migration". Covers: the sweep drops the stored response of a
 * completed receipt older than the 24-hour replay window and keeps its outcome
 * reference, deletes a completed receipt past both retention and admission,
 * never touches a pending receipt or a fresh one, and a second run changes
 * nothing. A client that restarts and retries with its saved key after the
 * sweep gets 409 `idempotency_key_expired` with the outcome reference, never a
 * second create; a fresh key still replays.
 */

type Body = { id?: string; error?: string; outcome?: { status: number; reference: string } };
type ReceiptState = { response_body: unknown; response_purged_at: string | null; status: string };

const appDir = path.resolve(process.cwd(), 'apps/mercato');

async function createTenant(request: APIRequestContext, token: string, name: string): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/directory/tenants', { token, data: { name } });
  expect(response.status()).toBe(201);
  return ((await readJsonSafe<{ id?: string }>(response))?.id) as string;
}

function runSweep(): { purged: number; deleted: number } {
  const output = execFileSync('yarn', ['mercato', 'ledger', 'sweep-idempotency'], { cwd: appDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const line = output.split('\n').find((entry) => entry.includes('"action":"sweep-idempotency"'));
  expect(line, `sweep output: ${output}`).toBeTruthy();
  return JSON.parse(line as string) as { purged: number; deleted: number };
}

test.describe('TC-GL-015: idempotency receipt sweep', () => {
  test('purges old responses, deletes spent receipts, keeps pending ones and never re-creates on a saved key', async ({ request }) => {
    test.setTimeout(180_000);
    const token = await getAuthToken(request, 'superadmin');
    const stamp = randomUUID();
    let tenantId: string | null = null;
    let organizationId: string | null = null;
    let typeId: string | null = null;
    let headers: Record<string, string> | undefined;
    const accountIds: string[] = [];

    try {
      tenantId = await createTenant(request, token, `QA TC-GL-015 Tenant ${stamp}`);
      organizationId = await createOrganizationFixture(request, token, { name: `QA TC-GL-015 Organization ${stamp}`, tenantId });
      const scope = { tenantId, organizationId };
      headers = { Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=${encodeURIComponent(organizationId)}` };
      typeId = await createAccountTypeFixture(request, token, { ...scope, number: '101', name: 'QA cash', normalBalance: 'DEBIT' }, { headers });

      const create = async (number: string, key: string) => {
        const response = await apiRequest(request, 'POST', '/api/ledger/accounts', {
          token,
          headers: { ...headers, 'Idempotency-Key': key },
          data: { ...scope, accountTypeId: typeId, number, description: `QA ${number}` },
        });
        return { status: response.status(), replayed: response.headers()['idempotency-replayed'] ?? null, body: ((await readJsonSafe<Body>(response)) ?? {}) as Body };
      };
      const receipt = (outcomeRef: string) =>
        withClient(async (client) =>
          (
            await client.query<ReceiptState>(
              'select response_body, response_purged_at::text, status from ledger_idempotency_receipts where tenant_id = $1 and organization_id = $2 and outcome_ref = $3',
              [tenantId, organizationId, outcomeRef],
            )
          ).rows[0] ?? null,
        );
      const age = (outcomeRef: string, interval: string, issueDaysAgo?: number) =>
        withClient((client) =>
          client.query(
            `update ledger_idempotency_receipts set reserved_at = reserved_at - $4::interval, attempt_started_at = attempt_started_at - $4::interval,
                    key_issue_date = coalesce((now() at time zone 'utc')::date - $5::integer, key_issue_date)
              where tenant_id = $1 and organization_id = $2 and outcome_ref = $3`,
            [tenantId, organizationId, outcomeRef, interval, issueDaysAgo ?? null],
          ),
        );
      const countAccounts = (number: string) =>
        withClient(async (client) =>
          Number(
            (
              await client.query<{ n: string }>(
                'select count(*)::text as n from ledger_accounts where tenant_id = $1 and organization_id = $2 and number = $3 and deleted_at is null',
                [tenantId, organizationId, number],
              )
            ).rows[0].n,
          ),
        );

      const keys = {
        purged: await mintLedgerIdempotencyKey(request, token, headers),
        deleted: await mintLedgerIdempotencyKey(request, token, headers),
        fresh: await mintLedgerIdempotencyKey(request, token, headers),
      };
      const [epoch, issueDate, nonce] = (await mintLedgerIdempotencyKey(request, token, headers)).split('.');
      const tomorrow = new Date(issueDate + 'T00:00:00Z');
      tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
      const skewedKey = [epoch, tomorrow.toISOString().slice(0, 10), nonce].join('.');
      const skewedCreate = await create('101-4', skewedKey);
      const purgedCreate = await create('101-1', keys.purged);
      const deletedCreate = await create('101-2', keys.deleted);
      const freshCreate = await create('101-3', keys.fresh);
      for (const created of [purgedCreate, deletedCreate, freshCreate, skewedCreate]) {
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        accountIds.push(created.body.id as string);
      }
      const [purgedId, deletedId, freshId, skewedId] = accountIds;

      await age(purgedId, '25 hours');
      await age(deletedId, '32 days', 31);
      await age(skewedId, '31 days 1 minute', 30);
      const pendingAttempt = randomUUID();
      await withClient((client) =>
        client.query(
          `insert into ledger_idempotency_receipts
                  (tenant_id, organization_id, actor_id, operation, key_hash, key_epoch, key_issue_date, request_digest, status, attempt_id, attempt_started_at, reserved_at)
           select tenant_id, organization_id, actor_id, operation, md5($3), key_epoch, key_issue_date, request_digest, 'pending', $5::uuid,
                  now() - interval '32 days', now() - interval '32 days'
             from ledger_idempotency_receipts where tenant_id = $1 and organization_id = $2 and outcome_ref = $4`,
          [tenantId, organizationId, pendingAttempt, freshId, pendingAttempt],
        ),
      );
      const pendingCount = () =>
        withClient(async (client) =>
          Number(
            (
              await client.query<{ n: string }>(
                "select count(*)::text as n from ledger_idempotency_receipts where tenant_id = $1 and status = 'pending' and attempt_id = $2",
                [tenantId, pendingAttempt],
              )
            ).rows[0].n,
          ),
        );

      const firstRun = runSweep();
      expect(firstRun.purged, 'at least the receipt past the replay window').toBeGreaterThanOrEqual(1);
      expect(firstRun.deleted, 'at least the receipt past the retention').toBeGreaterThanOrEqual(1);
      const afterFirst = { purged: await receipt(purgedId), deleted: await receipt(deletedId), fresh: await receipt(freshId), pending: await pendingCount() };
      expect(afterFirst.purged).toMatchObject({ status: 'completed', response_body: null });
      expect(afterFirst.purged?.response_purged_at, 'the purge is recorded').toBeTruthy();
      expect(afterFirst.deleted, 'the receipt past the retention is deleted').toBeNull();
      expect(afterFirst.fresh?.response_body, 'a fresh receipt keeps its response').not.toBeNull();
      expect(afterFirst.pending, 'a pending receipt is never swept').toBe(1);

      runSweep();
      expect(await receipt(purgedId), 'a second run changes nothing').toEqual(afterFirst.purged);
      expect(await receipt(freshId)).toEqual(afterFirst.fresh);
      expect(await pendingCount()).toBe(1);

      expect(await receipt(skewedId)).toMatchObject({ status: 'completed', response_body: null });
      const changed = await create('101-5', skewedKey);
      if (changed.body.id) accountIds.push(changed.body.id);
      expect(changed).toMatchObject({ status: 422, body: { error: 'idempotency_key_mismatch' } });
      expect(await countAccounts('101-5')).toBe(0);
      const restarted = await create('101-1', keys.purged);
      expect(restarted.status).toBe(409);
      expect(restarted.body).toMatchObject({ error: 'idempotency_key_expired', outcome: { status: 201, reference: purgedId } });
      expect(await countAccounts('101-1'), 'a saved key never creates twice').toBe(1);
      const replayed = await create('101-3', keys.fresh);
      expect(replayed).toMatchObject({ status: 201, replayed: 'true', body: { id: freshId } });
      expect(await countAccounts('101-3')).toBe(1);
    } finally {
      if (tenantId) {
        await withClient((client) => client.query('delete from ledger_idempotency_receipts where tenant_id = $1', [tenantId]));
      }
      for (const accountId of accountIds) {
        await deleteGeneralEntityIfExists(request, token, '/api/ledger/accounts', accountId, { headers });
      }
      await deleteGeneralEntityIfExists(request, token, '/api/ledger/account-types', typeId, { headers });
      await deleteOrganizationIfExists(request, token, organizationId);
      await deleteGeneralEntityIfExists(request, token, '/api/directory/tenants', tenantId);
    }
  });
});
