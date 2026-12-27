import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { login } from '@open-mercato/core/helpers/integration/auth';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  canManageSalesOrders,
  createSalesOrderFixture,
  deleteSalesEntityIfExists,
} from '@open-mercato/core/helpers/integration/salesFixtures';
import {
  CODES_USE_PATH,
  ORDER_STATUSES_PATH,
  PROMOTIONS_PATH,
  USAGE_REGISTER_PATH,
  codeGeneratedPath,
  createCodeFixture,
  createPromotionFixture,
  deleteCodeIfExists,
  deletePromotionIfExists,
  promotionTreePath,
  resolveOrderStatusId,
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
 * TC-PROM-092 (SPEC-055 §Release 5 acceptance RC1, RC2, step PR1c). An order whose promotion and
 * code usage were reverted by its cancellation counts that usage again when it is revived, to
 * `confirmed` (`sales.order.confirmed` + `sales.order.revived`) or to another live status such as
 * `on_hold` (`sales.order.revived` only). A confirmation of an order that was never cancelled
 * changes nothing. The revert and the reinstatement run in persistent subscribers, so the spec
 * polls for them.
 * Source: .ai/specs/SPEC-055-2026-02-23-promotions-module.md §Order Lifecycle Usage Subscribers.
 */
const LIFECYCLE_TIMEOUT_MS = 15_000;

type UsageState = { promotionUsageLive: boolean; codeUsageLive: boolean; codeUsed: number | null };

function registerBody(orderId: string, customerId: string, promotionId: string) {
  return {
    orderId,
    orderType: 'order',
    customerId,
    currency: 'USD',
    appliedPromotions: [
      {
        promotionId,
        promotionName: 'QA Promo 092',
        effects: [{ type: 'CART_DISCOUNT', appliesTo: 'order', currency: 'USD', label: {}, amountNet: '-10.00', amountGross: '-12.30', basis: 'net' }],
      },
    ],
  };
}

async function setOrderStatus(request: APIRequestContext, token: string, orderId: string, statusEntryId: string): Promise<void> {
  const response = await apiRequest(request, 'PUT', '/api/sales/orders', { token, data: { id: orderId, statusEntryId } });
  expect(response.status(), 'PUT /api/sales/orders changing the order status should return 200').toBe(200);
}

for (const revivalStatus of [
  { value: 'confirmed', label: 'Confirmed' },
  { value: 'on_hold', label: 'On hold' },
]) {
  test.describe(`TC-PROM-092: reviving a cancelled order to ${revivalStatus.value} reinstates its usage`, () => {
    test(`promotion and code usage count again after the revival to ${revivalStatus.value}`, async ({ page, request }) => {
      const token = await getAuthToken(request, 'admin');
      test.skip(!(await canManageSalesOrders(request, token)), 'sales.orders.manage not granted on this tenant');
      const stamp = uniqueStamp();
      const customerId = `qa-customer-092-${stamp}`;
      const codeString = `QA-PROM-092-${stamp}`.toUpperCase();
      const promotionName = `QA PROM 092 ${stamp}`;
      const codeName = `QA Code 092 ${stamp}`;
      const poolName = `QA Voucher Pool 092 ${stamp}`;
      let promotionId: string | null = null;
      let codeId: string | null = null;
      let poolId: string | null = null;
      let orderId: string | null = null;
      const createdStatusIds: string[] = [];

      try {
        const promotion = await createPromotionFixture(request, token, {
          name: promotionName,
          eligibleCurrencies: ['USD'],
          maxBudget: '100.00',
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
          name: codeName,
          type: 'static',
          code: codeString,
          usage: 'multiple',
          usageAmount: 5,
          active: true,
        });
        codeId = code.id;
        const pool = await createCodeFixture(request, token, {
          name: poolName, type: 'dynamic', amount: 1, length: 16, usage: 'single', active: true,
        });
        poolId = pool.id;
        let voucherCode = '';
        await expect.poll(async () => {
          const response = await apiRequest(request, 'GET', `${codeGeneratedPath(pool.id)}?pageSize=1`, { token });
          expect(response.status()).toBe(200);
          const body = await readJsonSafe<{ items: Array<{ code: string }> }>(response);
          voucherCode = body?.items[0]?.code ?? '';
          return voucherCode.length;
        }, { timeout: LIFECYCLE_TIMEOUT_MS }).toBe(16);
        const updatedTree = await apiRequest(request, 'PUT', promotionTreePath(promotion.id), {
          token,
          data: {
            updatedAt: promotion.updatedAt,
            root: {
              id: promotion.rootGroupId,
              operator: 'and',
              rules: [code.id, pool.id].map((id) => ({ ruleType: 'code', config: { codeId: id } })),
              benefits: [{
                benefitType: 'cart_discount',
                appliesTo: 'order',
                config: { discountType: 'percentage', value: '10', labels: { en: '10% off' } },
              }],
              children: [],
            },
          },
        });
        expect(updatedTree.status(), 'scope-compatible code rule should save').toBe(200);

        const readSummary = async () => {
          const response = await apiRequest(request, 'GET', `${PROMOTIONS_PATH}/summaries?ids=${promotion.id}`, { token });
          expect(response.status()).toBe(200);
          return readJsonSafe(response);
        };
        const expectedSummary = (uses: number) => ({
          items: [{
            id: promotion.id,
            useCount: uses,
            ruleCount: 2,
            benefitCount: 1,
            codeCount: 2,
            codes: [
              { id: code.id, name: codeName, useCount: uses },
              { id: pool.id, name: poolName, useCount: uses },
            ],
          }],
        });
        await expect.poll(readSummary).toEqual(expectedSummary(0));
        const statuses: Record<string, string> = {};
        for (const status of [{ value: 'canceled', label: 'Canceled' }, { value: 'confirmed', label: 'Confirmed' }, revivalStatus]) {
          const resolved = await resolveOrderStatusId(request, token, status.value, status.label);
          statuses[status.value] = resolved.statusId;
          if (resolved.createdStatusId) createdStatusIds.push(resolved.createdStatusId);
        }

        orderId = await createSalesOrderFixture(request, token, 'USD');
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
        const usedVoucher = await apiRequest(request, 'POST', CODES_USE_PATH, {
          token,
          data: { codeId: pool.id, codeString: voucherCode, cartId: randomUUID(), orderId, customerId, type: 'dynamic' },
        });
        expect(usedVoucher.status(), 'redeeming the generated voucher should return 200').toBe(200);
        expect((await readCodeRow(pool.id))?.used).toBe(0);

        await expect.poll(readSummary).toEqual(expectedSummary(1));
        const liveOrderId = orderId;
        const usageState = async (): Promise<UsageState> => {
          const usageRows = await readPromotionUsageRows({ promotionId: promotionId!, ...scope, orderId: liveOrderId });
          const codeRows = await readCodeUsageRevertedAtForOrder({ codeId: codeId!, orderId: liveOrderId });
          return {
            promotionUsageLive: usageRows.length === 1 && usageRows[0].reverted_at === null,
            codeUsageLive: codeRows.length === 1 && codeRows[0] === null,
            codeUsed: (await readCodeRow(codeId!))?.used ?? null,
          };
        };

        await setOrderStatus(request, token, liveOrderId, statuses.confirmed);
        await setOrderStatus(request, token, liveOrderId, statuses.canceled);
        await expect
          .poll(usageState, { timeout: LIFECYCLE_TIMEOUT_MS, message: 'the cancellation should revert the promotion and the code usage' })
          .toEqual({ promotionUsageLive: false, codeUsageLive: false, codeUsed: 0 });
        expect(Number(await sumPromotionUsageInDb({ promotionId, ...scope, currency: 'USD' })), 'the budget is freed').toBe(0);
        await expect.poll(readSummary).toEqual(expectedSummary(0));

        if (revivalStatus.value === 'confirmed') {
          await login(page, 'admin');
          await page.goto(`/backend/promotions?${new URLSearchParams({ search: promotionName })}`, { waitUntil: 'domcontentloaded' });
          const card = page.locator('[data-slot="card-content"]').filter({ hasText: promotionName });
          const metrics = card.locator('dl[aria-label="Usage and details"]');
          await expect(metrics.getByText('Uses', { exact: true }).locator('..')).toHaveText('Uses0');
          await expect(metrics.getByText('Rules', { exact: true }).locator('..')).toHaveText('Rules2');
          await expect(metrics.getByText('Benefits', { exact: true }).locator('..')).toHaveText('Benefits1');
          await expect(metrics.getByText('Codes', { exact: true }).locator('..')).toHaveText('Codes2');

          await page.goto(`/backend/promotions/${promotion.id}`, { waitUntil: 'domcontentloaded' });
          const codeUses = page.locator('dl[aria-label="Code uses"]');
          await expect(codeUses.getByText(codeName, { exact: true }).locator('..').locator('dd')).toHaveText('0');
          await expect(codeUses.getByText(poolName, { exact: true }).locator('..').locator('dd')).toHaveText('0');
          await expect(page.getByText(codeString, { exact: true })).toHaveCount(0);
          await expect(page.getByText(voucherCode, { exact: true })).toHaveCount(0);
        }

        await setOrderStatus(request, token, liveOrderId, statuses[revivalStatus.value]);
        await expect
          .poll(usageState, { timeout: LIFECYCLE_TIMEOUT_MS, message: `the revival to ${revivalStatus.value} should reinstate the usage` })
          .toEqual({ promotionUsageLive: true, codeUsageLive: true, codeUsed: 1 });
        expect(Number(await sumPromotionUsageInDb({ promotionId, ...scope, currency: 'USD' })), 'the budget counts the order again').toBe(10);
        await expect.poll(readSummary).toEqual(expectedSummary(1));

        if (revivalStatus.value === 'confirmed') {
          await page.reload({ waitUntil: 'domcontentloaded' });
          const promotionUses = page.locator('dl[aria-label="Usage and details"]');
          await expect(promotionUses.getByText('Uses', { exact: true }).locator('..').locator('dd')).toHaveText('1');
          const codeUses = page.locator('dl[aria-label="Code uses"]');
          await expect(codeUses.getByText(codeName, { exact: true }).locator('..').locator('dd')).toHaveText('1');
          await expect(codeUses.getByText(poolName, { exact: true }).locator('..').locator('dd')).toHaveText('1');
        }
      } finally {
        await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId);
        for (const statusId of createdStatusIds) await deleteSalesEntityIfExists(request, token, ORDER_STATUSES_PATH, statusId);
        await deletePromotionUsageRowsInDb(promotionId);
        await deleteCodeIfExists(request, token, codeId);
        await deleteCodeIfExists(request, token, poolId);
        await deletePromotionIfExists(request, token, promotionId);
      }
    });
  });
}
