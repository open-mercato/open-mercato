import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  OMNIBUS_ACTOR_PASSWORD,
  PRICES_PATH,
  PRICE_KINDS_PATH,
  PRODUCTS_PATH,
  cleanupOmnibusTenantActor,
  createOmnibusProductFixture,
  createOmnibusTenantActor,
  createPriceFixture,
  createSalesChannelFixture,
  deleteEntityIfExists,
  deleteSalesChannelIfExists,
  fetchOmnibusPreview,
  fetchPriceHistory,
  insertPriceHistoryRows,
  patchOmnibusConfig,
  readPriceKindCode,
  runOmnibusBackfillCli,
  uniqueStamp,
  type OmnibusBlock,
  type OmnibusTenantActor,
} from './omnibusHelpers';

export const integrationMeta = { dependsOnModules: ['sales'] };

const VARIANTS_PATH = '/api/catalog/variants';
const ACTOR_FEATURES = ['catalog.*', 'sales.*'];
const DAY_MS = 24 * 60 * 60 * 1000;

type ProductListItem = {
  id: string;
  pricing?: { unit_price_gross?: string | null; price_kind_id?: string | null } | null;
  omnibus?: OmnibusBlock;
};
type ProductListBody = { items?: ProductListItem[] };

/**
 * TC-CAT-OMNI-008: bulk and customer-scoped prices do not hide or corrupt the public Omnibus
 * reference price on the product list, Omnibus preview, or variant edit page (#6418), and
 * promotional-kind overlays do not hijack a configured non-promotion presented kind (#6417/#6418).
 *
 * Note on schema uniqueness: `catalog_product_variant_prices_unique` enforces uniqueness on
 * `(variant_id, organization_id, tenant_id, currency_code, price_kind_id, min_quantity)` when
 * `variant_id` is non-null. Product-level rows (`variant_id IS NULL`) allow coexisting public and
 * customer-scoped `minQuantity: 1` prices, while variant-level rows hold coexisting `minQuantity: 1`
 * and `minQuantity: 10` rows (or a lone customer-scoped row).
 */
test.describe('TC-CAT-OMNI-008: public Omnibus price selection alongside bulk and customer rules', () => {
  test.describe.configure({ timeout: 240_000 });

  test('product list and preview keep the public promotion while preserving bulk and customer pricing', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin');
    const stamp = uniqueStamp();
    let actor: OmnibusTenantActor | null = null;
    let channelId: string | null = null;
    let bulkProductId: string | null = null;
    let customerProductId: string | null = null;
    let overlayProductId: string | null = null;
    let variantId: string | null = null;
    let regularKindId: string | null = null;
    let promoKindId: string | null = null;
    const priceIds: string[] = [];
    try {
      actor = await createOmnibusTenantActor(request, superadminToken, stamp, ACTOR_FEATURES);
      const token = actor.token;
      channelId = await createSalesChannelFixture(request, token, stamp);

      const regularKindRes = await apiRequest(request, 'POST', PRICE_KINDS_PATH, {
        token,
        data: {
          code: `qa_omni_reg_${stamp}`.replace(/-/g, '_'),
          title: `QA OMNI Regular ${stamp}`,
          currencyCode: 'EUR',
          displayMode: 'including-tax',
        },
      });
      expect(regularKindRes.status(), await regularKindRes.text()).toBe(201);
      regularKindId = expectId((await readJsonSafe<{ id?: string }>(regularKindRes))?.id, 'regular price kind');

      const promoKindRes = await apiRequest(request, 'POST', PRICE_KINDS_PATH, {
        token,
        data: {
          code: `qa_omni_promo_${stamp}`.replace(/-/g, '_'),
          title: `QA OMNI Promo ${stamp}`,
          currencyCode: 'EUR',
          displayMode: 'including-tax',
          isPromotion: true,
        },
      });
      expect(promoKindRes.status(), await promoKindRes.text()).toBe(201);
      promoKindId = expectId((await readJsonSafe<{ id?: string }>(promoKindRes))?.id, 'promo price kind');

      // 1) Variant with public 248 -> 199 (announced) + bulk 150 (10+ units).
      bulkProductId = await createOmnibusProductFixture(request, token, `${stamp}-bulk`);
      const variantRes = await apiRequest(request, 'POST', VARIANTS_PATH, {
        token,
        data: { productId: bulkProductId, name: `QA OMNI Variant ${stamp}`, sku: `QA-OMNI-V-${stamp}` },
      });
      expect(variantRes.status(), await variantRes.text()).toBe(201);
      variantId = expectId((await readJsonSafe<{ id?: string }>(variantRes))?.id, 'variant');

      const publicVariantPriceId = await createPriceFixture(request, token, {
        productId: bulkProductId,
        variantId,
        priceKindId: regularKindId,
        currencyCode: 'EUR',
        unitPriceNet: 248,
        unitPriceGross: 248,
        taxRate: 0,
      });
      priceIds.push(publicVariantPriceId);

      const now = Date.now();
      const regularKindCode = await readPriceKindCode(regularKindId);
      await insertPriceHistoryRows([{
        tenantId: actor.tenantId,
        organizationId: actor.organizationId,
        priceId: publicVariantPriceId,
        productId: bulkProductId,
        variantId,
        channelId: null,
        priceKindId: regularKindId,
        priceKindCode: regularKindCode,
        currencyCode: 'EUR',
        unitPriceNet: '248.0000',
        unitPriceGross: '248.0000',
        taxRate: '0.0000',
        recordedAt: new Date(now - 40 * DAY_MS),
        changeType: 'create',
      }]);

      const bulkPriceRes = await apiRequest(request, 'POST', PRICES_PATH, {
        token,
        data: {
          productId: bulkProductId,
          variantId,
          priceKindId: regularKindId,
          currencyCode: 'EUR',
          minQuantity: 10,
          unitPriceNet: 150,
          unitPriceGross: 150,
          taxRate: 0,
        },
      });
      expect(bulkPriceRes.status(), await bulkPriceRes.text()).toBe(201);
      const bulkPriceId = expectId((await readJsonSafe<{ id?: string }>(bulkPriceRes))?.id, 'bulk price');
      priceIds.push(bulkPriceId);

      const promotionStartsAt = new Date(now - 5 * 60 * 1000).toISOString();
      const lowerVariantRes = await apiRequest(request, 'PUT', PRICES_PATH, {
        token,
        data: {
          id: publicVariantPriceId,
          productId: bulkProductId,
          variantId,
          priceKindId: regularKindId,
          currencyCode: 'EUR',
          unitPriceNet: 199,
          unitPriceGross: 199,
          taxRate: 0,
          startsAt: promotionStartsAt,
        },
      });
      expect(lowerVariantRes.status(), await lowerVariantRes.text()).toBe(200);

      // 2) Product with public 248 -> 199 (announced) + customer-specific 140 (same priceKind, variant_id NULL).
      customerProductId = await createOmnibusProductFixture(request, token, `${stamp}-cust`);
      const publicCustomerProductPriceId = await createPriceFixture(request, token, {
        productId: customerProductId,
        priceKindId: regularKindId,
        currencyCode: 'EUR',
        unitPriceNet: 248,
        unitPriceGross: 248,
        taxRate: 0,
      });
      priceIds.push(publicCustomerProductPriceId);
      await insertPriceHistoryRows([{
        tenantId: actor.tenantId,
        organizationId: actor.organizationId,
        priceId: publicCustomerProductPriceId,
        productId: customerProductId,
        channelId: null,
        priceKindId: regularKindId,
        priceKindCode: regularKindCode,
        currencyCode: 'EUR',
        unitPriceNet: '248.0000',
        unitPriceGross: '248.0000',
        taxRate: '0.0000',
        recordedAt: new Date(now - 40 * DAY_MS),
        changeType: 'create',
      }]);

      const customerId = randomUUID();
      const customerPriceRes = await apiRequest(request, 'POST', PRICES_PATH, {
        token,
        data: {
          productId: customerProductId,
          priceKindId: regularKindId,
          currencyCode: 'EUR',
          customerId,
          unitPriceNet: 140,
          unitPriceGross: 140,
          taxRate: 0,
        },
      });
      expect(customerPriceRes.status(), await customerPriceRes.text()).toBe(201);
      const customerPriceId = expectId((await readJsonSafe<{ id?: string }>(customerPriceRes))?.id, 'customer price');
      priceIds.push(customerPriceId);

      const lowerCustomerProductRes = await apiRequest(request, 'PUT', PRICES_PATH, {
        token,
        data: {
          id: publicCustomerProductPriceId,
          productId: customerProductId,
          priceKindId: regularKindId,
          currencyCode: 'EUR',
          unitPriceNet: 199,
          unitPriceGross: 199,
          taxRate: 0,
          startsAt: promotionStartsAt,
        },
      });
      expect(lowerCustomerProductRes.status(), await lowerCustomerProductRes.text()).toBe(200);

      // 3) Second product checks #6417/#6418: unannounced Regular stays unannounced when a Promo-kind overlay exists.
      overlayProductId = await createOmnibusProductFixture(request, token, `${stamp}-overlay`);
      const overlayRegularId = await createPriceFixture(request, token, {
        productId: overlayProductId,
        priceKindId: regularKindId,
        currencyCode: 'EUR',
        unitPriceNet: 200,
        unitPriceGross: 200,
        taxRate: 0,
      });
      priceIds.push(overlayRegularId);
      await insertPriceHistoryRows([{
        tenantId: actor.tenantId,
        organizationId: actor.organizationId,
        priceId: overlayRegularId,
        productId: overlayProductId,
        channelId: null,
        priceKindId: regularKindId,
        priceKindCode: regularKindCode,
        currencyCode: 'EUR',
        unitPriceNet: '200.0000',
        unitPriceGross: '200.0000',
        taxRate: '0.0000',
        recordedAt: new Date(now - 40 * DAY_MS),
        changeType: 'create',
      }]);
      const overlayPromoId = await createPriceFixture(request, token, {
        productId: overlayProductId,
        priceKindId: promoKindId,
        currencyCode: 'EUR',
        unitPriceNet: 138,
        unitPriceGross: 138,
        taxRate: 0,
        startsAt: promotionStartsAt,
      });
      priceIds.push(overlayPromoId);

      // Bulk and customer prices must not enter public price history.
      const bulkHistory = await fetchPriceHistory(request, token, { productId: bulkProductId, includeTotal: 'true' });
      expect(bulkHistory.status).toBe(200);
      expect(bulkHistory.body?.items?.some((item) => item.priceId === bulkPriceId)).toBe(false);
      const customerHistory = await fetchPriceHistory(request, token, { productId: customerProductId, includeTotal: 'true' });
      expect(customerHistory.status).toBe(200);
      expect(customerHistory.body?.items?.some((item) => item.priceId === customerPriceId)).toBe(false);

      expect(runOmnibusBackfillCli({ tenantId: actor.tenantId, channelId })).toContain('[omnibus:backfill] Complete');
      const enabled = await patchOmnibusConfig(request, token, {
        enabled: true,
        enabledCountryCodes: ['PL'],
        lookbackDays: 30,
        noChannelMode: 'best_effort',
        defaultPresentedPriceKindId: regularKindId,
        channels: { [channelId]: { presentedPriceKindId: regularKindId, countryCode: 'PL' } },
      });
      expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);

      const variantPreview = await fetchOmnibusPreview(request, token, {
        variantId,
        priceKindId: regularKindId,
        currencyCode: 'EUR',
      });
      expect(variantPreview.status, variantPreview.text).toBe(200);
      expect(variantPreview.body).toMatchObject({
        presentedPriceKindId: regularKindId,
        lowestPriceGross: '248.0000',
        applicable: true,
        applicabilityReason: 'announced_promotion',
        promotionAnchorAt: promotionStartsAt,
      });

      const customerPreview = await fetchOmnibusPreview(request, token, {
        productId: customerProductId,
        priceKindId: regularKindId,
        currencyCode: 'EUR',
      });
      expect(customerPreview.status, customerPreview.text).toBe(200);
      expect(customerPreview.body).toMatchObject({
        presentedPriceKindId: regularKindId,
        lowestPriceGross: '248.0000',
        applicable: true,
        applicabilityReason: 'announced_promotion',
        promotionAnchorAt: promotionStartsAt,
      });

      const bulkList = await apiRequest(
        request,
        'GET',
        `${PRODUCTS_PATH}?id=${bulkProductId}&channelId=${channelId}&quantity=10&pageSize=10`,
        { token },
      );
      expect(bulkList.status(), await bulkList.text()).toBe(200);
      const bulkItem = (await readJsonSafe<ProductListBody>(bulkList))?.items?.find((item) => item.id === bulkProductId);
      expect(bulkItem?.pricing?.unit_price_gross).toBe('150');
      expect(bulkItem?.omnibus).toMatchObject({
        presentedPriceKindId: regularKindId,
        lowestPriceGross: '248.0000',
        applicable: true,
        applicabilityReason: 'announced_promotion',
        promotionAnchorAt: promotionStartsAt,
      });

      const customerList = await apiRequest(
        request,
        'GET',
        `${PRODUCTS_PATH}?id=${customerProductId}&channelId=${channelId}&customerId=${customerId}&pageSize=10`,
        { token },
      );
      expect(customerList.status(), await customerList.text()).toBe(200);
      const customerItem = (await readJsonSafe<ProductListBody>(customerList))?.items?.find((item) => item.id === customerProductId);
      expect(customerItem?.pricing?.unit_price_gross).toBe('140');
      expect(customerItem?.omnibus).toMatchObject({
        presentedPriceKindId: regularKindId,
        lowestPriceGross: '248.0000',
        applicable: true,
        applicabilityReason: 'announced_promotion',
        promotionAnchorAt: promotionStartsAt,
      });

      const overlayList = await apiRequest(
        request,
        'GET',
        `${PRODUCTS_PATH}?id=${overlayProductId}&channelId=${channelId}&pageSize=10`,
        { token },
      );
      expect(overlayList.status(), await overlayList.text()).toBe(200);
      const overlayItem = (await readJsonSafe<ProductListBody>(overlayList))?.items?.find((item) => item.id === overlayProductId);
      expect(overlayItem?.pricing?.unit_price_gross).toBe('138');
      expect(overlayItem?.omnibus).toMatchObject({
        presentedPriceKindId: regularKindId,
        lowestPriceGross: '200.0000',
        applicable: false,
        applicabilityReason: 'not_announced',
      });
    } finally {
      if (actor) {
        for (const id of priceIds) await deleteEntityIfExists(request, actor.token, PRICES_PATH, id);
        await deleteEntityIfExists(request, actor.token, VARIANTS_PATH, variantId);
        await deleteEntityIfExists(request, actor.token, PRODUCTS_PATH, bulkProductId);
        await deleteEntityIfExists(request, actor.token, PRODUCTS_PATH, customerProductId);
        await deleteEntityIfExists(request, actor.token, PRODUCTS_PATH, overlayProductId);
        await deleteEntityIfExists(request, actor.token, PRICE_KINDS_PATH, regularKindId);
        await deleteEntityIfExists(request, actor.token, PRICE_KINDS_PATH, promoKindId);
        await deleteSalesChannelIfExists(request, actor.token, channelId);
      }
      await cleanupOmnibusTenantActor(request, superadminToken, actor);
    }
  });

  test('variant edit page displays the public promotion and hides bulk or customer-only prices', async ({ page, request, baseURL }) => {
    const superadminToken = await getAuthToken(request, 'superadmin');
    const stamp = uniqueStamp();
    let actor: OmnibusTenantActor | null = null;
    let channelId: string | null = null;
    let productId: string | null = null;
    let variantId: string | null = null;
    let customerOnlyVariantId: string | null = null;
    let regularKindId: string | null = null;
    const priceIds: string[] = [];
    try {
      actor = await createOmnibusTenantActor(request, superadminToken, stamp, ACTOR_FEATURES);
      const token = actor.token;
      channelId = await createSalesChannelFixture(request, token, stamp);
      const regularKindRes = await apiRequest(request, 'POST', PRICE_KINDS_PATH, {
        token,
        data: {
          code: `qa_omni_ui_reg_${stamp}`.replace(/-/g, '_'),
          title: `Regular UI ${stamp}`,
          currencyCode: 'EUR',
          displayMode: 'including-tax',
        },
      });
      expect(regularKindRes.status(), await regularKindRes.text()).toBe(201);
      regularKindId = expectId((await readJsonSafe<{ id?: string }>(regularKindRes))?.id, 'regular price kind');

      productId = await createOmnibusProductFixture(request, token, stamp);
      const variantRes = await apiRequest(request, 'POST', VARIANTS_PATH, {
        token,
        data: { productId, name: `QA UI Variant ${stamp}`, sku: `QA-OMNI-UIV-${stamp}` },
      });
      expect(variantRes.status(), await variantRes.text()).toBe(201);
      variantId = expectId((await readJsonSafe<{ id?: string }>(variantRes))?.id, 'variant');

      const publicPriceId = await createPriceFixture(request, token, {
        productId,
        variantId,
        priceKindId: regularKindId,
        currencyCode: 'EUR',
        unitPriceNet: 248,
        unitPriceGross: 248,
        taxRate: 0,
      });
      priceIds.push(publicPriceId);
      await insertPriceHistoryRows([{
        tenantId: actor.tenantId,
        organizationId: actor.organizationId,
        priceId: publicPriceId,
        productId,
        variantId,
        channelId: null,
        priceKindId: regularKindId,
        priceKindCode: await readPriceKindCode(regularKindId),
        currencyCode: 'EUR',
        unitPriceNet: '248.0000',
        unitPriceGross: '248.0000',
        taxRate: '0.0000',
        recordedAt: new Date(Date.now() - 40 * DAY_MS),
        changeType: 'create',
      }]);

      const bulkPriceRes = await apiRequest(request, 'POST', PRICES_PATH, {
        token,
        data: {
          productId,
          variantId,
          priceKindId: regularKindId,
          currencyCode: 'EUR',
          minQuantity: 10,
          unitPriceNet: 150,
          unitPriceGross: 150,
          taxRate: 0,
        },
      });
      expect(bulkPriceRes.status(), await bulkPriceRes.text()).toBe(201);
      priceIds.push(expectId((await readJsonSafe<{ id?: string }>(bulkPriceRes))?.id, 'bulk price'));

      const lowerRes = await apiRequest(request, 'PUT', PRICES_PATH, {
        token,
        data: {
          id: publicPriceId,
          productId,
          variantId,
          priceKindId: regularKindId,
          currencyCode: 'EUR',
          unitPriceNet: 199,
          unitPriceGross: 199,
          taxRate: 0,
          startsAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
        },
      });
      expect(lowerRes.status(), await lowerRes.text()).toBe(200);

      // Variant with only a customer-scoped price must not expose that row in the base price input.
      const customerVariantRes = await apiRequest(request, 'POST', VARIANTS_PATH, {
        token,
        data: { productId, name: `QA UI Customer Variant ${stamp}`, sku: `QA-OMNI-UICV-${stamp}` },
      });
      expect(customerVariantRes.status(), await customerVariantRes.text()).toBe(201);
      customerOnlyVariantId = expectId((await readJsonSafe<{ id?: string }>(customerVariantRes))?.id, 'customer-only variant');
      const customerPriceRes = await apiRequest(request, 'POST', PRICES_PATH, {
        token,
        data: {
          productId,
          variantId: customerOnlyVariantId,
          priceKindId: regularKindId,
          currencyCode: 'EUR',
          customerId: randomUUID(),
          unitPriceNet: 140,
          unitPriceGross: 140,
          taxRate: 0,
        },
      });
      expect(customerPriceRes.status(), await customerPriceRes.text()).toBe(201);
      priceIds.push(expectId((await readJsonSafe<{ id?: string }>(customerPriceRes))?.id, 'customer price'));

      expect(runOmnibusBackfillCli({ tenantId: actor.tenantId, channelId })).toContain('[omnibus:backfill] Complete');
      const enabled = await patchOmnibusConfig(request, token, {
        enabled: true,
        enabledCountryCodes: ['PL'],
        lookbackDays: 30,
        noChannelMode: 'best_effort',
        defaultPresentedPriceKindId: regularKindId,
        channels: { [channelId]: { presentedPriceKindId: regularKindId, countryCode: 'PL' } },
      });
      expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);

      const login = await page.request.post('/api/auth/login', {
        form: { email: actor.email, password: OMNIBUS_ACTOR_PASSWORD },
      });
      expect(login.ok()).toBe(true);
      await page.context().addCookies([
        { name: 'om_selected_tenant', value: actor.tenantId, url: baseURL! },
        { name: 'om_selected_org', value: actor.organizationId, url: baseURL! },
        { name: 'locale', value: 'pl', url: baseURL! },
        { name: 'om_demo_notice_ack', value: 'ack', url: baseURL! },
        { name: 'om_cookie_notice_ack', value: 'ack', url: baseURL! },
        { name: 'om_feedback_suppress', value: '1', url: baseURL! },
      ]);

      await page.goto(`/backend/catalog/products/${productId}/variants/${variantId}`);
      await expect(page.getByLabel(`Regular UI ${stamp}`)).toHaveValue('199,00');
      const omnibusRow = page.getByTestId('catalog-price-omnibus-row');
      await expect(omnibusRow).toBeVisible();
      await expect(page.getByTestId('catalog-price-omnibus-reference')).toContainText('248');
      await expect(omnibusRow).not.toContainText('Brak ogłoszonej obniżki');
      await expect(omnibusRow).not.toContainText('150');

      await page.goto(`/backend/catalog/products/${productId}/variants/${customerOnlyVariantId}`);
      await expect(page.getByLabel(`Regular UI ${stamp}`)).toHaveValue('');
      await expect(page.getByTestId('catalog-price-omnibus-row')).toHaveCount(0);
    } finally {
      if (actor) {
        for (const id of priceIds) await deleteEntityIfExists(request, actor.token, PRICES_PATH, id);
        await deleteEntityIfExists(request, actor.token, VARIANTS_PATH, variantId);
        await deleteEntityIfExists(request, actor.token, VARIANTS_PATH, customerOnlyVariantId);
        await deleteEntityIfExists(request, actor.token, PRODUCTS_PATH, productId);
        await deleteEntityIfExists(request, actor.token, PRICE_KINDS_PATH, regularKindId);
        await deleteSalesChannelIfExists(request, actor.token, channelId);
      }
      await cleanupOmnibusTenantActor(request, superadminToken, actor);
    }
  });
});
