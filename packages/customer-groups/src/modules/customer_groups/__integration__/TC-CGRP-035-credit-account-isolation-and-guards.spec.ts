import { expect, test } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures';
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures';
import {
  createRandomCurrencyFixture,
  deleteCurrenciesEntityIfExists,
} from '@open-mercato/core/helpers/integration/currenciesFixtures';
import {
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { cleanupSecondTenantActor, createSecondTenantActor, uniqueStamp, type SecondTenantActor } from './helpers';
import {
  CREDIT_ACCOUNTS_PATH,
  cleanupScopedActor,
  createCreditAccountViaApi,
  createScopedActor,
  deleteCreditAccountsInDb,
  ledgerPath,
  listCreditAccounts,
  seedLedgerEntries,
  type LedgerBody,
  type ScopedActor,
} from './creditAccountFixtures';

export const integrationMeta = { dependsOnModules: ['customer_groups', 'customers', 'currencies'] };

const COMPANIES_PATH = '/api/customers/companies';
const CURRENCIES_PATH = '/api/currencies/currencies';
const CREDIT_FEATURES = ['customer_groups.credit.view', 'customer_groups.credit.manage'];

/**
 * TC-CGRP-035: Release 5 step CG3a — the credit-account admin API keeps every account
 * inside its tenant and organization, gates each path on the credit features, and
 * validates the `ids` filter.
 *
 * - a second tenant sees no account, finds nothing by id, and gets 404 on PUT and ledger;
 * - a second organization of the same tenant cannot provision for another organization's
 *   customer (in either direction), does not see the account, and gets 404 on PUT and ledger;
 * - a second company in the same organization: the customerId filter and the ledger only
 *   show that company's own account and entries;
 * - a caller without any credit feature gets 403 on every path; a credit.view-only caller
 *   reads but gets 403 on POST and PUT;
 * - a malformed `ids` filter answers 400.
 *
 * Source: .ai/specs/2026-08-14-customer-groups-and-b2b-terms.md §8, §9.
 */
test.describe('TC-CGRP-035: credit account isolation and guards', () => {
  test('tenant, organization and company isolation, feature gating and ids validation', async ({ request }) => {
    test.slow();
    const adminToken = await getAuthToken(request, 'admin');
    const superadminToken = await getAuthToken(request, 'superadmin');
    const { tenantId, organizationId: orgA } = getTokenContext(adminToken);
    const stamp = uniqueStamp();

    let currencyId: string | null = null;
    let companyAId: string | null = null;
    let companyBId: string | null = null;
    let orgBCompanyId: string | null = null;
    let accountAId: string | null = null;
    let accountBId: string | null = null;
    let crossTenantActor: SecondTenantActor | null = null;
    let orgB: string | null = null;
    let orgBActor: ScopedActor | null = null;
    let noCreditActor: ScopedActor | null = null;
    let viewOnlyActor: ScopedActor | null = null;

    try {
      const currency = await createRandomCurrencyFixture(request, adminToken, {
        name: `QA CGRP 035 ${stamp}`,
        decimalPlaces: 2,
      });
      currencyId = currency.id;
      companyAId = await createCompanyFixture(request, adminToken, `QA CGRP 035 Company A ${stamp}`);
      companyBId = await createCompanyFixture(request, adminToken, `QA CGRP 035 Company B ${stamp}`);
      const accountA = await createCreditAccountViaApi(request, adminToken, {
        customerId: companyAId,
        amount: '1000.00',
        currencyCode: currency.code,
      });
      accountAId = accountA.id;
      const accountB = await createCreditAccountViaApi(request, adminToken, {
        customerId: companyBId,
        amount: '500.00',
        currencyCode: currency.code,
      });
      accountBId = accountB.id;
      await seedLedgerEntries({
        tenantId,
        organizationId: orgA,
        accountId: accountAId,
        currencyCode: currency.code,
        stamp,
        entries: [{ type: 'adjust', amount: '10.00', balance: '10.00', note: `Company A ${stamp}`, minutesAgo: 5 }],
      });
      await seedLedgerEntries({
        tenantId,
        organizationId: orgA,
        accountId: accountBId,
        currencyCode: currency.code,
        stamp,
        entries: [{ type: 'adjust', amount: '20.00', balance: '20.00', note: `Company B ${stamp}`, minutesAgo: 5 }],
      });
      const limitChange = { creditLimit: { amount: '1.00', currencyCode: currency.code } };

      // --- second company in the same organization ---
      const companyAList = await listCreditAccounts(request, adminToken, `customerId=${encodeURIComponent(companyAId)}`);
      expect(companyAList.status).toBe(200);
      expect(companyAList.items.map((item) => item.id)).toEqual([accountAId]);
      const companyBList = await listCreditAccounts(request, adminToken, `customerId=${encodeURIComponent(companyBId)}`);
      expect(companyBList.items.map((item) => item.id)).toEqual([accountBId]);
      const idsList = await listCreditAccounts(request, adminToken, `ids=${accountAId},${accountBId}`);
      expect(idsList.items.map((item) => item.id).sort()).toEqual([accountAId, accountBId].sort());
      const companyALedgerResponse = await apiRequest(request, 'GET', ledgerPath(accountAId), { token: adminToken });
      expect(companyALedgerResponse.status()).toBe(200);
      const companyALedger = (await companyALedgerResponse.json()) as LedgerBody;
      expect(companyALedger.total).toBe(1);
      expect(companyALedger.items?.map((entry) => [entry.creditAccountId, entry.note])).toEqual([
        [accountAId, `Company A ${stamp}`],
      ]);

      // --- malformed ids ---
      const badIdsResponse = await apiRequest(request, 'GET', `${CREDIT_ACCOUNTS_PATH}?ids=${accountAId},not-a-uuid`, {
        token: adminToken,
      });
      expect(badIdsResponse.status(), 'a malformed ids filter must 400').toBe(400);

      // --- second tenant ---
      crossTenantActor = await createSecondTenantActor(request, superadminToken, stamp, CREDIT_FEATURES);
      const crossTenantList = await listCreditAccounts(
        request,
        crossTenantActor.token,
        `customerId=${encodeURIComponent(companyAId)}`,
      );
      expect(crossTenantList.status).toBe(200);
      expect(crossTenantList.items, 'second tenant list must be empty').toEqual([]);
      const crossTenantDetail = await listCreditAccounts(request, crossTenantActor.token, `id=${accountAId}`);
      expect(crossTenantDetail.status).toBe(200);
      expect(crossTenantDetail.items, 'second tenant detail must find nothing').toEqual([]);
      const crossTenantPut = await apiRequest(request, 'PUT', CREDIT_ACCOUNTS_PATH, {
        token: crossTenantActor.token,
        data: { id: accountAId, ...limitChange },
      });
      expect(crossTenantPut.status(), 'second tenant PUT must 404').toBe(404);
      const crossTenantLedger = await apiRequest(request, 'GET', ledgerPath(accountAId), { token: crossTenantActor.token });
      expect(crossTenantLedger.status(), 'second tenant ledger must 404').toBe(404);
      const unknownLedger = await apiRequest(request, 'GET', ledgerPath(crossTenantActor.userId), { token: adminToken });
      expect(await crossTenantLedger.json(), 'foreign ledger answers like an unknown id').toEqual(await unknownLedger.json());

      // --- second organization of the same tenant ---
      orgB = await createOrganizationFixture(request, adminToken, { name: `QA CGRP 035 Org B ${stamp}`, tenantId });
      orgBActor = await createScopedActor(request, adminToken, {
        tenantId,
        organizationId: orgB,
        features: [...CREDIT_FEATURES, 'customers.companies.view', 'customers.companies.manage'],
        label: '035 Org B',
        stamp,
      });
      orgBCompanyId = await createCompanyFixture(request, orgBActor.token, `QA CGRP 035 Org B Company ${stamp}`);
      const orgBPostForeignCustomer = await apiRequest(request, 'POST', CREDIT_ACCOUNTS_PATH, {
        token: orgBActor.token,
        data: { customerId: companyAId, creditLimit: { amount: '10.00', currencyCode: currency.code } },
      });
      expect(orgBPostForeignCustomer.status(), 'org-B POST for an org-A customer must 400').toBe(400);
      const orgAPostOrgBCustomer = await apiRequest(request, 'POST', CREDIT_ACCOUNTS_PATH, {
        token: adminToken,
        data: { customerId: orgBCompanyId, creditLimit: { amount: '10.00', currencyCode: currency.code } },
      });
      expect(orgAPostOrgBCustomer.status(), 'org-A POST for an org-B customer must 400').toBe(400);
      const orgBList = await listCreditAccounts(request, orgBActor.token, `id=${accountAId}`);
      expect(orgBList.status).toBe(200);
      expect(orgBList.items, 'org-B must not see the org-A account').toEqual([]);
      const orgBPut = await apiRequest(request, 'PUT', CREDIT_ACCOUNTS_PATH, {
        token: orgBActor.token,
        data: { id: accountAId, ...limitChange },
      });
      expect(orgBPut.status(), 'org-B PUT must 404').toBe(404);
      const orgBLedger = await apiRequest(request, 'GET', ledgerPath(accountAId), { token: orgBActor.token });
      expect(orgBLedger.status(), 'org-B ledger must 404').toBe(404);

      // --- no credit feature: 403 on every path ---
      noCreditActor = await createScopedActor(request, adminToken, {
        tenantId,
        organizationId: orgA,
        features: ['customer_groups.groups.view'],
        label: '035 No Credit',
        stamp,
      });
      const noCreditCalls = [
        apiRequest(request, 'GET', `${CREDIT_ACCOUNTS_PATH}?id=${accountAId}`, { token: noCreditActor.token }),
        apiRequest(request, 'POST', CREDIT_ACCOUNTS_PATH, {
          token: noCreditActor.token,
          data: { customerId: companyAId, creditLimit: { amount: '10.00', currencyCode: currency.code } },
        }),
        apiRequest(request, 'PUT', CREDIT_ACCOUNTS_PATH, {
          token: noCreditActor.token,
          data: { id: accountAId, ...limitChange },
        }),
        apiRequest(request, 'GET', ledgerPath(accountAId), { token: noCreditActor.token }),
      ];
      for (const response of await Promise.all(noCreditCalls)) {
        expect(response.status(), `no-credit ${response.url()} must 403`).toBe(403);
      }

      // --- credit.view only: reads, cannot write ---
      viewOnlyActor = await createScopedActor(request, adminToken, {
        tenantId,
        organizationId: orgA,
        features: ['customer_groups.credit.view'],
        label: '035 View Only',
        stamp,
      });
      const viewOnlyList = await listCreditAccounts(request, viewOnlyActor.token, `id=${accountAId}`);
      expect(viewOnlyList.status).toBe(200);
      expect(viewOnlyList.items.map((item) => item.id)).toEqual([accountAId]);
      const viewOnlyLedger = await apiRequest(request, 'GET', ledgerPath(accountAId), { token: viewOnlyActor.token });
      expect(viewOnlyLedger.status(), 'credit.view reads the ledger').toBe(200);
      const viewOnlyPost = await apiRequest(request, 'POST', CREDIT_ACCOUNTS_PATH, {
        token: viewOnlyActor.token,
        data: { customerId: companyAId, creditLimit: { amount: '10.00', currencyCode: currency.code } },
      });
      expect(viewOnlyPost.status(), 'credit.view alone cannot POST').toBe(403);
      const viewOnlyPut = await apiRequest(request, 'PUT', CREDIT_ACCOUNTS_PATH, {
        token: viewOnlyActor.token,
        data: { id: accountAId, ...limitChange },
      });
      expect(viewOnlyPut.status(), 'credit.view alone cannot PUT').toBe(403);
    } finally {
      await cleanupScopedActor(request, adminToken, viewOnlyActor);
      await cleanupScopedActor(request, adminToken, noCreditActor);
      if (orgBActor) await deleteEntityIfExists(request, orgBActor.token, COMPANIES_PATH, orgBCompanyId);
      await cleanupScopedActor(request, adminToken, orgBActor);
      await deleteOrganizationIfExists(request, adminToken, orgB);
      await cleanupSecondTenantActor(request, superadminToken, crossTenantActor);
      await deleteCreditAccountsInDb([accountAId, accountBId]);
      await deleteEntityIfExists(request, adminToken, COMPANIES_PATH, companyAId);
      await deleteEntityIfExists(request, adminToken, COMPANIES_PATH, companyBId);
      await deleteCurrenciesEntityIfExists(request, adminToken, CURRENCIES_PATH, currencyId);
    }
  });
});
