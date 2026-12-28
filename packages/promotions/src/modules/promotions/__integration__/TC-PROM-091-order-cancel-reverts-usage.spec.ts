import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  canManageSalesOrders,
  createSalesOrderFixture,
  deleteSalesEntityIfExists,
} from '@open-mercato/core/helpers/integration/salesFixtures';
import {
  CODES_USE_PATH,
  PROMOTIONS_PATH,
  USAGE_REGISTER_PATH,
  createCodeFixture,
  createPromotionFixture,
  deleteCodeIfExists,
  deletePromotionIfExists,
  uniqueStamp,
} from './helpers';
import {
  deletePromotionUsageRowsInDb,
  readCodeRow,
  readCodeUsageRevertedAtForOrder,
  readPromotionUsageRows,
  sumPromotionUsageInDb,
} from './helpers/db';

/**
 * TC-PROM-091 (SPEC-055 §Release 5 acceptance RB1, step PR1b). Cancelling a sales order
 * through the `sales` API reverts the promotion usage and the code usage recorded for it
 * over HTTP: the budget is freed and the code is usable again — also by the same customer
 * when the code carries a per-customer limit (#8426). The revert runs in the persistent
 * `promotions:order-cancelled-usage-revert` subscriber, so the spec polls for it.
 * Source: .ai/specs/SPEC-055-2026-02-23-promotions-module.md §Order Lifecycle Usage
 * Subscribers.
 */
const ORDER_STATUSES_PATH = '/api/sales/order-statuses';
const REVERT_TIMEOUT_MS = 12_000;

type JsonMap = Record<string, unknown>;

async function resolveCanceledStatusId(
  request: APIRequestContext,
  token: string,
): Promise<{ statusId: string; createdStatusId: string | null }> {
  const response = await apiRequest(request, 'GET', `${ORDER_STATUSES_PATH}?search=canceled&pageSize=100`, { token });
  expect(response.status(), `GET ${ORDER_STATUSES_PATH} should be 200`).toBe(200);
  const body = await readJsonSafe<{ items?: JsonMap[] }>(response);
  const existing = (body?.items ?? []).find((item) => item.value === 'canceled');
  if (existing && typeof existing.id === 'string') return { statusId: existing.id, createdStatusId: null };
  const created = await apiRequest(request, 'POST', ORDER_STATUSES_PATH, {
    token,
    data: { value: 'canceled', label: 'Canceled' },
  });
  expect(created.status(), `POST ${ORDER_STATUSES_PATH} should be 201`).toBe(201);
  const createdId = expectId((await readJsonSafe<{ id?: string }>(created))?.id, 'created canceled status id');
  return { statusId: createdId, createdStatusId: createdId };
}

function registerBody(orderId: string, customerId: string, promotionId: string) {
  return {
    orderId,
    orderType: 'order',
    customerId,
    currency: 'USD',
    appliedPromotions: [
      {
        promotionId,
        promotionName: 'QA Promo 091',
        effects: [{ type: 'CART_DISCOUNT', appliesTo: 'order', currency: 'USD', label: {}, amountNet: '-10.00', amountGross: '-12.30', basis: 'net' }],
      },
    ],
  };
}

test.describe('TC-PROM-091: cancelling an order reverts its promotion and code usage', () => {
  test('the budget is freed and the per-customer-limited code is usable again by the same customer', async ({ request }) => {
    const token = await getAuthToken(request, 'admin');
    test.skip(!(await canManageSalesOrders(request, token)), 'sales.orders.manage not granted on this tenant');
    const stamp = uniqueStamp();
    const customerId = `qa-customer-091-${stamp}`;
    const codeString = `QA-PROM-091-${stamp}`.toUpperCase();
    let promotionId: string | null = null;
    let codeId: string | null = null;
    let orderId: string | null = null;
    let createdStatusId: string | null = null;

    try {
      const promotion = await createPromotionFixture(request, token, {
        name: `QA PROM 091 ${stamp}`,
        eligibleCurrencies: ['USD'],
        maxBudget: '15.00',
        budgetCurrency: 'USD',
      });
      promotionId = promotion.id;
      const detail = await readJsonSafe<{ organizationId?: string; tenantId?: string }>(
        await apiRequest(request, 'GET', `${PROMOTIONS_PATH}/${promotionId}`, { token }),
      );
      const scope = {
        organizationId: expectId(detail?.organizationId, 'promotion organizationId'),
        tenantId: expectId(detail?.tenantId, 'promotion tenantId'),
      };
      const code = await createCodeFixture(request, token, {
        name: `QA PROM 091 ${stamp}`,
        type: 'static',
        code: codeString,
        usage: 'multiple',
        usageAmount: 5,
        usagePerCustomer: 1,
        active: true,
      });
      codeId = code.id;

      orderId = await createSalesOrderFixture(request, token, 'USD');
      const laterOrderId = `qa-prom-091-later-${stamp}`;

      const registered = await apiRequest(request, 'POST', USAGE_REGISTER_PATH, {
        token,
        data: registerBody(orderId, customerId, promotionId),
      });
      expect(registered.status(), 'usage/register for the order should return 200').toBe(200);
      const used = await apiRequest(request, 'POST', CODES_USE_PATH, {
        token,
        data: { codeId, codeString, cartId: randomUUID(), orderId, customerId, type: 'static' },
      });
      expect(used.status(), 'codes/use for the order should return 200').toBe(200);

      const overBudget = await apiRequest(request, 'POST', USAGE_REGISTER_PATH, {
        token,
        data: registerBody(laterOrderId, customerId, promotionId),
      });
      expect(overBudget.status(), 'a second 10.00 use exceeds the 15.00 budget while the order is live').toBe(207);
      const secondUse = await apiRequest(request, 'POST', CODES_USE_PATH, {
        token,
        data: { codeId, codeString, cartId: randomUUID(), orderId: laterOrderId, customerId, type: 'static' },
      });
      expect(secondUse.status(), 'the per-customer limit refuses a second use while the order is live').toBe(422);

      const canceled = await resolveCanceledStatusId(request, token);
      createdStatusId = canceled.createdStatusId;
      const cancel = await apiRequest(request, 'PUT', '/api/sales/orders', {
        token,
        data: { id: orderId, statusEntryId: canceled.statusId },
      });
      expect(cancel.status(), 'PUT /api/sales/orders cancelling the order should return 200').toBe(200);

      const cancelledOrderId = orderId;
      await expect
        .poll(
          async () => {
            const usageRows = await readPromotionUsageRows({ promotionId: promotionId!, ...scope, orderId: cancelledOrderId });
            const codeRows = await readCodeUsageRevertedAtForOrder({ codeId: codeId!, orderId: cancelledOrderId });
            return {
              promotionUsageReverted: usageRows.length === 1 && usageRows[0].reverted_at !== null,
              codeUsageReverted: codeRows.length === 1 && codeRows[0] !== null,
            };
          },
          { timeout: REVERT_TIMEOUT_MS, message: 'the order cancel should revert the promotion and the code usage' },
        )
        .toEqual({ promotionUsageReverted: true, codeUsageReverted: true });

      expect(Number(await sumPromotionUsageInDb({ promotionId, ...scope, currency: 'USD' })), 'the budget is freed').toBe(0);
      expect((await readCodeRow(codeId))?.used, 'the global use is given back').toBe(0);

      const reuse = await apiRequest(request, 'POST', CODES_USE_PATH, {
        token,
        data: { codeId, codeString, cartId: randomUUID(), orderId: laterOrderId, customerId, type: 'static' },
      });
      expect(reuse.status(), 'the same customer can use the per-customer-limited code again').toBe(200);
      const withinBudget = await apiRequest(request, 'POST', USAGE_REGISTER_PATH, {
        token,
        data: registerBody(laterOrderId, customerId, promotionId),
      });
      expect(withinBudget.status(), 'the freed budget accepts the later order').toBe(200);
      expect(await readJsonSafe(withinBudget)).toEqual({ ok: true, budgetExceeded: [] });
      expect((await readCodeRow(codeId))?.used).toBe(1);
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId);
      await deleteSalesEntityIfExists(request, token, ORDER_STATUSES_PATH, createdStatusId);
      await deletePromotionUsageRowsInDb(promotionId);
      await deleteCodeIfExists(request, token, codeId);
      await deletePromotionIfExists(request, token, promotionId);
    }
  });
});
