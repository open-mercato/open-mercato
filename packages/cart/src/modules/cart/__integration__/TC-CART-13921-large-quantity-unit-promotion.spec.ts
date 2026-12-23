import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  CART_CURRENT_PATH,
  CART_LINES_PATH,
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

export const integrationMeta = {
  dependsOnModules: ['catalog', 'customer_accounts', 'ecommerce', 'promotions', 'sales'],
};

const PROMOTIONS_PATH = '/api/promotions';

function promotionTreePath(id: string): string {
  return `${PROMOTIONS_PATH}/${id}/tree`;
}

type PromotionFixture = { id: string; updatedAt: string; rootGroupId: string };

type CartResponseEnvelope = {
  cart: {
    lines: Array<{
      id: string;
      productId: string;
      quantity: string;
      discountTotalNet: string | null;
    }>;
    promotions: Array<{
      promotionId: string;
      scope: 'order' | 'line';
      cartLineId: string | null;
      amountNet: string | null;
      amountGross: string | null;
    }>;
  };
};

async function createActivePromotion(
  request: APIRequestContext,
  token: string,
  overrides: Record<string, unknown>,
): Promise<PromotionFixture> {
  const stamp = uniqueStamp();
  const createResponse = await apiRequest(request, 'POST', PROMOTIONS_PATH, {
    token,
    data: { name: `QA 13921 Promo ${stamp}`, order: 0, active: true, eligibleCurrencies: ['EUR'], ...overrides },
  });
  expect(createResponse.status(), `promotion create should be 201 (${await createResponse.text()})`).toBe(201);
  const id = expectId((await readJsonSafe<{ id?: string }>(createResponse))?.id, 'promotion create should return an id');

  const detailResponse = await apiRequest(request, 'GET', `${PROMOTIONS_PATH}/${id}`, { token });
  expect(detailResponse.status()).toBe(200);
  const detail = await readJsonSafe<{ updatedAt: string; ruleGroupTree: { id: string } | null }>(detailResponse);
  const rootGroupId = detail?.ruleGroupTree?.id;
  expect(typeof rootGroupId === 'string' && rootGroupId.length > 0, 'promotion must have an auto-created root rule group').toBe(true);

  return { id, updatedAt: detail!.updatedAt, rootGroupId: rootGroupId as string };
}

async function putPromotionTree(
  request: APIRequestContext,
  token: string,
  promotion: PromotionFixture,
  root: Record<string, unknown>,
): Promise<void> {
  const response = await apiRequest(request, 'PUT', promotionTreePath(promotion.id), {
    token,
    data: { updatedAt: promotion.updatedAt, root: { id: promotion.rootGroupId, operator: 'and', sortOrder: 0, children: [], ...root } },
  });
  expect(response.status(), `tree PUT should succeed (${await response.text()})`).toBe(200);
}

async function deletePromotionIfExists(request: APIRequestContext, token: string | null, id: string | null): Promise<void> {
  if (!token || !id) return;
  await apiRequest(request, 'DELETE', `${PROMOTIONS_PATH}?id=${encodeURIComponent(id)}`, { token }).catch(() => undefined);
}

/**
 * TC-CART-13921: An anonymous cart request with a huge quantity (999,999,999,999) against
 * active per-unit promotions (product_discount and buy_x_get_y < 100%) evaluates in O(lines)
 * without exhausting server memory, preserves exact discounts for normal quantities, and
 * rejects quantities past the storage ceiling with 400.
 */
test('TC-CART-13921: anonymous cart evaluates huge per-unit quantities fast and rejects over-ceiling quantities', async ({ request }) => {
  const adminToken = await getAuthToken(request, 'admin');
  const stamp = uniqueStamp();
  let store: CartStorefrontFixture | null = null;
  let unitDiscountProduct: CartProductFixture | null = null;
  let bxgyProduct: CartProductFixture | null = null;
  let unitDiscountPromoId: string | null = null;
  let bxgyPromoId: string | null = null;
  const createdCartIds: string[] = [];

  try {
    store = await createCartStorefrontFixture(request, adminToken);
    unitDiscountProduct = await createCartProductFixture(request, adminToken, {
      stamp: `${stamp}-u`,
      label: 'unit-promo',
      salesChannelId: store.salesChannelId,
      unitPriceNet: 10,
      unitPriceGross: 10,
    });
    bxgyProduct = await createCartProductFixture(request, adminToken, {
      stamp: `${stamp}-b`,
      label: 'bxgy-promo',
      salesChannelId: store.salesChannelId,
      unitPriceNet: 10,
      unitPriceGross: 10,
    });

    const unitPromo = await createActivePromotion(request, adminToken, {
      name: `QA 13921 Unit Discount ${stamp}`,
      order: 1,
    });
    unitDiscountPromoId = unitPromo.id;
    await putPromotionTree(request, adminToken, unitPromo, {
      rules: [],
      benefits: [
        {
          benefitType: 'product_discount',
          appliesTo: 'unit',
          config: {
            productId: unitDiscountProduct.productId,
            limitToCategoryId: null,
            discountType: 'percentage',
            value: '10',
            maxDiscount: null,
            maxQuantity: null,
            maxLines: null,
            quantityStep: 2,
            selector: 'cheapest',
            nthPosition: null,
            labels: { en: '10% off pairs' },
          },
        },
      ],
    });

    const bxgyPromo = await createActivePromotion(request, adminToken, {
      name: `QA 13921 BXGY Partial ${stamp}`,
      order: 2,
    });
    bxgyPromoId = bxgyPromo.id;
    await putPromotionTree(request, adminToken, bxgyPromo, {
      rules: [],
      benefits: [
        {
          benefitType: 'buy_x_get_y',
          appliesTo: 'unit',
          config: {
            triggerProductId: bxgyProduct.productId,
            triggerCategoryId: null,
            triggerQuantity: 2,
            rewardProductId: bxgyProduct.productId,
            rewardVariantId: null,
            rewardQuantity: 1,
            discountType: 'percentage',
            value: '50',
            maxApplications: 1,
            maxDiscount: null,
            maxQuantity: null,
            maxLines: null,
            quantityStep: null,
            selector: 'cheapest',
            nthPosition: null,
            labels: { en: 'Buy 2 get 1 50% off' },
          },
        },
      ],
    });

    // 1. Huge quantity (999,999,999,999) on an anonymous cart must not OOM or hang.
    const hugeCart = await createStorefrontCart(store.hostname);
    createdCartIds.push(hugeCart.cartId);

    const startedAt = Date.now();
    const hugeUnitAdd = await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
      method: 'POST',
      cartToken: hugeCart.token,
      body: { productId: unitDiscountProduct.productId, quantity: '999999999999' },
    });
    expect(hugeUnitAdd.status, hugeUnitAdd.text).toBe(201);

    const hugeBxgyAdd = await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
      method: 'POST',
      cartToken: hugeCart.token,
      body: { productId: bxgyProduct.productId, quantity: '999999999999' },
    });
    expect(hugeBxgyAdd.status, hugeBxgyAdd.text).toBe(201);
    expect(Date.now() - startedAt).toBeLessThan(15_000);

    const hugeCartView = await cartStorefrontRequest(store.hostname, CART_CURRENT_PATH, {
      method: 'GET',
      cartToken: hugeCart.token,
    });
    expect(hugeCartView.status, hugeCartView.text).toBe(200);
    const hugeBody = hugeCartView.body as CartResponseEnvelope;
    const hugeUnitPromoEntry = hugeBody.cart.promotions.find((p) => p.promotionId === unitDiscountPromoId);
    expect(hugeUnitPromoEntry).toMatchObject({ scope: 'line', amountNet: '-999999999998.00' });
    const hugeBxgyPromoEntry = hugeBody.cart.promotions.find((p) => p.promotionId === bxgyPromoId);
    expect(hugeBxgyPromoEntry).toMatchObject({ scope: 'line', amountNet: '-5.00' });

    // 2. Normal quantities continue to receive exact expected per-unit discounts.
    const normalCart = await createStorefrontCart(store.hostname);
    createdCartIds.push(normalCart.cartId);

    const normalUnitAdd = await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
      method: 'POST',
      cartToken: normalCart.token,
      body: { productId: unitDiscountProduct.productId, quantity: '3' },
    });
    expect(normalUnitAdd.status, normalUnitAdd.text).toBe(201);

    const normalBxgyAdd = await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
      method: 'POST',
      cartToken: normalCart.token,
      body: { productId: bxgyProduct.productId, quantity: '3' },
    });
    expect(normalBxgyAdd.status, normalBxgyAdd.text).toBe(201);

    const normalBody = normalBxgyAdd.body as CartResponseEnvelope;
    expect(normalBody.cart.promotions.find((p) => p.promotionId === unitDiscountPromoId)).toMatchObject({
      scope: 'line',
      amountNet: '-2.00',
    });
    expect(normalBody.cart.promotions.find((p) => p.promotionId === bxgyPromoId)).toMatchObject({
      scope: 'line',
      amountNet: '-5.00',
    });

    // 3. Quantity above the storage ceiling is rejected with 400.
    const overCeiling = await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
      method: 'POST',
      cartToken: normalCart.token,
      body: { productId: unitDiscountProduct.productId, quantity: '1000000000000' },
    });
    expect(overCeiling.status, overCeiling.text).toBe(400);
    expect(overCeiling.body).toMatchObject({ issues: [expect.objectContaining({ path: ['quantity'] })] });
  } finally {
    for (const cartId of createdCartIds) {
      await deleteCartRowIfExists(cartId);
    }
    await deletePromotionIfExists(request, adminToken, unitDiscountPromoId);
    await deletePromotionIfExists(request, adminToken, bxgyPromoId);
    await cleanupCartProductFixture(request, adminToken, unitDiscountProduct);
    await cleanupCartProductFixture(request, adminToken, bxgyProduct);
    await cleanupCartStorefrontFixture(request, adminToken, store);
  }
});
