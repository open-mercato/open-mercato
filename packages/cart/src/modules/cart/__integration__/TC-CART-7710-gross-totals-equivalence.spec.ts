import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  CART_LINES_PATH,
  CART_PROMOTIONS_PATH,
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

/**
 * TC-CART-7710: Gross-mode cart totals for 2 x 20.00 (23% VAT) equal 40.00 gross / 32.5203 net
 * (matching a backoffice SalesOrder) and 5 x 20.00 - 10% promotion equals 90.00 gross (#7710).
 */

const ORDERS_PATH = '/api/sales/orders';
const PROMOTIONS_PATH = '/api/promotions';
const CODES_PATH = '/api/promotions/codes';

async function deleteIfExists(request: APIRequestContext, token: string, path: string, id: string | null): Promise<void> {
  if (!id) return;
  await apiRequest(request, 'DELETE', `${path}?id=${encodeURIComponent(id)}`, { token }).catch(() => undefined);
}

test.describe('TC-CART-7710: gross-mode cart totals match backoffice order without 0.0001 rounding drift', () => {
  test('2 x 20.00 gross (23% VAT) yields 40.00 gross and 32.5203 net matching sales order', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin');
    const stamp = uniqueStamp();
    let store: CartStorefrontFixture | null = null;
    let product: CartProductFixture | null = null;
    let cartId: string | null = null;
    let orderId: string | null = null;
    let promotionId: string | null = null;
    let codeId: string | null = null;

    try {
      store = await createCartStorefrontFixture(request, adminToken, {});
      product = await createCartProductFixture(request, adminToken, {
        stamp,
        label: 'gross-23',
        salesChannelId: store.salesChannelId,
        grossPrice: { unitPriceGross: 20, taxRate: 23 },
      });

      const cart = await createStorefrontCart(store.hostname);
      cartId = cart.cartId;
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

      // Headline #7710 scenario: 5 x 20.00 gross (23% VAT) minus 10% code promotion = 90.00 gross (not 90.0002).
      const patchToFive = await cartStorefrontRequest(store.hostname, cartLinePath(lineId), {
        method: 'PATCH',
        cartToken: cart.token,
        body: { quantity: '5' },
      });
      expect(patchToFive.status, patchToFive.text).toBe(200);
      const fiveBody = patchToFive.body as {
        cart: { totals: { subtotalGrossAmount: number; grandTotalGrossAmount: number } };
      };
      expect(fiveBody.cart.totals.subtotalGrossAmount).toBe(100);
      expect(fiveBody.cart.totals.grandTotalGrossAmount).toBe(100);

      const codeString = `G7710-${stamp}`.toUpperCase();
      const codeRes = await apiRequest(request, 'POST', CODES_PATH, {
        token: adminToken,
        data: { name: `QA 7710 Code ${stamp}`, type: 'static', code: codeString, usage: 'unlimited', active: true },
      });
      expect(codeRes.status(), await codeRes.text()).toBe(201);
      codeId = expectId((await readJsonSafe<{ id?: string }>(codeRes))?.id, 'code id');

      const promoRes = await apiRequest(request, 'POST', PROMOTIONS_PATH, {
        token: adminToken,
        data: { name: `QA 7710 10pct ${stamp}`, order: 0, active: true, eligibleCurrencies: ['EUR'] },
      });
      expect(promoRes.status(), await promoRes.text()).toBe(201);
      promotionId = expectId((await readJsonSafe<{ id?: string }>(promoRes))?.id, 'promotion id');

      const promoDetailRes = await apiRequest(request, 'GET', `${PROMOTIONS_PATH}/${promotionId}`, { token: adminToken });
      expect(promoDetailRes.status()).toBe(200);
      const promoDetail = await readJsonSafe<{ updatedAt: string; ruleGroupTree: { id: string } | null }>(promoDetailRes);
      const rootGroupId = promoDetail?.ruleGroupTree?.id;
      expect(rootGroupId).toBeTruthy();

      const treeRes = await apiRequest(request, 'PUT', `${PROMOTIONS_PATH}/${promotionId}/tree`, {
        token: adminToken,
        data: {
          updatedAt: promoDetail!.updatedAt,
          root: {
            id: rootGroupId,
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
      expect(treeRes.status(), await treeRes.text()).toBe(200);

      const applyPromo = await cartStorefrontRequest(store.hostname, CART_PROMOTIONS_PATH, {
        method: 'POST',
        cartToken: cart.token,
        body: { codeString },
      });
      expect(applyPromo.status, applyPromo.text).toBe(200);
      const discountedBody = applyPromo.body as {
        cart: { totals: { subtotalGrossAmount: number; grandTotalGrossAmount: number; discountTotalAmount: number } };
      };
      expect(discountedBody.cart.totals.subtotalGrossAmount).toBe(90);
      expect(discountedBody.cart.totals.grandTotalGrossAmount).toBe(90);
      expect(discountedBody.cart.totals.discountTotalAmount).toBe(8.13);
    } finally {
      if (cartId) await deleteCartRowIfExists(cartId);
      await deleteIfExists(request, adminToken, PROMOTIONS_PATH, promotionId);
      await deleteIfExists(request, adminToken, CODES_PATH, codeId);
      await deleteIfExists(request, adminToken, ORDERS_PATH, orderId);
      await cleanupCartProductFixture(request, adminToken, product);
      await cleanupCartStorefrontFixture(request, adminToken, store);
    }
  });

  test('net-only catalog price (1.031 @ 5% tax) on a gross-mode cart preserves exact net basis across add and same-tier update', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin');
    const stamp = uniqueStamp();
    let store: CartStorefrontFixture | null = null;
    let product: CartProductFixture | null = null;
    let cartId: string | null = null;

    try {
      store = await createCartStorefrontFixture(request, adminToken, {});
      product = await createCartProductFixture(request, adminToken, {
        stamp,
        label: 'net-only-5',
        salesChannelId: store.salesChannelId,
        unitPriceNet: 1.031,
        unitPriceGross: 1.0826,
        taxRate: 5,
      });

      await withClient(async (client) => {
        const result = await client.query(
          'update catalog_product_variant_prices set unit_price_gross = null where id = $1 and tenant_id = $2 and organization_id = $3',
          [product!.priceId, store!.tenantId, store!.organizationId],
        );
        expect(result.rowCount).toBe(1);
      });

      const cart = await createStorefrontCart(store.hostname);
      cartId = cart.cartId;
      const added = await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
        method: 'POST',
        cartToken: cart.token,
        body: { productId: product.productId, quantity: '2' },
      });
      expect(added.status, added.text).toBe(201);
      expect(added.body).toMatchObject({
        cart: {
          lines: [
            {
              unitPriceNet: '1.031',
              unitPriceGross: '1.0826',
              lineTotals: {
                netAmountExact: '2.062',
                taxAmountExact: '0.1031',
                grossAmountExact: '2.1651',
              },
            },
          ],
          totals: {
            subtotalNetAmountExact: '2.062',
            taxTotalAmountExact: '0.1031',
            subtotalGrossAmountExact: '2.1651',
          },
        },
      });

      const lineId = (added.body as { cart: { lines: Array<{ id: string }> } }).cart.lines[0].id;
      const updated = await cartStorefrontRequest(store.hostname, cartLinePath(lineId), {
        method: 'PATCH',
        cartToken: cart.token,
        body: { quantity: '4' },
      });
      expect(updated.status, updated.text).toBe(200);
      expect(updated.body).toMatchObject({
        cart: {
          lines: [
            {
              lineTotals: {
                netAmountExact: '4.124',
                taxAmountExact: '0.2062',
                grossAmountExact: '4.3302',
              },
            },
          ],
          totals: {
            subtotalNetAmountExact: '4.124',
            taxTotalAmountExact: '0.2062',
            subtotalGrossAmountExact: '4.3302',
          },
        },
      });
    } finally {
      if (cartId) await deleteCartRowIfExists(cartId);
      await cleanupCartProductFixture(request, adminToken, product);
      await cleanupCartStorefrontFixture(request, adminToken, store);
    }
  });
});
