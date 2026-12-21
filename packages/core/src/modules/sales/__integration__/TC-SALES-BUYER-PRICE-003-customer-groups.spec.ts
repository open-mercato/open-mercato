import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  createProductFixture,
  createVariantFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures';
import {
  createCompanyFixture,
  createPersonFixture,
  deleteEntityIfExists,
  deletePersonIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures';
import {
  createCustomerGroupFixture,
  createCustomerGroupMembershipFixture,
  createCustomerGroupTermsFixture,
  deleteCustomerGroupIfExists,
  deleteCustomerGroupMembershipIfExists,
} from '@open-mercato/core/helpers/integration/customerGroupsFixtures';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';

export const integrationMeta = {
  description: 'Buyer price API exercises real customer_groups memberships and group price-kind commercial terms',
  dependsOnModules: ['sales', 'catalog', 'customers', 'customer_groups'],
};

type BuyerPricePayload = {
  price: { priceId: string; priceMode: 'net' | 'gross' } | null;
};

/**
 * TC-SALES-BUYER-PRICE-003: Real customer_groups service integration for GET /api/sales/buyer-price (#12375).
 */
test.describe('TC-SALES-BUYER-PRICE-003: Buyer price resolution with real customer_groups service', () => {
  test('resolves customer-group scoped price and honors group priceKind terms for a company and its person', async ({ request }) => {
    const token = await getAuthToken(request, 'admin');
    const suffix = randomUUID().slice(0, 8);

    let listKindId: string | null = null;
    let wholesaleKindId: string | null = null;
    let productId: string | null = null;
    let variantId: string | null = null;
    let companyId: string | null = null;
    let personId: string | null = null;
    let groupId: string | null = null;
    let membershipId: string | null = null;
    const priceIds: string[] = [];

    try {
      const listKindRes = await apiRequest(request, 'POST', '/api/catalog/price-kinds', {
        token,
        data: { code: `qa_bpg_list_${suffix}`, title: `QA List ${suffix}`, displayMode: 'including-tax', isActive: true },
      });
      expect(listKindRes.status()).toBe(201);
      listKindId = expectId((await readJsonSafe<{ id?: string }>(listKindRes))?.id, 'list price kind id');

      const wholesaleKindRes = await apiRequest(request, 'POST', '/api/catalog/price-kinds', {
        token,
        data: { code: `qa_bpg_wh_${suffix}`, title: `QA Wholesale ${suffix}`, displayMode: 'excluding-tax', isActive: true },
      });
      expect(wholesaleKindRes.status()).toBe(201);
      wholesaleKindId = expectId((await readJsonSafe<{ id?: string }>(wholesaleKindRes))?.id, 'wholesale price kind id');

      productId = await createProductFixture(request, token, {
        title: `QA Group Priced Chair ${suffix}`,
        sku: `QA-BPG-CHAIR-${suffix}`,
      });
      variantId = await createVariantFixture(request, token, {
        productId,
        name: 'Default',
        sku: `QA-BPG-CHAIR-V1-${suffix}`,
        isDefault: true,
      });

      companyId = await createCompanyFixture(request, token, `QA Wholesale Corp ${suffix}`);
      personId = await createPersonFixture(request, token, {
        firstName: 'Alex',
        lastName: `Wholesale-${suffix}`,
        displayName: `Alex Wholesale ${suffix}`,
        companyEntityId: companyId,
      });

      groupId = await createCustomerGroupFixture(request, token, {
        code: `qa-bpg-wholesale-${suffix}`,
        name: `QA B2B Wholesale ${suffix}`,
        kind: 'b2b',
      });
      membershipId = await createCustomerGroupMembershipFixture(request, token, {
        groupId,
        customerId: companyId,
      });
      await createCustomerGroupTermsFixture(request, token, {
        groupId,
        priceKindId: wholesaleKindId,
      });

      // Only a list price exists initially — group terms restrict to wholesaleKindId so result must be null
      const listPriceRes = await apiRequest(request, 'POST', '/api/catalog/prices', {
        token,
        data: {
          productId,
          priceKindId: listKindId,
          currencyCode: 'USD',
          minQuantity: 1,
          unitPriceGross: 123,
          unitPriceNet: 100,
          taxRate: 23,
        },
      });
      expect(listPriceRes.status()).toBe(201);
      priceIds.push(expectId((await readJsonSafe<{ id?: string }>(listPriceRes))?.id, 'list price id'));

      const beforeGroupPrice = await apiRequest(
        request,
        'GET',
        `/api/sales/buyer-price?${new URLSearchParams({
          kind: 'quote', customerId: personId, currencyCode: 'USD', productId, variantId, quantity: '1',
        }).toString()}`,
        { token },
      );
      expect(beforeGroupPrice.status()).toBe(200);
      expect(await readJsonSafe<BuyerPricePayload>(beforeGroupPrice)).toEqual({ price: null });

      // Add a wholesale group-scoped price in the group's price kind -> must resolve for both company and person
      const wholesalePriceRes = await apiRequest(request, 'POST', '/api/catalog/prices', {
        token,
        data: {
          productId,
          priceKindId: wholesaleKindId,
          currencyCode: 'USD',
          minQuantity: 1,
          unitPriceNet: 68.25,
          unitPriceGross: 83.95,
          taxRate: 23,
          customerGroupId: groupId,
        },
      });
      expect(wholesalePriceRes.status()).toBe(201);
      const wholesalePriceId = expectId((await readJsonSafe<{ id?: string }>(wholesalePriceRes))?.id, 'wholesale price id');
      priceIds.push(wholesalePriceId);

      for (const customerId of [companyId, personId]) {
        const res = await apiRequest(
          request,
          'GET',
          `/api/sales/buyer-price?${new URLSearchParams({
            kind: 'quote', customerId, currencyCode: 'USD', productId, variantId, quantity: '1',
          }).toString()}`,
          { token },
        );
        expect(res.status()).toBe(200);
        expect(await readJsonSafe<BuyerPricePayload>(res)).toEqual({
          price: { priceId: wholesalePriceId, priceMode: 'net' },
        });
      }
    } finally {
      for (const id of priceIds) {
        await deleteEntityIfExists(request, token, '/api/catalog/prices', id);
      }
      await deleteCustomerGroupMembershipIfExists(request, token, membershipId);
      await deleteCustomerGroupIfExists(request, token, groupId);
      await deletePersonIfExists(request, token, personId);
      await deleteEntityIfExists(request, token, '/api/customers/companies', companyId);
      await deleteCatalogProductIfExists(request, token, productId);
      await deleteEntityIfExists(request, token, '/api/catalog/price-kinds', wholesaleKindId);
      await deleteEntityIfExists(request, token, '/api/catalog/price-kinds', listKindId);
    }
  });
});
