import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  canManageSalesOrders,
  createSalesOrderFixture,
  deleteSalesEntityIfExists,
} from '@open-mercato/core/helpers/integration/salesFixtures';
import {
  CODES_USE_PATH,
  ORDER_STATUSES_PATH,
  createCodeFixture,
  deleteCodeIfExists,
  resolveOrderStatusId,
  uniqueStamp,
} from './helpers';
import {
  deleteNotificationsForSourceInDb,
  readCodeRow,
  readCodeUsageRevertedAtForOrder,
  readSalesOrderStatusInDb,
} from './helpers/db';

/**
 * TC-PROM-093 (SPEC-055 §Release 5 acceptance RC4, step PR1c). Order A uses a single-use code and
 * is cancelled, which frees the code; order B then redeems it. Reviving A to `confirmed` cannot
 * count A's code use again without exceeding the code's cap, so the reinstate handler cancels A
 * again as a system actor and raises one `promotions.usage.reinstate_blocked` notification with
 * the "cancelled" body, linked to A. B keeps its use. The lifecycle runs in persistent
 * subscribers, so the spec polls for it.
 * Source: .ai/specs/SPEC-055-2026-02-23-promotions-module.md §Order Lifecycle Usage Subscribers.
 */
const LIFECYCLE_TIMEOUT_MS = 15_000;
const NOTIFICATION_TYPE = 'promotions.usage.reinstate_blocked';

type NotificationItem = { id: string; type: string; bodyKey?: string | null; linkHref?: string | null; sourceEntityId?: string | null };

async function setOrderStatus(request: APIRequestContext, token: string, orderId: string, statusEntryId: string): Promise<void> {
  const response = await apiRequest(request, 'PUT', '/api/sales/orders', { token, data: { id: orderId, statusEntryId } });
  expect(response.status(), 'PUT /api/sales/orders changing the order status should return 200').toBe(200);
}

async function listReinstateBlockedNotifications(
  request: APIRequestContext,
  token: string,
  orderId: string,
): Promise<NotificationItem[]> {
  const query = new URLSearchParams({ type: NOTIFICATION_TYPE, sourceEntityId: orderId, pageSize: '100' });
  const response = await apiRequest(request, 'GET', `/api/notifications?${query.toString()}`, { token });
  expect(response.status(), 'GET /api/notifications should be 200').toBe(200);
  return (await readJsonSafe<{ items?: NotificationItem[] }>(response))?.items ?? [];
}

test.describe('TC-PROM-093: a revival whose code was redeemed meanwhile is cancelled again', () => {
  test('order A ends cancelled, order B keeps the code, staff get one notification linked to A', async ({ request }) => {
    const token = await getAuthToken(request, 'admin');
    test.skip(!(await canManageSalesOrders(request, token)), 'sales.orders.manage not granted on this tenant');
    const stamp = uniqueStamp();
    const codeString = `QA-PROM-093-${stamp}`.toUpperCase();
    let codeId: string | null = null;
    let orderA: string | null = null;
    let orderB: string | null = null;
    const createdStatusIds: string[] = [];

    try {
      const code = await createCodeFixture(request, token, {
        name: `QA PROM 093 ${stamp}`,
        type: 'static',
        code: codeString,
        usage: 'single',
        active: true,
      });
      codeId = code.id;
      const statuses: Record<string, string> = {};
      for (const status of [{ value: 'canceled', label: 'Canceled' }, { value: 'confirmed', label: 'Confirmed' }]) {
        const resolved = await resolveOrderStatusId(request, token, status.value, status.label);
        statuses[status.value] = resolved.statusId;
        if (resolved.createdStatusId) createdStatusIds.push(resolved.createdStatusId);
      }

      orderA = await createSalesOrderFixture(request, token, 'USD');
      const firstOrder = orderA;
      const usedByA = await apiRequest(request, 'POST', CODES_USE_PATH, {
        token,
        data: { codeId, codeString, cartId: randomUUID(), orderId: firstOrder, customerId: `qa-customer-093-a-${stamp}`, type: 'static' },
      });
      expect(usedByA.status(), 'codes/use for order A should return 200').toBe(200);

      await setOrderStatus(request, token, firstOrder, statuses.canceled);
      await expect
        .poll(async () => ({ codeUse: await readCodeUsageRevertedAtForOrder({ codeId: codeId!, orderId: firstOrder }), used: (await readCodeRow(codeId!))?.used }), {
          timeout: LIFECYCLE_TIMEOUT_MS,
          message: 'cancelling order A should free the single-use code',
        })
        .toEqual({ codeUse: [expect.any(Object)], used: 0 });

      orderB = await createSalesOrderFixture(request, token, 'USD');
      const usedByB = await apiRequest(request, 'POST', CODES_USE_PATH, {
        token,
        data: { codeId, codeString, cartId: randomUUID(), orderId: orderB, customerId: `qa-customer-093-b-${stamp}`, type: 'static' },
      });
      expect(usedByB.status(), 'order B redeems the freed single-use code').toBe(200);

      await setOrderStatus(request, token, firstOrder, statuses.confirmed);
      await expect
        .poll(
          async () => ({
            status: await readSalesOrderStatusInDb(firstOrder),
            notifications: (await listReinstateBlockedNotifications(request, token, firstOrder)).length,
          }),
          { timeout: LIFECYCLE_TIMEOUT_MS, message: 'the blocked revival should cancel order A again and notify staff' },
        )
        .toEqual({ status: 'canceled', notifications: 1 });

      const [notification] = await listReinstateBlockedNotifications(request, token, firstOrder);
      expect(notification.linkHref).toBe(`/backend/sales/orders/${firstOrder}`);
      expect(notification.bodyKey).toBe('promotions.notifications.usageReinstateBlocked.bodyCancelled');
      expect(await readCodeUsageRevertedAtForOrder({ codeId, orderId: orderB }), 'order B keeps its code use').toEqual([null]);
      expect((await readCodeRow(codeId))?.used, 'the single use stays counted once').toBe(1);
      expect(await readCodeUsageRevertedAtForOrder({ codeId, orderId: firstOrder }), 'order A stays reverted').toEqual([expect.any(Object)]);
    } finally {
      await deleteNotificationsForSourceInDb({ type: NOTIFICATION_TYPE, sourceEntityId: orderA });
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderA);
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderB);
      for (const statusId of createdStatusIds) await deleteSalesEntityIfExists(request, token, ORDER_STATUSES_PATH, statusId);
      await deleteCodeIfExists(request, token, codeId);
    }
  });
});
