import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';

/**
 * TC-PROM-095: delivery context is in-process only (D-R5-PR5). `POST /api/promotions/evaluate`
 * keeps its strict schema, so a body carrying `deliveryMethodCode` or `deliveryCost` is
 * rejected 400 with an `unrecognized_keys` issue.
 * Source: .ai/specs/SPEC-055-2026-02-23-promotions-module.md §Release 5 acceptance RD6.
 */
const EVALUATE_PATH = '/api/promotions/evaluate';

function evaluateBody(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    items: [
      {
        lineId: randomUUID(),
        productId: randomUUID(),
        variantId: null,
        quantity: '1',
        unitPriceNet: '20.00',
        unitPriceGross: '24.60',
        priceIsPromotional: false,
      },
    ],
    currency: 'USD',
    evaluatedAt: new Date().toISOString(),
    buyer: { customerId: null, customerIds: [], customerGroupIds: [] },
    customerOrderCount: null,
    cartWeight: null,
    codes: [],
    ...extra,
  };
}

type EvaluateErrorBody = { issues?: Array<{ code?: string; keys?: string[] }> };

test.describe('TC-PROM-095: POST /api/promotions/evaluate rejects delivery context', () => {
  for (const [field, value] of [
    ['deliveryMethodCode', 'standard'],
    ['deliveryCost', '9.99'],
  ] as const) {
    test(`a body with ${field} is rejected 400 with an unrecognized_keys issue`, async ({ request }) => {
      const token = await getAuthToken(request, 'admin');

      const control = await apiRequest(request, 'POST', EVALUATE_PATH, { token, data: evaluateBody({}) });
      expect(control.status(), 'the same body without delivery context is valid').toBe(200);

      const response = await apiRequest(request, 'POST', EVALUATE_PATH, { token, data: evaluateBody({ [field]: value }) });
      expect(response.status(), `${field} must be rejected by the strict evaluate schema`).toBe(400);
      const body = await readJsonSafe<EvaluateErrorBody>(response);
      expect(body?.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'unrecognized_keys', keys: expect.arrayContaining([field]) })]),
      );
    });
  }
});
