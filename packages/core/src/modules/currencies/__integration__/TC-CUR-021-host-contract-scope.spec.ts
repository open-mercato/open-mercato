import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api';
import {
  createRoleFixture,
  deleteRoleIfExists,
  createUserFixture,
  deleteUserIfExists,
  setUserAclVisibility,
} from '@open-mercato/core/modules/core/__integration__/helpers/authFixtures';
import {
  createRandomCurrencyFixture,
  deleteCurrenciesEntityIfExists,
  generateUniqueCurrencyCode,
} from '@open-mercato/core/modules/core/__integration__/helpers/currenciesFixtures';
import {
  createOrganizationInDb,
  deleteOrganizationInDb,
  deleteUserAclInDb,
} from '@open-mercato/core/modules/core/__integration__/helpers/dbFixtures';
import { getTokenScope, readJsonSafe } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures';

/**
 * TC-CUR-021: currencies scoping through Directory host contracts (#10144, #9678).
 *
 * Currency create verifies the target organization through
 * `organizationHierarchyService` (an admin creating into an organization that
 * does not exist in its tenant gets 403), and the exchange-rate list resolves its
 * organization scope through `organizationScopeService`. This exercises both
 * boundaries end to end: a user scoped to org B cannot create a currency in
 * org A, and neither org can read the other's exchange rates — by id, by list,
 * or by selecting the foreign organization through the `om_selected_org` cookie.
 *
 * ENVIRONMENT: uses a DB-level org fixture (raw `pg` against `DATABASE_URL`), so
 * it MUST run under a coherent app+DB stack (`yarn test:integration` /
 * `yarn test:integration:ephemeral`).
 */

type RateRow = { id: string; organizationId: string };

async function createRate(
  request: APIRequestContext,
  token: string,
  scope: { organizationId: string; tenantId: string },
  codes: { from: string; to: string },
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/currencies/exchange-rates', {
    token,
    data: {
      ...scope,
      fromCurrencyCode: codes.from,
      toCurrencyCode: codes.to,
      rate: '1.25',
      date: new Date().toISOString(),
      source: 'QA-TC-CUR-021',
    },
  });
  expect(response.status(), 'POST /api/currencies/exchange-rates should return 201').toBe(201);
  const body = await readJsonSafe<{ id?: string }>(response);
  expect(body?.id, 'exchange-rate create should return an id').toBeTruthy();
  return body!.id!;
}

async function listRates(
  request: APIRequestContext,
  token: string,
  query: string,
  headers?: Record<string, string>,
): Promise<{ status: number; items: RateRow[] }> {
  const response = await apiRequest(request, 'GET', `/api/currencies/exchange-rates${query}`, { token, headers });
  const body = await readJsonSafe<{ items?: RateRow[] }>(response);
  return { status: response.status(), items: body?.items ?? [] };
}

test.describe('TC-CUR-021: currencies scoping through Directory host contracts', () => {
  test('org B cannot create into org A and exchange rates stay organization-isolated', async ({ request }) => {
    test.slow();
    const stamp = Date.now();
    const password = 'QaSecret123!';
    const orgBUserEmail = `tc-cur-021-orgb-${stamp}@example.com`;

    let adminToken: string | null = null;
    let orgBToken: string | null = null;
    let orgBId: string | null = null;
    let roleId: string | null = null;
    let orgBUserId: string | null = null;
    const currencyIds: Array<{ token: () => string | null; id: string }> = [];
    let rateOrgAId: string | null = null;
    let rateOrgBId: string | null = null;

    try {
      adminToken = await getAuthToken(request, 'admin');
      const adminScope = getTokenScope(adminToken);
      const tenantId = adminScope.tenantId;
      const orgAId = adminScope.organizationId;
      expect(tenantId, 'admin token should carry a tenant id').toBeTruthy();
      expect(orgAId, 'admin token should carry an organization id').toBeTruthy();

      orgBId = await createOrganizationInDb({ name: `TC-CUR-021 Org B ${stamp}`, tenantId });
      roleId = await createRoleFixture(request, adminToken, { name: `TC-CUR-021 Org B ${stamp}` });
      orgBUserId = await createUserFixture(request, adminToken, {
        email: orgBUserEmail,
        password,
        organizationId: orgBId,
        roles: [roleId],
      });
      await setUserAclVisibility(request, adminToken, {
        userId: orgBUserId,
        features: ['currencies.view', 'currencies.manage', 'currencies.rates.view', 'currencies.rates.manage'],
        organizations: [orgBId],
      });
      orgBToken = await getAuthToken(request, orgBUserEmail, password);
      expect(getTokenScope(orgBToken).organizationId, 'org B user token should be scoped to org B').toBe(orgBId);

      const foreignCreate = await apiRequest(request, 'POST', '/api/currencies/currencies', {
        token: orgBToken,
        data: { organizationId: orgAId, tenantId, code: generateUniqueCurrencyCode(), name: 'QA TC-CUR-021 foreign' },
      });
      expect(foreignCreate.status(), 'org B user must not create a currency in org A').toBe(403);

      const missingOrgCreate = await apiRequest(request, 'POST', '/api/currencies/currencies', {
        token: adminToken,
        data: { organizationId: randomUUID(), tenantId, code: generateUniqueCurrencyCode(), name: 'QA TC-CUR-021 missing org' },
      });
      expect(missingOrgCreate.status(), 'admin must not create a currency in an organization outside its tenant').toBe(403);

      const orgAFrom = await createRandomCurrencyFixture(request, adminToken, { name: 'QA TC-CUR-021 A from' });
      currencyIds.push({ token: () => adminToken, id: orgAFrom.id });
      const orgATo = await createRandomCurrencyFixture(request, adminToken, { name: 'QA TC-CUR-021 A to' });
      currencyIds.push({ token: () => adminToken, id: orgATo.id });
      const orgBFrom = await createRandomCurrencyFixture(request, orgBToken, { name: 'QA TC-CUR-021 B from' });
      currencyIds.push({ token: () => orgBToken, id: orgBFrom.id });
      const orgBTo = await createRandomCurrencyFixture(request, orgBToken, { name: 'QA TC-CUR-021 B to' });
      currencyIds.push({ token: () => orgBToken, id: orgBTo.id });

      rateOrgAId = await createRate(request, adminToken, { organizationId: orgAId, tenantId }, { from: orgAFrom.code, to: orgATo.code });
      rateOrgBId = await createRate(request, orgBToken, { organizationId: orgBId, tenantId }, { from: orgBFrom.code, to: orgBTo.code });

      const orgBSeesOwn = await listRates(request, orgBToken, `?id=${encodeURIComponent(rateOrgBId)}`);
      expect(orgBSeesOwn.status, 'org B GET own rate should be 200').toBe(200);
      expect(orgBSeesOwn.items.map((item) => item.id), 'org B user should see its own rate').toContain(rateOrgBId);

      const orgBCannotSeeOrgA = await listRates(request, orgBToken, `?id=${encodeURIComponent(rateOrgAId)}`);
      expect(orgBCannotSeeOrgA.items, 'org B user must not see the org A rate by id').toHaveLength(0);

      const orgBSelectsOrgA = await listRates(
        request,
        orgBToken,
        `?id=${encodeURIComponent(rateOrgAId)}`,
        { cookie: `om_selected_org=${orgAId}` },
      );
      expect(orgBSelectsOrgA.items, 'selecting org A via cookie must not widen org B scope').toHaveLength(0);

      const orgBList = await listRates(request, orgBToken, '?pageSize=100');
      expect(orgBList.status, 'org B list should be 200').toBe(200);
      expect(
        orgBList.items.every((item) => item.organizationId === orgBId),
        'org B list must only contain org B rates',
      ).toBeTruthy();

      const adminCannotSeeOrgB = await listRates(request, adminToken, `?id=${encodeURIComponent(rateOrgBId)}`, {
        cookie: `om_selected_org=${orgAId}`,
      });
      expect(adminCannotSeeOrgB.items, 'admin scoped to org A must not see the org B rate').toHaveLength(0);

      const adminSeesOwn = await listRates(request, adminToken, `?id=${encodeURIComponent(rateOrgAId)}`, {
        cookie: `om_selected_org=${orgAId}`,
      });
      expect(adminSeesOwn.items.map((item) => item.id), 'admin should see its own org A rate').toContain(rateOrgAId);
    } finally {
      await deleteCurrenciesEntityIfExists(request, orgBToken, '/api/currencies/exchange-rates', rateOrgBId);
      await deleteCurrenciesEntityIfExists(request, adminToken, '/api/currencies/exchange-rates', rateOrgAId);
      for (const entry of currencyIds.reverse()) {
        await deleteCurrenciesEntityIfExists(request, entry.token(), '/api/currencies/currencies', entry.id);
      }
      await deleteUserIfExists(request, adminToken, orgBUserId);
      await deleteUserAclInDb(orgBUserId ?? '').catch(() => undefined);
      await deleteRoleIfExists(request, adminToken, roleId);
      await deleteOrganizationInDb(orgBId).catch(() => undefined);
    }
  });
});
