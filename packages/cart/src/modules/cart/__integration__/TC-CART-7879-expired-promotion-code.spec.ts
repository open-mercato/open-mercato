import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  CART_CURRENT_PATH,
  CART_LINES_PATH,
  CART_PROMOTIONS_PATH,
  cartStorefrontRequest,
  cleanupCartProductFixture,
  cleanupCartStorefrontFixture,
  createCartProductFixture,
  createCartStorefrontFixture,
  createStorefrontCart,
  deleteCartRowIfExists,
  uniqueStamp,
  type CartProductFixture,
  type CartStorefrontFixture,
} from './helpers';

/**
 * TC-CART-7879: Expired and not-yet-started promotion codes are refused at entry time (#7879).
 *
 * Verifies that `POST /api/cart/current/promotions` rejects codes whose linked active promotion
 * is outside its `startsAt`/`endsAt` schedule window with `409 code_reservation_unavailable`,
 * leaving `cart.promotions` empty and totals unchanged, while a live in-window promotion code
 * still applies cleanly.
 */

const PROMOTIONS_PATH = '/api/promotions';
const CODES_PATH = '/api/promotions/codes';

type PromotionFixture = { id: string; updatedAt: string; rootGroupId: string };
type CodeFixture = { id: string; code: string };

async function createPromotion(
  request: APIRequestContext,
  token: string,
  overrides: Record<string, unknown>,
): Promise<PromotionFixture> {
  const stamp = uniqueStamp();
  const createResponse = await apiRequest(request, 'POST', PROMOTIONS_PATH, {
    token,
    data: { name: `QA 7879 Promo ${stamp}`, order: 0, active: true, eligibleCurrencies: ['EUR'], ...overrides },
  });
  expect(createResponse.status(), `promotion create should be 201 (${await createResponse.text()})`).toBe(201);
  const id = expectId((await readJsonSafe<{ id?: string }>(createResponse))?.id, 'promotion id');

  const detailResponse = await apiRequest(request, 'GET', `${PROMOTIONS_PATH}/${id}`, { token });
  expect(detailResponse.status()).toBe(200);
  const detail = await readJsonSafe<{ updatedAt: string; ruleGroupTree: { id: string } | null }>(detailResponse);
  const rootGroupId = detail?.ruleGroupTree?.id;
  expect(typeof rootGroupId === 'string' && rootGroupId.length > 0).toBe(true);
  return { id, updatedAt: detail!.updatedAt, rootGroupId: rootGroupId as string };
}

async function attachCodeDiscountTree(
  request: APIRequestContext,
  token: string,
  promotion: PromotionFixture,
  codeId: string,
): Promise<void> {
  const response = await apiRequest(request, 'PUT', `${PROMOTIONS_PATH}/${promotion.id}/tree`, {
    token,
    data: {
      updatedAt: promotion.updatedAt,
      root: {
        id: promotion.rootGroupId,
        operator: 'and',
        sortOrder: 0,
        children: [],
        rules: [{ ruleType: 'code', config: { codeId } }],
        benefits: [
          {
            benefitType: 'cart_discount',
            appliesTo: 'order',
            config: { discountType: 'percentage', value: '10', maxDiscount: null, labels: { en: '10% off' } },
          },
        ],
      },
    },
  });
  expect(response.status(), `tree PUT should be 200 (${await response.text()})`).toBe(200);
}

async function createStaticCode(request: APIRequestContext, token: string, prefix: string): Promise<CodeFixture> {
  const stamp = uniqueStamp();
  const code = `${prefix}-${stamp}`.toUpperCase();
  const response = await apiRequest(request, 'POST', CODES_PATH, {
    token,
    data: { name: `QA 7879 Code ${prefix} ${stamp}`, type: 'static', code, usage: 'unlimited', active: true },
  });
  expect(response.status(), `code create should be 201 (${await response.text()})`).toBe(201);
  const id = expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'code id');
  return { id, code };
}

async function deleteIfExists(request: APIRequestContext, token: string | null, path: string, id: string | null): Promise<void> {
  if (!token || !id) return;
  await apiRequest(request, 'DELETE', `${path}?id=${encodeURIComponent(id)}`, { token }).catch(() => undefined);
}

test.describe('TC-CART-7879: expired and future promotion codes are refused at entry time', () => {
  test('refuses expired and not-yet-started codes with 409 and accepts an in-window code', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin');
    const stamp = uniqueStamp();
    let store: CartStorefrontFixture | null = null;
    let product: CartProductFixture | null = null;
    let cartId: string | null = null;
    const promotionIds: string[] = [];
    const codeIds: string[] = [];

    try {
      store = await createCartStorefrontFixture(request, adminToken, {});
      product = await createCartProductFixture(request, adminToken, {
        stamp,
        label: 'exp-promo',
        salesChannelId: store.salesChannelId,
        grossPrice: { unitPriceGross: 20, taxRate: 23 },
      });

      const expiredCode = await createStaticCode(request, adminToken, 'HEXP');
      codeIds.push(expiredCode.id);
      const expiredPromo = await createPromotion(request, adminToken, {
        name: `QA 7879 Expired ${stamp}`,
        startsAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
        endsAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      });
      promotionIds.push(expiredPromo.id);
      await attachCodeDiscountTree(request, adminToken, expiredPromo, expiredCode.id);

      const futureCode = await createStaticCode(request, adminToken, 'HFUT');
      codeIds.push(futureCode.id);
      const futurePromo = await createPromotion(request, adminToken, {
        name: `QA 7879 Future ${stamp}`,
        startsAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        endsAt: new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString(),
      });
      promotionIds.push(futurePromo.id);
      await attachCodeDiscountTree(request, adminToken, futurePromo, futureCode.id);

      const liveCode = await createStaticCode(request, adminToken, 'HLIVE');
      codeIds.push(liveCode.id);
      const livePromo = await createPromotion(request, adminToken, {
        name: `QA 7879 Live ${stamp}`,
        startsAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        endsAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      });
      promotionIds.push(livePromo.id);
      await attachCodeDiscountTree(request, adminToken, livePromo, liveCode.id);

      const cart = await createStorefrontCart(store.hostname);
      cartId = cart.cartId;
      const addLine = await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
        method: 'POST',
        cartToken: cart.token,
        body: { productId: product.productId, quantity: '2' },
      });
      expect(addLine.status, addLine.text).toBe(201);

      const expiredResponse = await cartStorefrontRequest(store.hostname, CART_PROMOTIONS_PATH, {
        method: 'POST',
        cartToken: cart.token,
        body: { codeString: expiredCode.code },
      });
      expect(expiredResponse.status, expiredResponse.text).toBe(409);
      expect((expiredResponse.body as { code?: string })?.code).toBe('code_reservation_unavailable');

      const futureResponse = await cartStorefrontRequest(store.hostname, CART_PROMOTIONS_PATH, {
        method: 'POST',
        cartToken: cart.token,
        body: { codeString: futureCode.code },
      });
      expect(futureResponse.status, futureResponse.text).toBe(409);
      expect((futureResponse.body as { code?: string })?.code).toBe('code_reservation_unavailable');

      const cartAfterRefusals = await cartStorefrontRequest(store.hostname, CART_CURRENT_PATH, {
        method: 'GET',
        cartToken: cart.token,
      });
      expect(cartAfterRefusals.status, cartAfterRefusals.text).toBe(200);
      const cartBody = cartAfterRefusals.body as {
        cart: { promotions: unknown[]; totals: { grandTotalGrossAmount: number } };
      };
      expect(cartBody.cart.promotions).toEqual([]);
      expect(cartBody.cart.totals.grandTotalGrossAmount).toBe(40);

      // Positive control: live in-window code succeeds and discounts the cart.
      const liveResponse = await cartStorefrontRequest(store.hostname, CART_PROMOTIONS_PATH, {
        method: 'POST',
        cartToken: cart.token,
        body: { codeString: liveCode.code },
      });
      expect(liveResponse.status, liveResponse.text).toBe(200);
      const liveBody = liveResponse.body as {
        cart: { promotions: Array<{ promotionId: string; code: string | null }>; totals: { grandTotalGrossAmount: number } };
      };
      expect(liveBody.cart.promotions.some((entry) => entry.promotionId === livePromo.id && entry.code === liveCode.code)).toBe(true);
      expect(liveBody.cart.totals.grandTotalGrossAmount).toBe(36);
    } finally {
      if (cartId) await deleteCartRowIfExists(cartId);
      for (const id of promotionIds) await deleteIfExists(request, adminToken, PROMOTIONS_PATH, id);
      for (const id of codeIds) await deleteIfExists(request, adminToken, CODES_PATH, id);
      await cleanupCartProductFixture(request, adminToken, product);
      await cleanupCartStorefrontFixture(request, adminToken, store);
    }
  });
});
