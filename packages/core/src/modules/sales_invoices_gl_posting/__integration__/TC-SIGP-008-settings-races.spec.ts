import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { deleteGeneralEntityIfExists, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { createAccountFixture, createAccountTypeFixture } from '@open-mercato/core/helpers/integration/ledgerFixtures';

/**
 * TC-SIGP-008: two simultaneous `PUT /api/sales_invoices_gl_posting/settings`
 * requests of one organization. Two first saves (`updatedAt: null`) and two
 * saves that carry the same version each end with one 200 and one 409, never
 * a 500, and the stored settings are the winner's, written as one version.
 */

const SETTINGS_PATH = '/api/sales_invoices_gl_posting/settings';

type SettingsBody = {
  receivableAccountId: string | null;
  vatOutputAccountId: string | null;
  roundingAccountId: string | null;
  postingEnabled: boolean;
  updatedAt: string | null;
};

const randomSlug = (prefix: string) => `${prefix}-${randomUUID().slice(0, 8)}`;

async function createTenant(request: APIRequestContext, token: string, name: string): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/directory/tenants', { token, data: { name } });
  const body = await readJsonSafe<{ id?: string }>(response);
  expect(response.status(), 'POST /api/directory/tenants should return 201').toBe(201);
  return body?.id as string;
}

function scopedHeaders(scope: { tenantId: string; organizationId: string }): Record<string, string> {
  return {
    Cookie: [
      `om_selected_tenant=${encodeURIComponent(scope.tenantId)}`,
      `om_selected_org=${encodeURIComponent(scope.organizationId)}`,
    ].join('; '),
  };
}

test.describe('TC-SIGP-008: simultaneous settings saves', () => {
  test('lets one of two simultaneous first saves and one of two same-version saves win', async ({ request }) => {
    test.setTimeout(120_000);
    const superadminToken = await getAuthToken(request, 'superadmin');
    const stamp = randomUUID();
    let tenantId: string | null = null;
    let organizationId: string | null = null;
    const accountIds: string[] = [];
    let accountTypeId: string | null = null;
    let headers: Record<string, string> | undefined;

    try {
      tenantId = await createTenant(request, superadminToken, `QA TC-SIGP-008 Tenant ${stamp}`);
      organizationId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-SIGP-008 Organization ${stamp}`,
        tenantId,
      });
      const scope = { tenantId, organizationId };
      headers = scopedHeaders(scope);
      accountTypeId = await createAccountTypeFixture(
        request,
        superadminToken,
        { ...scope, number: randomSlug('qa-sigp-008-type'), name: 'QA Type', normalBalance: 'DEBIT' },
        { headers },
      );
      for (const label of ['receivable-a', 'vat-a', 'receivable-b', 'vat-b']) {
        accountIds.push(
          await createAccountFixture(
            request,
            superadminToken,
            { ...scope, number: randomSlug(`qa-sigp-008-${label}`), accountTypeId },
            { headers },
          ),
        );
      }
      const [receivableA, vatA, receivableB, vatB] = accountIds;
      const put = (receivableAccountId: string, vatOutputAccountId: string, updatedAt: string | null) =>
        apiRequest(request, 'PUT', SETTINGS_PATH, {
          token: superadminToken,
          headers,
          data: { receivableAccountId, vatOutputAccountId, roundingAccountId: null, postingEnabled: true, updatedAt },
        });
      const storedVersions = () =>
        withClient(async (client) =>
          (
            await client.query<{ n: number }>(
              'select count(distinct updated_at)::int as n from module_configs where module_id = $1 and tenant_id = $2 and organization_id = $3',
              ['sales_invoices_gl_posting', tenantId, organizationId],
            )
          ).rows[0].n,
        );
      const race = async (updatedAt: string | null) => {
        const [first, second] = await Promise.all([put(receivableA, vatA, updatedAt), put(receivableB, vatB, updatedAt)]);
        const results = [
          { status: first.status(), body: await readJsonSafe<SettingsBody & { code?: string }>(first), receivable: receivableA },
          { status: second.status(), body: await readJsonSafe<SettingsBody & { code?: string }>(second), receivable: receivableB },
        ];
        expect(
          results.map((result) => result.status).sort(),
          `one 200 and one 409: ${JSON.stringify(results.map((result) => [result.status, result.body]))}`,
        ).toEqual([200, 409]);
        const winner = results.find((result) => result.status === 200);
        const read = await apiRequest(request, 'GET', SETTINGS_PATH, { token: superadminToken, headers });
        const stored = await readJsonSafe<SettingsBody>(read);
        expect(read.status()).toBe(200);
        expect(stored?.receivableAccountId, 'the stored settings are the winner\'s').toBe(winner?.receivable);
        expect(stored?.updatedAt).toBe(winner?.body?.updatedAt);
        expect(await storedVersions(), 'all stored values share one version').toBe(1);
        return stored?.updatedAt ?? null;
      };

      const firstVersion = await race(null);
      expect(firstVersion).toBeTruthy();
      const secondVersion = await race(firstVersion);
      expect(secondVersion).not.toBe(firstVersion);
    } finally {
      if (tenantId) {
        await withClient((client) =>
          client.query('delete from module_configs where module_id = $1 and tenant_id = $2', ['sales_invoices_gl_posting', tenantId]),
        );
      }
      for (const accountId of accountIds) {
        await deleteGeneralEntityIfExists(request, superadminToken, '/api/ledger/accounts', accountId, { headers });
      }
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/ledger/account-types', accountTypeId, { headers });
      await deleteOrganizationIfExists(request, superadminToken, organizationId);
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', tenantId);
    }
  });
});
