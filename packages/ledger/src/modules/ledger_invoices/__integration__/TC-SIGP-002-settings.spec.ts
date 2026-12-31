import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { deleteGeneralEntityIfExists, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { createAccountFixture, createAccountTypeFixture } from '@open-mercato/core/helpers/integration/ledgerFixtures';

/**
 * TC-SIGP-002: `GET`/`PUT /api/ledger_invoices/settings` keep the
 * posting settings per organization, return the saved values on the next
 * read, reject a stale version with 409 and reject an account of another
 * organization with 422 ACCOUNT_OUT_OF_SCOPE. `GET …/settings/accounts` offers
 * only the active accounts of the selected organization (not of its child
 * organization, not deleted, not of another tenant), also to a role that holds
 * only `ledger_invoices.settings.manage`.
 */

const SETTINGS_PATH = '/api/ledger_invoices/settings';
const ACCOUNTS_PATH = '/api/ledger_invoices/settings/accounts';
const LEGACY_SETTINGS_PATH = '/api/sales_invoices_gl_posting/settings';
const SETTINGS_MANAGER_PASSWORD = 'QaSettings1!Pass';

type AccountOptionsBody = { items?: Array<{ id: string; number: string; description: string | null }> };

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

test.describe('TC-SIGP-002: sales invoice GL posting settings per organization', () => {
  test('saves, reads back, isolates organizations and rejects stale versions and foreign accounts', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin');
    const stamp = randomUUID();

    let tenantId: string | null = null;
    let orgAId: string | null = null;
    let orgBId: string | null = null;
    let accountTypeAId: string | null = null;
    let accountTypeBId: string | null = null;
    const accountAIds: string[] = [];
    let accountBId: string | null = null;
    let headersA: Record<string, string> | undefined;
    let headersB: Record<string, string> | undefined;
    let childOrgId: string | null = null;
    let headersChild: Record<string, string> | undefined;
    let accountTypeChildId: string | null = null;
    let childAccountId: string | null = null;
    let deletedAccountId: string | null = null;
    let otherTenantId: string | null = null;
    let otherOrgId: string | null = null;
    let headersOther: Record<string, string> | undefined;
    let accountTypeOtherId: string | null = null;
    let otherTenantAccountId: string | null = null;
    let managerRoleId: string | null = null;
    let managerUserId: string | null = null;

    try {
      tenantId = await createTenant(request, superadminToken, `QA TC-SIGP-002 Tenant ${stamp}`);
      orgAId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-SIGP-002 Organization A ${stamp}`,
        tenantId,
      });
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-SIGP-002 Organization B ${stamp}`,
        tenantId,
      });
      headersA = scopedHeaders({ tenantId, organizationId: orgAId });
      headersB = scopedHeaders({ tenantId, organizationId: orgBId });

      accountTypeAId = await createAccountTypeFixture(
        request,
        superadminToken,
        { organizationId: orgAId, tenantId, number: randomSlug('qa-sigp-002-type-a'), name: 'QA Type A', normalBalance: 'DEBIT' },
        { headers: headersA },
      );
      accountTypeBId = await createAccountTypeFixture(
        request,
        superadminToken,
        { organizationId: orgBId, tenantId, number: randomSlug('qa-sigp-002-type-b'), name: 'QA Type B', normalBalance: 'DEBIT' },
        { headers: headersB },
      );
      for (const label of ['receivable', 'vat', 'rounding']) {
        accountAIds.push(
          await createAccountFixture(
            request,
            superadminToken,
            { organizationId: orgAId, tenantId, number: randomSlug(`qa-sigp-002-${label}`), accountTypeId: accountTypeAId },
            { headers: headersA },
          ),
        );
      }
      accountBId = await createAccountFixture(
        request,
        superadminToken,
        { organizationId: orgBId, tenantId, number: randomSlug('qa-sigp-002-account-b'), accountTypeId: accountTypeBId },
        { headers: headersB },
      );
      const [receivableId, vatId, roundingId] = accountAIds;

      const emptyRes = await apiRequest(request, 'GET', SETTINGS_PATH, { token: superadminToken, headers: headersA });
      expect(emptyRes.status(), 'GET settings before the first save should return 200').toBe(200);
      const empty = await readJsonSafe<SettingsBody>(emptyRes);
      expect(empty).toEqual({
        receivableAccountId: null,
        vatOutputAccountId: null,
        roundingAccountId: null,
        postingEnabled: false,
        updatedAt: null,
      });

      const firstPut = await apiRequest(request, 'PUT', SETTINGS_PATH, {
        token: superadminToken,
        headers: headersA,
        data: { receivableAccountId: receivableId, vatOutputAccountId: vatId, roundingAccountId: null, postingEnabled: true, updatedAt: null },
      });
      const firstSaved = await readJsonSafe<SettingsBody>(firstPut);
      expect(firstPut.status(), `First PUT should return 200: ${JSON.stringify(firstSaved)}`).toBe(200);
      expect(typeof firstSaved?.updatedAt === 'string').toBeTruthy();

      const deleteConfigured = await apiRequest(request, 'DELETE', `/api/ledger/accounts?id=${encodeURIComponent(receivableId)}`, {
        token: superadminToken,
        headers: headersA,
      });
      expect(deleteConfigured.status(), 'an enabled posting account cannot be deleted').toBe(409);

      const readBack = await readJsonSafe<SettingsBody>(
        await apiRequest(request, 'GET', SETTINGS_PATH, { token: superadminToken, headers: headersA }),
      );
      expect(readBack).toEqual({
        receivableAccountId: receivableId,
        vatOutputAccountId: vatId,
        roundingAccountId: null,
        postingEnabled: true,
        updatedAt: firstSaved?.updatedAt,
      });

      const legacyRes = await apiRequest(request, 'GET', LEGACY_SETTINGS_PATH, { token: superadminToken, headers: headersA });
      expect(legacyRes.status(), 'the deprecated legacy settings path should still answer').toBe(200);
      expect(legacyRes.headers()['deprecation']).toBe('true');
      expect(legacyRes.headers()['link']).toBe(`<${SETTINGS_PATH}>; rel="successor-version"`);
      expect(await readJsonSafe<SettingsBody>(legacyRes)).toEqual(readBack);

      const otherOrgRes = await apiRequest(request, 'GET', SETTINGS_PATH, { token: superadminToken, headers: headersB });
      expect(otherOrgRes.status()).toBe(200);
      expect(await readJsonSafe<SettingsBody>(otherOrgRes), 'organization B must not see organization A settings').toMatchObject({
        receivableAccountId: null,
        vatOutputAccountId: null,
        postingEnabled: false,
        updatedAt: null,
      });

      const secondPut = await apiRequest(request, 'PUT', SETTINGS_PATH, {
        token: superadminToken,
        headers: headersA,
        data: {
          receivableAccountId: receivableId,
          vatOutputAccountId: vatId,
          roundingAccountId: roundingId,
          postingEnabled: false,
          updatedAt: firstSaved?.updatedAt,
        },
      });
      const secondSaved = await readJsonSafe<SettingsBody>(secondPut);
      expect(secondPut.status(), `Second PUT with the current version should return 200: ${JSON.stringify(secondSaved)}`).toBe(200);
      expect(Date.parse(secondSaved?.updatedAt ?? '')).toBeGreaterThan(Date.parse(firstSaved?.updatedAt ?? ''));

      const stalePut = await apiRequest(request, 'PUT', SETTINGS_PATH, {
        token: superadminToken,
        headers: headersA,
        data: { receivableAccountId: receivableId, vatOutputAccountId: vatId, roundingAccountId: null, postingEnabled: true, updatedAt: firstSaved?.updatedAt },
      });
      expect(stalePut.status(), 'PUT with a stale version should return 409').toBe(409);

      const foreignPut = await apiRequest(request, 'PUT', SETTINGS_PATH, {
        token: superadminToken,
        headers: headersA,
        data: { receivableAccountId: receivableId, vatOutputAccountId: accountBId, roundingAccountId: null, postingEnabled: true, updatedAt: secondSaved?.updatedAt },
      });
      expect(foreignPut.status(), 'PUT with an account of organization B should return 422').toBe(422);
      expect(await readJsonSafe<{ code?: string }>(foreignPut)).toMatchObject({ code: 'ACCOUNT_OUT_OF_SCOPE' });

      const finalRead = await readJsonSafe<SettingsBody>(
        await apiRequest(request, 'GET', SETTINGS_PATH, { token: superadminToken, headers: headersA }),
      );
      expect(finalRead, 'rejected writes must leave the saved settings unchanged').toEqual(secondSaved);

      childOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-SIGP-002 Organization A child ${stamp}`,
        tenantId,
        parentId: orgAId,
      });
      headersChild = scopedHeaders({ tenantId, organizationId: childOrgId });
      accountTypeChildId = await createAccountTypeFixture(
        request,
        superadminToken,
        { organizationId: childOrgId, tenantId, number: randomSlug('qa-sigp-002-type-child'), name: 'QA Type child', normalBalance: 'DEBIT' },
        { headers: headersChild },
      );
      childAccountId = await createAccountFixture(
        request,
        superadminToken,
        { organizationId: childOrgId, tenantId, number: randomSlug('qa-sigp-002-child'), accountTypeId: accountTypeChildId },
        { headers: headersChild },
      );
      deletedAccountId = await createAccountFixture(
        request,
        superadminToken,
        { organizationId: orgAId, tenantId, number: randomSlug('qa-sigp-002-deleted'), accountTypeId: accountTypeAId },
        { headers: headersA },
      );
      const deleteAccount = await apiRequest(request, 'DELETE', `/api/ledger/accounts?id=${encodeURIComponent(deletedAccountId)}`, {
        token: superadminToken,
        headers: headersA,
      });
      expect(deleteAccount.status(), 'the account to exclude should be deleted').toBe(200);

      otherTenantId = await createTenant(request, superadminToken, `QA TC-SIGP-002 Other Tenant ${stamp}`);
      otherOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-SIGP-002 Other Organization ${stamp}`,
        tenantId: otherTenantId,
      });
      headersOther = scopedHeaders({ tenantId: otherTenantId, organizationId: otherOrgId });
      accountTypeOtherId = await createAccountTypeFixture(
        request,
        superadminToken,
        { organizationId: otherOrgId, tenantId: otherTenantId, number: randomSlug('qa-sigp-002-type-other'), name: 'QA Type other', normalBalance: 'DEBIT' },
        { headers: headersOther },
      );
      otherTenantAccountId = await createAccountFixture(
        request,
        superadminToken,
        { organizationId: otherOrgId, tenantId: otherTenantId, number: randomSlug('qa-sigp-002-other'), accountTypeId: accountTypeOtherId },
        { headers: headersOther },
      );

      const expectedOptionIds = [...accountAIds].sort();
      const excludedIds = [childAccountId, deletedAccountId, otherTenantAccountId, accountBId];

      const superadminOptionsRes = await apiRequest(request, 'GET', ACCOUNTS_PATH, { token: superadminToken, headers: headersA });
      const superadminOptions = await readJsonSafe<AccountOptionsBody>(superadminOptionsRes);
      expect(superadminOptionsRes.status(), `GET account options: ${JSON.stringify(superadminOptions)}`).toBe(200);
      const superadminIds = (superadminOptions?.items ?? []).map((item) => item.id);
      expect([...superadminIds].sort(), 'only the active accounts of organization A are offered').toEqual(expectedOptionIds);
      for (const excluded of excludedIds) {
        expect(superadminIds, 'a child organization, deleted, other-tenant or organization B account is never offered').not.toContain(excluded);
      }

      managerRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-tc-sigp-002-settings-manager-${stamp.slice(0, 8)}`,
        tenantId,
      });
      await setRoleAclFeatures(request, superadminToken, {
        roleId: managerRoleId,
        features: ['ledger_invoices.settings.manage'],
        organizations: null,
      });
      const managerEmail = `qa-tc-sigp-002-manager-${stamp}@example.com`;
      managerUserId = await createUserFixture(request, superadminToken, {
        email: managerEmail,
        password: SETTINGS_MANAGER_PASSWORD,
        organizationId: orgAId,
        roles: [managerRoleId],
        name: 'QA TC-SIGP-002 Settings manager',
      });
      const managerToken = await getAuthToken(request, managerEmail, SETTINGS_MANAGER_PASSWORD);

      const managerLedgerList = await apiRequest(request, 'GET', '/api/ledger/accounts?page=1&pageSize=50', {
        token: managerToken,
        headers: headersA,
      });
      expect(managerLedgerList.status(), 'the settings manager holds no ledger feature').toBe(403);

      const managerOptionsRes = await apiRequest(request, 'GET', ACCOUNTS_PATH, { token: managerToken, headers: headersA });
      const managerOptions = await readJsonSafe<AccountOptionsBody>(managerOptionsRes);
      expect(managerOptionsRes.status(), `settings manager GET account options: ${JSON.stringify(managerOptions)}`).toBe(200);
      expect(
        (managerOptions?.items ?? []).map((item) => item.id).sort(),
        'a role with only the settings feature sees the full account list of its organization',
      ).toEqual(expectedOptionIds);

      const [enable, remove] = await Promise.all([
        apiRequest(request, 'PUT', SETTINGS_PATH, {
          token: superadminToken,
          headers: headersA,
          data: { ...secondSaved, postingEnabled: true },
        }),
        apiRequest(request, 'DELETE', `/api/ledger/accounts?id=${encodeURIComponent(receivableId)}`, {
          token: superadminToken,
          headers: headersA,
        }),
      ]);
      if (enable.ok()) {
        expect(remove.status()).toBe(409);
      } else {
        expect(remove.ok()).toBe(true);
        expect(enable.status()).toBe(422);
      }
      const afterRace = await readJsonSafe<SettingsBody>(
        await apiRequest(request, 'GET', SETTINGS_PATH, { token: superadminToken, headers: headersA }),
      );
      expect(afterRace?.postingEnabled).toBe(enable.ok());
    } finally {
      await deleteUserIfExists(request, superadminToken, managerUserId);
      await deleteRoleIfExists(request, superadminToken, managerRoleId);
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/ledger/accounts', childAccountId, { headers: headersChild });
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/ledger/account-types', accountTypeChildId, { headers: headersChild });
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/ledger/accounts', otherTenantAccountId, { headers: headersOther });
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/ledger/account-types', accountTypeOtherId, { headers: headersOther });
      await deleteOrganizationIfExists(request, superadminToken, childOrgId);
      await deleteOrganizationIfExists(request, superadminToken, otherOrgId);
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', otherTenantId);
      if (tenantId) {
        await withClient((client) =>
          client.query('delete from module_configs where module_id = $1 and tenant_id = $2', ['ledger_invoices', tenantId]),
        );
      }
      for (const accountId of accountAIds) {
        await deleteGeneralEntityIfExists(request, superadminToken, '/api/ledger/accounts', accountId, { headers: headersA });
      }
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/ledger/accounts', accountBId, { headers: headersB });
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/ledger/accounts', deletedAccountId, { headers: headersA });
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/ledger/account-types', accountTypeAId, { headers: headersA });
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/ledger/account-types', accountTypeBId, { headers: headersB });
      await deleteOrganizationIfExists(request, superadminToken, orgAId);
      await deleteOrganizationIfExists(request, superadminToken, orgBId);
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', tenantId);
    }
  });
});
