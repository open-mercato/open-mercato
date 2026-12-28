import { randomUUID } from 'node:crypto';
import { expect, request as playwrightRequest, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures';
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
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures';
import { createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures';
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures';

export const integrationMeta = {
  description: 'Buyer price API resolution across contract prices, tiers, channels, person-company inheritance, RBAC, and org isolation',
  dependsOnModules: ['sales', 'catalog', 'customers', 'auth', 'directory'],
};

type BuyerPricePayload = {
  price: { priceId: string; priceMode: 'net' | 'gross' } | null;
};

async function createPriceKind(
  request: APIRequestContext,
  token: string,
  input: { code: string; title: string; displayMode: 'excluding-tax' | 'including-tax' },
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/catalog/price-kinds', {
    token,
    data: { ...input, isActive: true },
  });
  const body = await readJsonSafe<{ id?: string }>(response);
  expect(response.status(), `POST /api/catalog/price-kinds failed: ${JSON.stringify(body)}`).toBe(201);
  return expectId(body?.id, 'price kind id');
}

async function createCatalogPrice(
  request: APIRequestContext,
  token: string,
  data: Record<string, unknown>,
  selectedOrgId?: string,
): Promise<string> {
  const response = selectedOrgId
    ? await apiRequestWithSelectedOrg(request, 'POST', '/api/catalog/prices', { token, selectedOrgId, data })
    : await apiRequest(request, 'POST', '/api/catalog/prices', { token, data });
  const body = await readJsonSafe<{ id?: string }>(response);
  expect(response.status(), `POST /api/catalog/prices failed: ${JSON.stringify(body)}`).toBe(201);
  return expectId(body?.id, 'catalog price id');
}

async function queryBuyerPrice(
  request: APIRequestContext,
  token: string | null,
  params: Record<string, string>,
  selectedOrgId?: string,
) {
  const search = new URLSearchParams(params).toString();
  const path = `/api/sales/buyer-price?${search}`;
  if (!token) {
    const anon = await playwrightRequest.newContext({
      baseURL: process.env.BASE_URL?.trim() || undefined,
    });
    try {
      return await anon.get(path);
    } finally {
      await anon.dispose();
    }
  }
  if (selectedOrgId) {
    return apiRequestWithSelectedOrg(request, 'GET', path, { token, selectedOrgId });
  }
  return apiRequest(request, 'GET', path, { token });
}

async function verifySelectedOrganization(
  request: APIRequestContext,
  superadminToken: string,
  home: { companyId: string; productId: string; contractPriceId: string; foreignCompanyId: string },
) {
  const suffix = randomUUID().slice(0, 8);
  const actor = await createMultiOrgAdmin(request, {
    label: 'buyer-price',
    features: ['catalog.products.view', 'sales.quotes.manage'],
  });
  try {
    const selectedOrgId = expectId(actor.otherOrgId, 'permitted non-home organization');
    const selected = await playwrightRequest.newContext({
      baseURL: process.env.BASE_URL?.trim() || undefined,
      extraHTTPHeaders: actor.selectedOrgHeaders,
    });
    let selectedBuyer: string | null = null;
    let selectedProduct: string | null = null;
    let selectedKind: string | null = null;
    const selectedPrices: string[] = [];
    try {
      selectedBuyer = await createCompanyFixture(selected, superadminToken, `QA Selected Buyer ${suffix}`);
      selectedProduct = await createProductFixture(selected, superadminToken, {
        title: `QA Selected Desk ${suffix}`, sku: `QA-SELECTED-${suffix}`,
      });
      selectedKind = await createPriceKind(selected, superadminToken, {
        code: `qa_selected_${suffix}`, title: `QA Selected ${suffix}`, displayMode: 'excluding-tax',
      });
      const basePrice = {
        productId: selectedProduct, priceKindId: selectedKind, currencyCode: 'USD', minQuantity: 1,
        unitPriceNet: 100, unitPriceGross: 123, taxRate: 23,
      };
      selectedPrices.push(await createCatalogPrice(selected, superadminToken, basePrice));
      const selectedContract = await createCatalogPrice(selected, superadminToken, {
        ...basePrice, customerId: selectedBuyer, unitPriceNet: 80, unitPriceGross: 98.4,
      });
      selectedPrices.push(selectedContract);

      const lookup = async (customerId: string, lookupProduct: string, orgId: string) => {
        const response = await queryBuyerPrice(request, actor.token, {
          kind: 'quote', customerId, productId: lookupProduct, currencyCode: 'USD', quantity: '1',
        }, orgId);
        expect(response.status()).toBe(200);
        return readJsonSafe<BuyerPricePayload>(response);
      };
      expect(await lookup(selectedBuyer, selectedProduct, selectedOrgId)).toEqual({
        price: { priceId: selectedContract, priceMode: 'net' },
      });
      expect(await lookup(home.companyId, home.productId, actor.homeOrgId)).toEqual({
        price: { priceId: home.contractPriceId, priceMode: 'net' },
      });
      expect(await lookup(home.companyId, home.productId, selectedOrgId)).toEqual({ price: null });
      expect(await lookup(home.companyId, selectedProduct, selectedOrgId)).toEqual({ price: null });
      expect(await lookup(home.foreignCompanyId, selectedProduct, selectedOrgId)).toEqual({ price: null });
    } finally {
      for (const id of selectedPrices) {
        await deleteEntityIfExists(selected, superadminToken, '/api/catalog/prices', id);
      }
      await deleteCatalogProductIfExists(selected, superadminToken, selectedProduct);
      await deleteEntityIfExists(selected, superadminToken, '/api/catalog/price-kinds', selectedKind);
      await deleteEntityIfExists(selected, superadminToken, '/api/customers/companies', selectedBuyer);
      await selected.dispose();
    }
  } finally {
    await actor.cleanup();
  }
}

/**
 * TC-SALES-BUYER-PRICE-001: GET /api/sales/buyer-price resolution, catalog ?ids= lookup,
 * RBAC enforcement, and organization isolation (#12375).
 */
test.describe('TC-SALES-BUYER-PRICE-001: Buyer price API resolution, RBAC, and org scoping', () => {
  test('resolves customer, person-company, tier, channel, and enforces RBAC + org boundaries', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin');
    const superadminToken = await getAuthToken(request, 'superadmin');
    const adminCtx = getTokenContext(adminToken);
    const suffix = randomUUID().slice(0, 8);

    let netKindId: string | null = null;
    let grossKindId: string | null = null;
    let productId: string | null = null;
    let variantId: string | null = null;
    let otherVariantId: string | null = null;
    let companyId: string | null = null;
    let personId: string | null = null;
    let walkInPersonId: string | null = null;
    let channelId: string | null = null;
    let foreignOrgId: string | null = null;
    let foreignCompanyId: string | null = null;
    let quoteOnlyRoleId: string | null = null;
    let quoteOnlyUserId: string | null = null;
    let noCatalogRoleId: string | null = null;
    let noCatalogUserId: string | null = null;
    const priceIds: string[] = [];

    try {
      netKindId = await createPriceKind(request, adminToken, {
        code: `qa_bp_net_${suffix}`,
        title: `QA BP Net ${suffix}`,
        displayMode: 'excluding-tax',
      });
      grossKindId = await createPriceKind(request, adminToken, {
        code: `qa_bp_gross_${suffix}`,
        title: `QA BP Gross ${suffix}`,
        displayMode: 'including-tax',
      });

      productId = await createProductFixture(request, adminToken, {
        title: `QA Buyer Price Desk ${suffix}`,
        sku: `QA-BP-DESK-${suffix}`,
      });
      variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: 'Oak',
        sku: `QA-BP-OAK-${suffix}`,
        isDefault: true,
      });
      otherVariantId = await createVariantFixture(request, adminToken, {
        productId,
        name: 'Walnut',
        sku: `QA-BP-WAL-${suffix}`,
      });

      companyId = await createCompanyFixture(request, adminToken, `QA Buyer Corp ${suffix}`);
      personId = await createPersonFixture(request, adminToken, {
        firstName: 'Dana',
        lastName: `Buyer-${suffix}`,
        displayName: `Dana Buyer ${suffix}`,
        companyEntityId: companyId,
      });
      walkInPersonId = await createPersonFixture(request, adminToken, {
        firstName: 'Sam',
        lastName: `WalkIn-${suffix}`,
        displayName: `Sam WalkIn ${suffix}`,
      });

      const channelRes = await apiRequest(request, 'POST', '/api/sales/channels', {
        token: adminToken,
        data: { name: `QA BP Web ${suffix}`, code: `qa-bp-web-${suffix}`, isActive: true },
      });
      expect(channelRes.status()).toBe(201);
      channelId = expectId((await readJsonSafe<{ id?: string }>(channelRes))?.id, 'channel id');

      // List price (gross, product-level)
      const listPriceId = await createCatalogPrice(request, adminToken, {
        productId,
        priceKindId: grossKindId,
        currencyCode: 'USD',
        minQuantity: 1,
        unitPriceGross: 123,
        unitPriceNet: 100,
        taxRate: 23,
      });
      priceIds.push(listPriceId);

      // Product-level contract price for company (net, qty >= 1)
      const contractPriceId = await createCatalogPrice(request, adminToken, {
        productId,
        priceKindId: netKindId,
        currencyCode: 'USD',
        minQuantity: 1,
        unitPriceNet: 85.5,
        unitPriceGross: 105.17,
        taxRate: 23,
        customerId: companyId,
      });
      priceIds.push(contractPriceId);

      // Contract volume tier (net, qty >= 50)
      const contractTierPriceId = await createCatalogPrice(request, adminToken, {
        productId,
        priceKindId: netKindId,
        currencyCode: 'USD',
        minQuantity: 50,
        unitPriceNet: 79,
        unitPriceGross: 97.17,
        taxRate: 23,
        customerId: companyId,
      });
      priceIds.push(contractTierPriceId);

      // Channel-specific contract price
      const channelContractPriceId = await createCatalogPrice(request, adminToken, {
        productId,
        priceKindId: netKindId,
        currencyCode: 'USD',
        minQuantity: 1,
        unitPriceNet: 70,
        unitPriceGross: 86.1,
        taxRate: 23,
        customerId: companyId,
        channelId,
      });
      priceIds.push(channelContractPriceId);

      // Sibling variant price — must NOT leak when querying `variantId`
      const siblingVariantPriceId = await createCatalogPrice(request, adminToken, {
        productId,
        variantId: otherVariantId,
        priceKindId: netKindId,
        currencyCode: 'USD',
        minQuantity: 1,
        unitPriceNet: 40,
        unitPriceGross: 49.2,
        taxRate: 23,
        customerId: companyId,
      });
      priceIds.push(siblingVariantPriceId);

      // 1. Company contract price beats list price at qty 1 and qty 49, switches to tier at qty 50
      const r1 = await queryBuyerPrice(request, adminToken, {
        kind: 'quote', customerId: companyId, currencyCode: 'USD', productId, variantId, quantity: '1',
      });
      expect(r1.status()).toBe(200);
      expect(await readJsonSafe<BuyerPricePayload>(r1)).toEqual({
        price: { priceId: contractPriceId, priceMode: 'net' },
      });

      const r49 = await queryBuyerPrice(request, adminToken, {
        kind: 'quote', customerId: companyId, currencyCode: 'USD', productId, variantId, quantity: '49',
      });
      expect(await readJsonSafe<BuyerPricePayload>(r49)).toEqual({
        price: { priceId: contractPriceId, priceMode: 'net' },
      });

      const r50 = await queryBuyerPrice(request, adminToken, {
        kind: 'quote', customerId: companyId, currencyCode: 'USD', productId, variantId, quantity: '50',
      });
      expect(await readJsonSafe<BuyerPricePayload>(r50)).toEqual({
        price: { priceId: contractTierPriceId, priceMode: 'net' },
      });

      // 2. Verify `/api/catalog/prices?ids=` returns the product-level contract row for real
      // (used by LineItemDialog when the variant-scoped price list does not include a product-level row)
      const byIdsRes = await apiRequest(
        request,
        'GET',
        `/api/catalog/prices?ids=${encodeURIComponent(contractPriceId)}&pageSize=1`,
        { token: adminToken },
      );
      expect(byIdsRes.status()).toBe(200);
      const byIdsBody = await readJsonSafe<{ items?: Array<{ id?: string; unit_price_net?: string }> }>(byIdsRes);
      expect(byIdsBody?.items?.length).toBe(1);
      expect(byIdsBody?.items?.[0]?.id).toBe(contractPriceId);

      // 3. Person linked to company inherits the company contract price
      const rPerson = await queryBuyerPrice(request, adminToken, {
        kind: 'order', customerId: personId, currencyCode: 'USD', productId, variantId, quantity: '1',
      });
      expect(rPerson.status()).toBe(200);
      expect(await readJsonSafe<BuyerPricePayload>(rPerson)).toEqual({
        price: { priceId: contractPriceId, priceMode: 'net' },
      });

      // 4. Channel-scoped contract price wins when document channel matches
      const rChannel = await queryBuyerPrice(request, adminToken, {
        kind: 'order', customerId: companyId, channelId, currencyCode: 'USD', productId, variantId, quantity: '1',
      });
      expect(await readJsonSafe<BuyerPricePayload>(rChannel)).toEqual({
        price: { priceId: channelContractPriceId, priceMode: 'net' },
      });

      // 5. Walk-in customer falls back to list price (gross display mode)
      const rWalkIn = await queryBuyerPrice(request, adminToken, {
        kind: 'quote', customerId: walkInPersonId, currencyCode: 'USD', productId, variantId, quantity: '1',
      });
      expect(await readJsonSafe<BuyerPricePayload>(rWalkIn)).toEqual({
        price: { priceId: listPriceId, priceMode: 'gross' },
      });

      // 6. Unmatched currency returns { price: null }
      const rCurrency = await queryBuyerPrice(request, adminToken, {
        kind: 'quote', customerId: companyId, currencyCode: 'GBP', productId, variantId, quantity: '1',
      });
      expect(rCurrency.status()).toBe(200);
      expect(await readJsonSafe<BuyerPricePayload>(rCurrency)).toEqual({ price: null });

      // 7. Superadmin without org cookie resolves active organization instead of failing with 400
      const rSuper = await queryBuyerPrice(request, superadminToken, {
        kind: 'quote', customerId: companyId, currencyCode: 'USD', productId, variantId, quantity: '1',
      });
      expect(rSuper.status()).toBe(200);
      expect(await readJsonSafe<BuyerPricePayload>(rSuper)).toEqual({
        price: { priceId: contractPriceId, priceMode: 'net' },
      });

      // 8. Organization isolation: a customer created in another org returns { price: null } in admin's org
      foreignOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Foreign BP Org ${suffix}`,
        tenantId: adminCtx.tenantId,
      });
      const foreignCompanyRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/companies', {
        token: superadminToken,
        selectedOrgId: foreignOrgId,
        data: { displayName: `QA Foreign Corp ${suffix}` },
      });
      expect(foreignCompanyRes.ok()).toBeTruthy();
      foreignCompanyId = expectId(
        (await readJsonSafe<{ id?: string; entityId?: string }>(foreignCompanyRes))?.id
          ?? (await readJsonSafe<{ entityId?: string }>(foreignCompanyRes))?.entityId,
        'foreign company id',
      );
      const rForeign = await queryBuyerPrice(request, adminToken, {
        kind: 'quote', customerId: foreignCompanyId, currencyCode: 'USD', productId, variantId, quantity: '1',
      });
      expect(rForeign.status()).toBe(200);
      expect(await readJsonSafe<BuyerPricePayload>(rForeign)).toEqual({ price: null });

      await verifySelectedOrganization(request, superadminToken, {
        companyId, productId, contractPriceId, foreignCompanyId,
      });

      // 9. Validation + unauthenticated checks
      const rUnauth = await queryBuyerPrice(request, null, {
        kind: 'quote', customerId: companyId, currencyCode: 'USD', productId, quantity: '1',
      });
      expect(rUnauth.status()).toBe(401);

      const rInvalid = await queryBuyerPrice(request, adminToken, {
        kind: 'quote', customerId: companyId, currencyCode: 'USD', productId, quantity: '0',
      });
      expect(rInvalid.status()).toBe(400);

      // 10. RBAC enforcement via real narrow roles:
      // 10a. Role with catalog.products.view + sales.quotes.manage succeeds on kind=quote, gets 403 on kind=order
      const password = `QaBpPass!${suffix}`;
      quoteOnlyRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa_bp_quote_only_${suffix}`,
        tenantId: adminCtx.tenantId,
      });
      await setRoleAclFeatures(request, superadminToken, {
        roleId: quoteOnlyRoleId,
        features: ['catalog.products.view', 'sales.quotes.manage'],
        organizations: [adminCtx.organizationId],
      });
      const quoteOnlyEmail = `qa-bp-quote-${suffix}@acme.com`;
      quoteOnlyUserId = await createUserFixture(request, superadminToken, {
        email: quoteOnlyEmail,
        password,
        organizationId: adminCtx.organizationId,
        roles: [quoteOnlyRoleId],
      });
      const quoteOnlyToken = await getAuthToken(request, quoteOnlyEmail, password);

      const rQuoteAllowed = await queryBuyerPrice(request, quoteOnlyToken, {
        kind: 'quote', customerId: companyId, currencyCode: 'USD', productId, variantId, quantity: '1',
      });
      expect(rQuoteAllowed.status()).toBe(200);
      expect(await readJsonSafe<BuyerPricePayload>(rQuoteAllowed)).toEqual({
        price: { priceId: contractPriceId, priceMode: 'net' },
      });

      const rOrderDenied = await queryBuyerPrice(request, quoteOnlyToken, {
        kind: 'order', customerId: companyId, currencyCode: 'USD', productId, variantId, quantity: '1',
      });
      expect(rOrderDenied.status()).toBe(403);

      // 10b. Role with sales.quotes.manage but WITHOUT catalog.products.view gets 403 from route metadata
      noCatalogRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa_bp_no_cat_${suffix}`,
        tenantId: adminCtx.tenantId,
      });
      await setRoleAclFeatures(request, superadminToken, {
        roleId: noCatalogRoleId,
        features: ['sales.quotes.manage'],
        organizations: [adminCtx.organizationId],
      });
      const noCatalogEmail = `qa-bp-nocat-${suffix}@acme.com`;
      noCatalogUserId = await createUserFixture(request, superadminToken, {
        email: noCatalogEmail,
        password,
        organizationId: adminCtx.organizationId,
        roles: [noCatalogRoleId],
      });
      const noCatalogToken = await getAuthToken(request, noCatalogEmail, password);

      const rNoCatalog = await queryBuyerPrice(request, noCatalogToken, {
        kind: 'quote', customerId: companyId, currencyCode: 'USD', productId, variantId, quantity: '1',
      });
      expect(rNoCatalog.status()).toBe(403);
    } finally {
      await deleteUserIfExists(request, superadminToken, noCatalogUserId);
      await deleteRoleIfExists(request, superadminToken, noCatalogRoleId);
      await deleteUserIfExists(request, superadminToken, quoteOnlyUserId);
      await deleteRoleIfExists(request, superadminToken, quoteOnlyRoleId);
      if (foreignCompanyId && foreignOrgId) {
        await apiRequestWithSelectedOrg(
          request,
          'DELETE',
          `/api/customers/companies?id=${encodeURIComponent(foreignCompanyId)}`,
          { token: superadminToken, selectedOrgId: foreignOrgId },
        ).catch(() => undefined);
      }
      await deleteOrganizationIfExists(request, superadminToken, foreignOrgId);
      for (const id of priceIds) {
        await deleteEntityIfExists(request, adminToken, '/api/catalog/prices', id);
      }
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/channels', channelId);
      await deletePersonIfExists(request, adminToken, walkInPersonId);
      await deletePersonIfExists(request, adminToken, personId);
      await deleteEntityIfExists(request, adminToken, '/api/customers/companies', companyId);
      await deleteCatalogProductIfExists(request, adminToken, productId);
      await deleteEntityIfExists(request, adminToken, '/api/catalog/price-kinds', grossKindId);
      await deleteEntityIfExists(request, adminToken, '/api/catalog/price-kinds', netKindId);
    }
  });
});
