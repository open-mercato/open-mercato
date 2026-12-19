import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  CART_LINES_PATH,
  cartLinePath,
  cartStorefrontRequest,
  cleanupCartProductFixture,
  cleanupCartStorefrontFixture,
  createCartProductFixture,
  createCartStorefrontFixture,
  createStorefrontCart,
  uniqueStamp,
  type CartProductFixture,
  type CartStorefrontFixture,
} from './helpers';

/**
 * TC-CART-7710: Gross-mode cart totals for 2 x 20.00 (23% VAT) equal 40.00 gross / 32.5203 net
 * and match a backoffice SalesOrder (#7710).
 */

const ORDERS_PATH = '/api/sales/orders';

async function deleteOrderIfExists(request: APIRequestContext, token: string, id: string | null): Promise<void> {
  if (!id) return;
  await apiRequest(request, 'DELETE', `${ORDERS_PATH}?id=${encodeURIComponent(id)}`, { token }).catch(() => undefined);
}

test.describe('TC-CART-7710: gross-mode cart totals match backoffice order without 0.0001 rounding drift', () => {
  test('2 x 20.00 gross (23% VAT) yields 40.00 gross and 32.5203 net matching sales order', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin');
    const stamp = uniqueStamp();
    let store: CartStorefrontFixture | null = null;
    let product: CartProductFixture | null = null;
    let orderId: string | null = null;

    try {
      store = await createCartStorefrontFixture(request, adminToken, {});
      product = await createCartProductFixture(request, adminToken, {
        stamp,
        label: 'gross-23',
        salesChannelId: store.salesChannelId,
        grossPrice: { unitPriceGross: 20, taxRate: 23 },
      });

      const cart = await createStorefrontCart(store.hostname);
      const addLine = await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
        method: 'POST',
        cartToken: cart.token,
        body: { productId: product.productId, quantity: '1' },
      });
      expect(addLine.status, addLine.text).toBe(201);
      const initialEnvelope = addLine.body as { cart: { lines: Array<{ id: string }> } };
      const lineId = initialEnvelope.cart.lines[0]?.id;
      expect(lineId).toBeTruthy();

      // Same-tier update 1 -> 2 must refresh BOTH lineTotals and cart.totals to 40.00 / 32.5203.
      const patchLine = await cartStorefrontRequest(store.hostname, cartLinePath(lineId), {
        method: 'PATCH',
        cartToken: cart.token,
        body: { quantity: '2' },
      });
      expect(patchLine.status, patchLine.text).toBe(200);

      const envelope = patchLine.body as {
        cart: {
          lines: Array<{
            productId: string;
            name: string;
            quantity: string;
            lineTotals?: { grossAmount?: number; netAmount?: number; taxAmount?: number };
          }>;
          totals: {
            subtotalGrossAmount: number;
            grandTotalGrossAmount: number;
            subtotalNetAmount: number;
            grandTotalNetAmount: number;
            taxTotalAmount: number;
          };
        };
      };

      expect(envelope.cart.lines).toHaveLength(1);
      expect(envelope.cart.lines[0].lineTotals?.grossAmount).toBe(40);
      expect(envelope.cart.lines[0].lineTotals?.netAmount).toBe(32.5203);
      expect(envelope.cart.totals.subtotalGrossAmount).toBe(40);
      expect(envelope.cart.totals.grandTotalGrossAmount).toBe(40);
      expect(envelope.cart.totals.subtotalNetAmount).toBe(32.5203);
      expect(envelope.cart.totals.grandTotalNetAmount).toBe(32.5203);
      expect(envelope.cart.totals.taxTotalAmount).toBe(7.4797);

      // Compare against a real backoffice SalesOrder created with the same 20.00 gross / 23% VAT price.
      const orderResponse = await apiRequest(request, 'POST', ORDERS_PATH, {
        token: adminToken,
        data: {
          orderNumber: `QA-7710-${stamp}`,
          currencyCode: 'EUR',
          lines: [
            {
              kind: 'product',
              productId: product.productId,
              name: envelope.cart.lines[0].name,
              currencyCode: 'EUR',
              quantity: 2,
              unitPriceGross: 20,
              taxRate: 23,
            },
          ],
        },
      });
      expect(orderResponse.status(), await orderResponse.text()).toBe(201);
      const orderCreated = await readJsonSafe<{ id?: string; orderId?: string }>(orderResponse);
      orderId = expectId(orderCreated?.id ?? orderCreated?.orderId, 'order id');

      const orderDetailResponse = await apiRequest(request, 'GET', `${ORDERS_PATH}?id=${encodeURIComponent(orderId)}`, {
        token: adminToken,
      });
      expect(orderDetailResponse.status(), await orderDetailResponse.text()).toBe(200);
      const orderDetail = await readJsonSafe<{
        items?: Array<{
          grandTotalGrossAmount?: string | number;
          grandTotalNetAmount?: string | number;
          grand_total_gross_amount?: string | number;
          grand_total_net_amount?: string | number;
        }>;
      }>(orderDetailResponse);
      const orderRow = orderDetail?.items?.[0];
      expect(orderRow).toBeTruthy();
      const orderGross = Number(orderRow?.grandTotalGrossAmount ?? orderRow?.grand_total_gross_amount);
      const orderNet = Number(orderRow?.grandTotalNetAmount ?? orderRow?.grand_total_net_amount);
      expect(orderGross).toBe(envelope.cart.totals.grandTotalGrossAmount);
      expect(orderNet).toBe(envelope.cart.totals.grandTotalNetAmount);
    } finally {
      await deleteOrderIfExists(request, adminToken, orderId);
      await cleanupCartProductFixture(request, adminToken, product);
      await cleanupCartStorefrontFixture(request, adminToken, store);
    }
  });
});
