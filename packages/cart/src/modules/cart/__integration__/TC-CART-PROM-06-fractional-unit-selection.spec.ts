import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  CART_CURRENT_PATH,
  CART_LINES_PATH,
  cartLinePath,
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

type CartLineView = {
  id: string;
  productId: string;
  quantity: string;
  discountTotalNet: string | null;
};

type CartTotalsView = {
  subtotalNetAmount: number;
  subtotalGrossAmount: number;
  discountTotalAmount: number;
  grandTotalNetAmount: number;
  grandTotalGrossAmount: number;
};

type CartCurrentView = {
  cart: {
    lines: CartLineView[];
    totals: CartTotalsView;
    promotions: Array<{
      promotionId: string;
      scope: 'order' | 'line';
      cartLineId: string | null;
      amountNet: string | null;
      amountGross: string | null;
    }>;
  };
};

type PersistedPromotionApplicationRow = {
  id: string;
  promotionId: string;
  scope: 'order' | 'line';
  cartLineId: string | null;
  amountNet: string | null;
  amountGross: string | null;
  effect: {
    type?: string;
    appliesTo?: string;
    appliedQuantity?: number;
    lineQuantity?: number;
    amountNet?: string;
    amountGross?: string;
  } | null;
};

async function createActivePromotion(
  request: APIRequestContext,
  token: string,
  overrides: Record<string, unknown>,
): Promise<PromotionFixture> {
  const stamp = uniqueStamp();
  const createResponse = await apiRequest(request, 'POST', PROMOTIONS_PATH, {
    token,
    data: { name: `QA Fractional Promo ${stamp}`, order: 0, active: true, eligibleCurrencies: ['EUR'], ...overrides },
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

async function allowSubUnitCatalogPrice(priceId: string): Promise<void> {
  // `POST /api/catalog/prices` validates `minQuantity` as an integer >= 1, while
  // `catalog/lib/pricing.ts` skips the floor check when `minQuantity` is 0. Setting
  // `min_quantity = 0` on the fixture price row lets storefront cart routes exercise
  // sub-unit fractional quantities (`0.5`) end to end.
  await withClient(async (client) => {
    await client.query(`update catalog_product_variant_prices set min_quantity = 0, updated_at = now() where id = $1`, [priceId]);
  });
}

async function readPromotionApplicationsForCart(
  cartId: string,
  promotionId: string,
): Promise<PersistedPromotionApplicationRow[]> {
  return withClient(async (client) => {
    const result = await client.query<PersistedPromotionApplicationRow>(
      `select id, promotion_id as "promotionId", scope, cart_line_id as "cartLineId",
              amount_net as "amountNet", amount_gross as "amountGross", effect
         from cart_promotion_applications
        where cart_id = $1 and promotion_id = $2`,
      [cartId, promotionId],
    );
    return (result as unknown as { rows: PersistedPromotionApplicationRow[] }).rows;
  });
}

async function readCurrentCart(hostname: string, cartToken: string): Promise<CartCurrentView> {
  const response = await cartStorefrontRequest(hostname, CART_CURRENT_PATH, { method: 'GET', cartToken });
  expect(response.status, response.text).toBe(200);
  return response.body as CartCurrentView;
}

function roundTo4dp(value: number): number {
  return Math.round((value + Number.EPSILON) * 1e4) / 1e4;
}

/**
 * TC-CART-PROM-06 (#13922): End-to-end verification that `applies_to: 'unit'` product
 * discounts floor fractional cart quantities through promotion evaluation, cart repricing,
 * and sales totals (`0.5 -> 0`, `1 -> 1`, `1.0001 -> 1`, `2.5 -> 2`), retaining the
 * undiscounted fractional remainder in net/gross totals, while `applies_to: 'line'`
 * continues to scale proportionally and failed/retried mutations never compound discounts.
 */
test.describe('TC-CART-PROM-06: fractional cart quantities with per-unit and per-line promotions', () => {
  let adminToken: string;
  let store: CartStorefrontFixture | null = null;
  let unitProduct: CartProductFixture | null = null;
  let lineProduct: CartProductFixture | null = null;
  let unitPromotionId: string | null = null;
  let linePromotionId: string | null = null;

  test.beforeAll(async ({ request }) => {
    adminToken = await getAuthToken(request, 'admin');
    const stamp = uniqueStamp();
    store = await createCartStorefrontFixture(request, adminToken, {});

    unitProduct = await createCartProductFixture(request, adminToken, {
      stamp,
      label: 'frac-unit',
      salesChannelId: store.salesChannelId,
      unitPriceNet: 100,
      unitPriceGross: 120,
      taxRate: 20,
    });
    lineProduct = await createCartProductFixture(request, adminToken, {
      stamp,
      label: 'frac-line',
      salesChannelId: store.salesChannelId,
      unitPriceNet: 100,
      unitPriceGross: 120,
      taxRate: 20,
    });
    await allowSubUnitCatalogPrice(unitProduct.priceId);
    await allowSubUnitCatalogPrice(lineProduct.priceId);

    const unitPromotion = await createActivePromotion(request, adminToken, {
      name: `QA 50% Per-Unit Fractional ${stamp}`,
    });
    unitPromotionId = unitPromotion.id;
    await putPromotionTree(request, adminToken, unitPromotion, {
      rules: [{ ruleType: 'order_value', config: { value: '1.00', operator: 'gte', taxInclusive: false, limitToCategory: null } }],
      benefits: [
        {
          benefitType: 'product_discount',
          appliesTo: 'unit',
          config: {
            productId: unitProduct.productId,
            limitToCategoryId: null,
            discountType: 'percentage',
            value: '50',
            maxDiscount: null,
            maxQuantity: null,
            maxLines: null,
            quantityStep: null,
            selector: 'all',
            nthPosition: null,
            labels: { en: '50% off per unit' },
          },
        },
      ],
    });

    const linePromotion = await createActivePromotion(request, adminToken, {
      name: `QA 50% Per-Line Control ${stamp}`,
    });
    linePromotionId = linePromotion.id;
    await putPromotionTree(request, adminToken, linePromotion, {
      rules: [{ ruleType: 'order_value', config: { value: '1.00', operator: 'gte', taxInclusive: false, limitToCategory: null } }],
      benefits: [
        {
          benefitType: 'product_discount',
          appliesTo: 'line',
          config: {
            productId: lineProduct.productId,
            limitToCategoryId: null,
            discountType: 'percentage',
            value: '50',
            maxDiscount: null,
            maxQuantity: null,
            maxLines: null,
            quantityStep: null,
            selector: 'all',
            nthPosition: null,
            labels: { en: '50% off per line' },
          },
        },
      ],
    });
  });

  test.afterAll(async ({ request }) => {
    await deletePromotionIfExists(request, adminToken, unitPromotionId);
    await deletePromotionIfExists(request, adminToken, linePromotionId);
    await cleanupCartProductFixture(request, adminToken, unitProduct);
    await cleanupCartProductFixture(request, adminToken, lineProduct);
    await cleanupCartStorefrontFixture(request, adminToken, store);
  });

  test('floors per-unit discounted count for 0.5, 1, 1.0001, and 2.5 while retaining undiscounted remainder in totals', async () => {
    const cart = await createStorefrontCart(store!.hostname);
    try {
      const addResponse = await cartStorefrontRequest(store!.hostname, CART_LINES_PATH, {
        method: 'POST',
        cartToken: cart.token,
        body: { productId: unitProduct!.productId, quantity: '0.5' },
      });
      expect(addResponse.status, addResponse.text).toBe(201);
      const addedBody = addResponse.body as CartCurrentView;
      const lineId = addedBody.cart.lines[0]?.id;
      expect(typeof lineId === 'string' && lineId.length > 0).toBe(true);

      const cases: Array<{
        quantity: string;
        mutate: boolean;
        expectedAppliedUnits: number;
        expectedDiscountNet: string | null;
        expectedDiscountTotal: number;
        expectedNetTotal: number;
        expectedGrossTotal: number;
      }> = [
        {
          quantity: '0.5',
          mutate: false,
          expectedAppliedUnits: 0,
          expectedDiscountNet: null,
          expectedDiscountTotal: 0,
          expectedNetTotal: 50,
          expectedGrossTotal: 60,
        },
        {
          quantity: '1',
          mutate: true,
          expectedAppliedUnits: 1,
          expectedDiscountNet: '-50.00',
          expectedDiscountTotal: 50,
          expectedNetTotal: 50,
          expectedGrossTotal: 60,
        },
        {
          quantity: '1.0001',
          mutate: true,
          expectedAppliedUnits: 1,
          expectedDiscountNet: '-50.00',
          expectedDiscountTotal: 50,
          expectedNetTotal: 50.01,
          expectedGrossTotal: 60.012,
        },
        {
          quantity: '2.5',
          mutate: true,
          expectedAppliedUnits: 2,
          expectedDiscountNet: '-100.00',
          expectedDiscountTotal: 100,
          expectedNetTotal: 150,
          expectedGrossTotal: 180,
        },
      ];

      for (const scenario of cases) {
        if (scenario.mutate) {
          const patchResponse = await cartStorefrontRequest(store!.hostname, cartLinePath(lineId), {
            method: 'PATCH',
            cartToken: cart.token,
            body: { quantity: scenario.quantity },
          });
          expect(patchResponse.status, `PATCH qty=${scenario.quantity}: ${patchResponse.text}`).toBe(200);
        }

        const persisted = await readCurrentCart(store!.hostname, cart.token);
        expect(persisted.cart.lines).toHaveLength(1);
        const [line] = persisted.cart.lines;
        expect(Number(line.quantity), `qty=${scenario.quantity}`).toBe(Number(scenario.quantity));
        expect(line.discountTotalNet, `discountTotalNet for qty=${scenario.quantity}`).toBe(scenario.expectedDiscountNet);

        const applications = await readPromotionApplicationsForCart(cart.cartId, unitPromotionId!);
        if (scenario.expectedAppliedUnits === 0) {
          expect(applications, `no application expected for qty=${scenario.quantity}`).toHaveLength(0);
          expect(persisted.cart.promotions.find((entry) => entry.promotionId === unitPromotionId)).toBeUndefined();
        } else {
          expect(applications, `one application expected for qty=${scenario.quantity}`).toHaveLength(1);
          expect(applications[0].effect?.appliedQuantity, `appliedQuantity for qty=${scenario.quantity}`).toBe(
            scenario.expectedAppliedUnits,
          );
          expect(applications[0].amountNet).toBe(scenario.expectedDiscountNet);
          expect(persisted.cart.promotions.find((entry) => entry.promotionId === unitPromotionId)?.amountNet).toBe(
            scenario.expectedDiscountNet,
          );
        }

        expect(roundTo4dp(persisted.cart.totals.discountTotalAmount), `discountTotal for qty=${scenario.quantity}`).toBe(
          scenario.expectedDiscountTotal,
        );
        expect(roundTo4dp(persisted.cart.totals.grandTotalNetAmount), `grandTotalNet for qty=${scenario.quantity}`).toBe(
          scenario.expectedNetTotal,
        );
        expect(roundTo4dp(persisted.cart.totals.grandTotalGrossAmount), `grandTotalGross for qty=${scenario.quantity}`).toBe(
          scenario.expectedGrossTotal,
        );
      }
    } finally {
      await deleteCartRowIfExists(cart.cartId);
    }
  });

  test('keeps fractional per-unit discount non-compounding across failed and retried mutations', async () => {
    const cart = await createStorefrontCart(store!.hostname);
    try {
      const addResponse = await cartStorefrontRequest(store!.hostname, CART_LINES_PATH, {
        method: 'POST',
        cartToken: cart.token,
        body: { productId: unitProduct!.productId, quantity: '1.0001' },
      });
      expect(addResponse.status, addResponse.text).toBe(201);
      const lineId = (addResponse.body as CartCurrentView).cart.lines[0].id;

      // Failed mutations must not disturb persisted line quantity, applied units, or totals.
      const failedPatch = await cartStorefrontRequest(store!.hostname, cartLinePath(lineId), {
        method: 'PATCH',
        cartToken: cart.token,
        body: { quantity: '0' },
      });
      expect(failedPatch.status, failedPatch.text).toBe(400);

      const retryKey = uniqueStamp();
      const failedAdd = await cartStorefrontRequest(store!.hostname, CART_LINES_PATH, {
        method: 'POST',
        cartToken: cart.token,
        headers: { 'Idempotency-Key': retryKey },
        body: { productId: unitProduct!.productId, quantity: '0' },
      });
      expect(failedAdd.status, failedAdd.text).toBe(400);

      const afterFailure = await readCurrentCart(store!.hostname, cart.token);
      expect(Number(afterFailure.cart.lines[0].quantity)).toBe(1.0001);
      expect(afterFailure.cart.lines[0].discountTotalNet).toBe('-50.00');
      expect(roundTo4dp(afterFailure.cart.totals.discountTotalAmount)).toBe(50);
      expect(roundTo4dp(afterFailure.cart.totals.grandTotalNetAmount)).toBe(50.01);
      expect(roundTo4dp(afterFailure.cart.totals.grandTotalGrossAmount)).toBe(60.012);

      // Retry with the same Idempotency-Key (replaying a valid +1 add) and repeat PATCH:
      // recalculation must apply the floored 2-unit discount once without compounding.
      const retryRequest = {
        method: 'POST' as const,
        cartToken: cart.token,
        headers: { 'Idempotency-Key': retryKey },
        body: { productId: unitProduct!.productId, quantity: '1' },
      };
      const firstRetry = await cartStorefrontRequest(store!.hostname, CART_LINES_PATH, retryRequest);
      expect(firstRetry.status, firstRetry.text).toBe(200);
      const replayedRetry = await cartStorefrontRequest(store!.hostname, CART_LINES_PATH, retryRequest);
      expect(replayedRetry.status, replayedRetry.text).toBe(200);
      expect(replayedRetry.body).toEqual(firstRetry.body);

      const repeatedPatch = await cartStorefrontRequest(store!.hostname, cartLinePath(lineId), {
        method: 'PATCH',
        cartToken: cart.token,
        body: { quantity: '2.0001' },
      });
      expect(repeatedPatch.status, repeatedPatch.text).toBe(200);

      const afterRetry = await readCurrentCart(store!.hostname, cart.token);
      expect(afterRetry.cart.lines).toHaveLength(1);
      expect(Number(afterRetry.cart.lines[0].quantity)).toBe(2.0001);
      expect(afterRetry.cart.lines[0].discountTotalNet).toBe('-100.00');
      expect(roundTo4dp(afterRetry.cart.totals.discountTotalAmount)).toBe(100);
      expect(roundTo4dp(afterRetry.cart.totals.grandTotalNetAmount)).toBe(100.01);
      expect(roundTo4dp(afterRetry.cart.totals.grandTotalGrossAmount)).toBe(120.012);

      const applications = await readPromotionApplicationsForCart(cart.cartId, unitPromotionId!);
      expect(applications).toHaveLength(1);
      expect(applications[0].effect?.appliedQuantity).toBe(2);
    } finally {
      await deleteCartRowIfExists(cart.cartId);
    }
  });

  test('preserves proportional discounts for applies_to=line control across fractional quantities', async () => {
    const cart = await createStorefrontCart(store!.hostname);
    try {
      const addResponse = await cartStorefrontRequest(store!.hostname, CART_LINES_PATH, {
        method: 'POST',
        cartToken: cart.token,
        body: { productId: lineProduct!.productId, quantity: '0.5' },
      });
      expect(addResponse.status, addResponse.text).toBe(201);
      const lineId = (addResponse.body as CartCurrentView).cart.lines[0].id;

      const controlCases: Array<{
        quantity: string;
        mutate: boolean;
        expectedAppliedQuantity: number;
        expectedDiscountNet: string;
        expectedDiscountTotal: number;
        expectedNetTotal: number;
        expectedGrossTotal: number;
      }> = [
        {
          quantity: '0.5',
          mutate: false,
          expectedAppliedQuantity: 0.5,
          expectedDiscountNet: '-25.00',
          expectedDiscountTotal: 25,
          expectedNetTotal: 25,
          expectedGrossTotal: 30,
        },
        {
          quantity: '1.0001',
          mutate: true,
          expectedAppliedQuantity: 1.0001,
          expectedDiscountNet: '-50.01',
          expectedDiscountTotal: 50.01,
          expectedNetTotal: 50,
          expectedGrossTotal: 60,
        },
        {
          quantity: '2.5',
          mutate: true,
          expectedAppliedQuantity: 2.5,
          expectedDiscountNet: '-125.00',
          expectedDiscountTotal: 125,
          expectedNetTotal: 125,
          expectedGrossTotal: 150,
        },
      ];

      for (const scenario of controlCases) {
        if (scenario.mutate) {
          const patchResponse = await cartStorefrontRequest(store!.hostname, cartLinePath(lineId), {
            method: 'PATCH',
            cartToken: cart.token,
            body: { quantity: scenario.quantity },
          });
          expect(patchResponse.status, `PATCH control qty=${scenario.quantity}: ${patchResponse.text}`).toBe(200);
        }

        const persisted = await readCurrentCart(store!.hostname, cart.token);
        expect(persisted.cart.lines).toHaveLength(1);
        expect(persisted.cart.lines[0].discountTotalNet, `control discountTotalNet for qty=${scenario.quantity}`).toBe(
          scenario.expectedDiscountNet,
        );

        const applications = await readPromotionApplicationsForCart(cart.cartId, linePromotionId!);
        expect(applications).toHaveLength(1);
        expect(applications[0].effect?.appliedQuantity).toBe(scenario.expectedAppliedQuantity);

        expect(roundTo4dp(persisted.cart.totals.discountTotalAmount)).toBe(scenario.expectedDiscountTotal);
        expect(roundTo4dp(persisted.cart.totals.grandTotalNetAmount)).toBe(scenario.expectedNetTotal);
        expect(roundTo4dp(persisted.cart.totals.grandTotalGrossAmount)).toBe(scenario.expectedGrossTotal);
      }
    } finally {
      await deleteCartRowIfExists(cart.cartId);
    }
  });
});
