import { expect, test } from '@playwright/test';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import {
  CART_LINES_PATH,
  cartStorefrontRequest,
  cleanupCartProductFixture,
  cleanupCartStorefrontFixture,
  createCartProductFixture,
  createCartStorefrontFixture,
  createStorefrontCart,
  deleteCartRowIfExists,
  readCartLinesForProduct,
  uniqueStamp,
  type CartProductFixture,
  type CartStorefrontFixture,
} from './helpers';

const OVERFLOWING_NET = '9'.repeat(300);
const CORRECTED_NET = '10.5';

export const integrationMeta = {
  dependsOnModules: ['catalog', 'customer_accounts', 'ecommerce', 'sales'],
};

async function setStoredPrice(priceId: string, unitPriceNet: string): Promise<void> {
  await withClient(async (client) => {
    await client.query(
      `update catalog_product_variant_prices
          set unit_price_net = $2::numeric, unit_price_gross = null, tax_rate = 23
        where id = $1`,
      [priceId, unitPriceNet],
    );
  });
}

/**
 * TC-CART-PRICE-04 — a stored net price whose tax-derived gross exceeds the decimal range is
 * refused at the real add-to-cart HTTP edge instead of surfacing a 500 (issue #11353).
 *
 * The catalog price API rejects such an amount, so the row is corrupted directly in the
 * database. The refusal must not write a line, a retry with the same Idempotency-Key must replay
 * the recorded refusal, and a fresh request after the price is corrected must succeed.
 */
test.describe('TC-CART-PRICE-04: overflowing catalog price refusal', () => {
  test.describe.configure({ timeout: 120_000 });

  let token: string;
  let store: CartStorefrontFixture;
  let product: CartProductFixture;

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request, 'admin');
    store = await createCartStorefrontFixture(request, token, {});
    product = await createCartProductFixture(request, token, {
      stamp: uniqueStamp(),
      label: 'overflow',
      salesChannelId: store.salesChannelId,
    });
  });

  test.afterAll(async ({ request }) => {
    await cleanupCartProductFixture(request, token, product);
    await cleanupCartStorefrontFixture(request, token, store);
  });

  test('refuses the line with 422, replays the refusal for the same key, and accepts a corrected price', async () => {
    const cart = await createStorefrontCart(store.hostname);
    try {
      await setStoredPrice(product.priceId, OVERFLOWING_NET);

      const idempotencyKey = `overflow-${uniqueStamp()}`;
      const request = {
        method: 'POST' as const,
        cartToken: cart.token,
        body: { productId: product.productId, quantity: '1' },
        headers: { 'Idempotency-Key': idempotencyKey },
      };

      const refused = await cartStorefrontRequest(store.hostname, CART_LINES_PATH, request);
      expect(refused.status, refused.text).toBe(422);
      expect(refused.body).toMatchObject({ outcome: { status: 'rejected', reason: 'product_not_priceable' } });
      expect(await readCartLinesForProduct(cart.cartId, product.productId)).toHaveLength(0);

      await setStoredPrice(product.priceId, CORRECTED_NET);

      const replayed = await cartStorefrontRequest(store.hostname, CART_LINES_PATH, request);
      expect(replayed.status, replayed.text).toBe(422);
      expect(replayed.body).toEqual(refused.body);
      expect(await readCartLinesForProduct(cart.cartId, product.productId)).toHaveLength(0);

      const retried = await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
        ...request,
        headers: { 'Idempotency-Key': `${idempotencyKey}-corrected` },
      });
      expect(retried.status, retried.text).toBeLessThan(300);
      expect(await readCartLinesForProduct(cart.cartId, product.productId)).toHaveLength(1);
    } finally {
      await deleteCartRowIfExists(cart.cartId);
    }
  });
});
