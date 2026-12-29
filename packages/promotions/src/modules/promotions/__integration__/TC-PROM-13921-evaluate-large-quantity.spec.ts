import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { createPromotionFixture, deletePromotionIfExists, promotionTreePath, uniqueStamp } from './helpers';

const EVALUATE_PATH = '/api/promotions/evaluate';
const FREE_PRODUCTS_PATH = '/api/promotions/free-products';

/**
 * TC-PROM-13921: `/api/promotions/evaluate` and `/api/promotions/free-products` evaluate
 * large per-unit quantities (999,999,999,999) in O(lines) without OOM and reject quantities
 * above the storage ceiling (1,000,000,000,000) with 400.
 */
test.describe('TC-PROM-13921: evaluate & free-products large quantity handling', () => {
  test('evaluates 999,999,999,999 units quickly and rejects quantities above ceiling with 400', async ({ request }) => {
    const token = await getAuthToken(request, 'admin');
    const stamp = uniqueStamp();
    const productId = randomUUID();
    let promotionId: string | null = null;

    try {
      const fixture = await createPromotionFixture(request, token, {
        name: `QA PROM 13921 ${stamp}`,
        order: 1,
        active: true,
        eligibleCurrencies: ['USD'],
      });
      promotionId = fixture.id;

      const putTree = await apiRequest(request, 'PUT', promotionTreePath(promotionId), {
        token,
        data: {
          updatedAt: fixture.updatedAt,
          root: {
            id: fixture.rootGroupId,
            operator: 'and',
            sortOrder: 0,
            rules: [],
            benefits: [
              {
                benefitType: 'product_discount',
                appliesTo: 'unit',
                config: {
                  productId,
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
            children: [],
          },
        },
      });
      expect(putTree.status(), 'tree PUT should succeed').toBe(200);

      const basePayload = {
        currency: 'USD',
        evaluatedAt: new Date().toISOString(),
        buyer: { customerId: null, customerIds: [], customerGroupIds: [] },
        customerOrderCount: null,
        cartWeight: null,
        codes: [],
      };

      const startedAt = Date.now();
      const hugeEvaluateResponse = await apiRequest(request, 'POST', EVALUATE_PATH, {
        token,
        data: {
          ...basePayload,
          items: [
            {
              lineId: randomUUID(),
              productId,
              variantId: null,
              quantity: '999999999999',
              unitPriceNet: '10.00',
              unitPriceGross: '12.00',
              priceIsPromotional: false,
            },
          ],
        },
      });
      expect(hugeEvaluateResponse.status(), 'evaluate should succeed for 999999999999').toBe(200);
      expect(Date.now() - startedAt).toBeLessThan(10_000);
      const evalBody = await readJsonSafe<{
        appliedPromotions: Array<{ promotionId: string; effects: Array<Record<string, unknown>> }>;
      }>(hugeEvaluateResponse);
      const applied = evalBody?.appliedPromotions.find((entry) => entry.promotionId === promotionId);
      expect(applied?.effects[0]).toMatchObject({
        type: 'LINE_DISCOUNT',
        appliedQuantity: 999_999_999_998,
        amountNet: '-999999999998.00',
        amountGross: '-1199999999997.60',
      });

      const hugeFreeProductsResponse = await apiRequest(request, 'POST', FREE_PRODUCTS_PATH, {
        token,
        data: {
          ...basePayload,
          items: [
            {
              lineId: randomUUID(),
              productId,
              variantId: null,
              quantity: '999999999999',
              unitPriceNet: '10.00',
              unitPriceGross: '12.00',
              priceIsPromotional: false,
            },
          ],
        },
      });
      expect(hugeFreeProductsResponse.status(), 'free-products should succeed for 999999999999').toBe(200);

      for (const path of [EVALUATE_PATH, FREE_PRODUCTS_PATH]) {
        const overCeilingResponse = await apiRequest(request, 'POST', path, {
          token,
          data: {
            ...basePayload,
            items: [
              {
                lineId: randomUUID(),
                productId,
                variantId: null,
                quantity: '1000000000000',
                unitPriceNet: '10.00',
                unitPriceGross: '12.00',
                priceIsPromotional: false,
              },
            ],
          },
        });
        expect(overCeilingResponse.status(), `${path} should reject quantity 1000000000000 with 400`).toBe(400);
        const overBody = await readJsonSafe<{ issues?: Array<{ path?: unknown[] }> }>(overCeilingResponse);
        expect(overBody?.issues).toEqual(
          expect.arrayContaining([expect.objectContaining({ path: ['items', 0, 'quantity'] })]),
        );
      }
    } finally {
      await deletePromotionIfExists(request, token, promotionId);
    }
  });
});
