import { randomBytes, randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { deleteGeneralEntityIfExists, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { createAccountTypeFixture, setLedgerScopeStateInDb } from '@open-mercato/core/helpers/integration/ledgerFixtures';

/**
 * TC-GL-014: `Idempotency-Key` on `POST /api/ledger/accounts`.
 *
 * Spec: .ai/specs/2026-09-09-general-ledger-account-balances.md, "Approved
 * account-create migration". Covers: two concurrent requests with the same key
 * create one account and both get the same response (the second one replayed);
 * replay of a completed create and of a rejected create (with
 * `Idempotency-Replayed: true`); the same key with another body (422
 * `idempotency_key_mismatch`); a superseded epoch, an issue date beyond 30
 * days and a malformed key (409/409/400, nothing reserved); the 24-hour replay
 * window (409 `idempotency_key_expired` with the outcome reference); keyless
 * creates before and after the per-scope cutover (201, then 428); a new epoch
 * refusing keys minted before it.
 */

type Body = { id?: string; error?: string; message?: string; outcome?: { status: number; reference: string }; epoch?: string; issueDate?: string; keyRequired?: boolean };

async function createTenant(request: APIRequestContext, token: string, name: string): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/directory/tenants', { token, data: { name } });
  expect(response.status()).toBe(201);
  return ((await readJsonSafe<{ id?: string }>(response))?.id) as string;
}

const random = () => randomBytes(16).toString('base64url');

test.describe('TC-GL-014: account-create idempotency', () => {
  test('requires a key after cutover and replays one committed chart import', async ({ request }) => {
    test.setTimeout(120_000);
    const token = await getAuthToken(request, 'superadmin');
    const stamp = randomUUID();
    const tenantId = await createTenant(request, token, `QA TC-GL-014 Import Tenant ${stamp}`);
    let organizationId: string | null = null;
    try {
      organizationId = await createOrganizationFixture(request, token, { name: `QA TC-GL-014 Import ${stamp}`, tenantId });
      const headers = { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` };
      await setLedgerScopeStateInDb({ tenantId, organizationId, idempotencyKeyRequired: true });
      const params = await readJsonSafe<Body>(await apiRequest(request, 'GET', '/api/ledger/idempotency', { token, headers }));
      expect(params?.keyRequired).toBe(true);
      const key = `${params?.epoch}.${params?.issueDate}.${random()}`;
      const path = '/api/ledger/accounts/import-default-chart-of-accounts';
      expect((await apiRequest(request, 'POST', path, { token, headers })).status()).toBe(428);

      const submit = () => apiRequest(request, 'POST', path, { token, headers: { ...headers, 'Idempotency-Key': key } });
      const first = await submit();
      expect(first.status()).toBe(200);
      const retry = await submit();
      expect(retry.status()).toBe(200);
      expect(retry.headers()['idempotency-replayed']).toBe('true');
      const result = await readJsonSafe<{ ok: boolean; createdAccountCount: number }>(first);
      expect(result?.ok).toBe(true);
      expect(result?.createdAccountCount).toBeGreaterThan(0);
      expect(await readJsonSafe(retry)).toEqual(result);
      const counts = await withClient((client) => client.query(
        `select (select count(*)::int from ledger_accounts where tenant_id = $1 and organization_id = $2) as accounts,
                (select count(*)::int from ledger_idempotency_receipts where tenant_id = $1 and organization_id = $2) as receipts`,
        [tenantId, organizationId],
      ));
      expect(counts.rows[0]).toEqual({ accounts: result?.createdAccountCount, receipts: 1 });
    } finally {
      await deleteOrganizationIfExists(request, token, organizationId);
      await deleteGeneralEntityIfExists(request, token, '/api/directory/tenants', tenantId);
    }
  });

  test('replays, rejects and gates account creates by Idempotency-Key', async ({ request }) => {
    test.setTimeout(120_000);
    const token = await getAuthToken(request, 'superadmin');
    const stamp = randomUUID();
    let tenantId: string | null = null;
    let organizationId: string | null = null;

    try {
      tenantId = await createTenant(request, token, `QA TC-GL-014 Tenant ${stamp}`);
      organizationId = await createOrganizationFixture(request, token, { name: `QA TC-GL-014 Organization ${stamp}`, tenantId });
      const scope = { tenantId, organizationId };
      const headers = { Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=${encodeURIComponent(organizationId)}` };
      const typeId = await createAccountTypeFixture(request, token, { ...scope, number: '101', name: 'QA cash', normalBalance: 'DEBIT' }, { headers });

      const params = async () => {
        const response = await apiRequest(request, 'GET', '/api/ledger/idempotency', { token, headers });
        expect(response.status()).toBe(200);
        return (await readJsonSafe<Body>(response)) as Body;
      };
      const create = async (data: Record<string, unknown>, key?: string) => {
        const response = await apiRequest(request, 'POST', '/api/ledger/accounts', {
          token,
          headers: key ? { ...headers, 'Idempotency-Key': key } : headers,
          data: { ...scope, accountTypeId: typeId, ...data },
        });
        return {
          status: response.status(),
          replayed: response.headers()['idempotency-replayed'] ?? null,
          body: ((await readJsonSafe<Body>(response)) ?? {}) as Body,
        };
      };
      const countAccounts = (number: string) => withClient(async (client) => {
        const result = await client.query<{ count: string }>(
          'select count(*)::text as count from ledger_accounts where tenant_id = $1 and organization_id = $2 and number = $3 and deleted_at is null',
          [tenantId, organizationId, number],
        );
        return Number(result.rows[0].count);
      });

      const initial = await params();
      expect(initial).toMatchObject({ epoch: '1', keyRequired: false });
      const keyFor = (epoch = initial.epoch as string, issueDate = initial.issueDate as string) => `${epoch}.${issueDate}.${random()}`;

      // Two concurrent requests with the same key: one account, the same response twice.
      const raceKey = keyFor();
      const [first, second] = await Promise.all([
        create({ number: '101-1', description: 'QA race' }, raceKey),
        create({ number: '101-1', description: 'QA race' }, raceKey),
      ]);
      expect([first.status, second.status]).toEqual([201, 201]);
      expect(first.body.id).toBeTruthy();
      expect(second.body.id).toBe(first.body.id);
      expect([first.replayed, second.replayed].filter((value) => value === 'true')).toHaveLength(1);
      expect(await countAccounts('101-1')).toBe(1);

      // A later retry replays the original 201.
      const retry = await create({ number: '101-1', description: 'QA race' }, raceKey);
      expect(retry).toMatchObject({ status: 201, replayed: 'true', body: { id: first.body.id } });

      // The same key with a different body.
      const mismatch = await create({ number: '101-2', description: 'QA other' }, raceKey);
      expect(mismatch.status).toBe(422);
      expect(mismatch.body.error).toBe('idempotency_key_mismatch');
      expect(await countAccounts('101-2')).toBe(0);

      // A rejected original (duplicate number) is replayed as the same 409, never re-executed.
      const rejectKey = keyFor();
      const rejected = await create({ number: '101-1', description: 'QA duplicate' }, rejectKey);
      expect(rejected.status).toBe(409);
      const rejectedRetry = await create({ number: '101-1', description: 'QA duplicate' }, rejectKey);
      expect(rejectedRetry).toMatchObject({ status: 409, replayed: 'true' });
      expect(rejectedRetry.body).toEqual(rejected.body);

      // Keys that cannot be verified reserve nothing.
      const oldDay = new Date(Date.parse(`${initial.issueDate}T00:00:00Z`) - 40 * 86_400_000).toISOString().slice(0, 10);
      for (const [key, status, error] of [
        [keyFor('7'), 409, 'idempotency_key_unverifiable'],
        [keyFor(initial.epoch, oldDay), 409, 'idempotency_key_unverifiable'],
        ['not-a-key', 400, 'idempotency_key_invalid'],
        [`${initial.epoch}.${initial.issueDate}.short`, 400, 'idempotency_key_invalid'],
      ] as Array<[string, number, string]>) {
        const result = await create({ number: '101-3', description: 'QA unverifiable' }, key);
        expect(result.status, key).toBe(status);
        expect(result.body.error).toBe(error);
      }
      expect(await countAccounts('101-3')).toBe(0);
      const receipts = await withClient((client) => client.query<{ count: string }>(
        'select count(*)::text as count from ledger_idempotency_receipts where tenant_id = $1 and organization_id = $2',
        [tenantId, organizationId],
      ));
      expect(receipts.rows[0].count, 'only the race key and the rejected key were reserved').toBe('2');

      // Past the 24-hour replay window: the outcome reference, not a new create.
      await withClient((client) => client.query(
        `update ledger_idempotency_receipts set reserved_at = reserved_at - interval '25 hours'
          where tenant_id = $1 and organization_id = $2 and outcome_ref = $3`,
        [tenantId, organizationId, first.body.id],
      ));
      const expired = await create({ number: '101-1', description: 'QA race' }, raceKey);
      expect(expired.status).toBe(409);
      expect(expired.body).toMatchObject({ error: 'idempotency_key_expired', outcome: { status: 201, reference: first.body.id } });
      expect(await countAccounts('101-1')).toBe(1);

      // Keyless creates work until the cutover, then need a key.
      expect((await create({ number: '101-4', description: 'QA keyless' })).status).toBe(201);
      await setLedgerScopeStateInDb({ ...scope, idempotencyKeyRequired: true });
      expect((await params()).keyRequired).toBe(true);
      const keyless = await create({ number: '101-5', description: 'QA keyless after cutover' });
      expect(keyless.status).toBe(428);
      expect(keyless.body.error).toBe('idempotency_key_required');
      expect(await countAccounts('101-5')).toBe(0);
      const keyed = await create({ number: '101-5', description: 'QA keyless after cutover' }, keyFor());
      expect(keyed.status).toBe(201);

      // A new epoch (after a restore or failover) refuses keys minted before it, even completed ones.
      const preRestoreKey = keyFor();
      expect((await create({ number: '101-6', description: 'QA before restore' }, preRestoreKey)).status).toBe(201);
      await setLedgerScopeStateInDb({ ...scope, bumpEpoch: true });
      const afterRestore = await create({ number: '101-6', description: 'QA before restore' }, preRestoreKey);
      expect(afterRestore.status).toBe(409);
      expect(afterRestore.body.error).toBe('idempotency_key_unverifiable');
      expect((await params()).epoch).toBe('2');
      expect((await create({ number: '101-7', description: 'QA new epoch' }, keyFor('2'))).status).toBe(201);
    } finally {
      await deleteOrganizationIfExists(request, token, organizationId);
      await deleteGeneralEntityIfExists(request, token, '/api/directory/tenants', tenantId);
    }
  });
});
