import { expect, test } from '@playwright/test';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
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
  readCartLinesForProduct,
  uniqueStamp,
  type CartProductFixture,
  type CartStorefrontFixture,
} from './helpers';

export const integrationMeta = {
  dependsOnModules: ['catalog', 'customer_accounts', 'ecommerce', 'sales'],
};

type StoredPriceShape = { taxRate: string | null; unitPriceNet: string | null; unitPriceGross: string | null };

async function storePriceShape(priceId: string, shape: StoredPriceShape): Promise<void> {
  await withClient(async (client) => {
    await client.query(
      `update catalog_product_variant_prices
          set tax_rate = $2, unit_price_net = $3, unit_price_gross = $4
        where id = $1`,
      [priceId, shape.taxRate, shape.unitPriceNet, shape.unitPriceGross],
    );
  });
}

const NEGATIVE_TAX_CASES: Array<{ label: string; shape: StoredPriceShape }> = [
  { label: 'net-only row at -100%', shape: { taxRate: '-100', unitPriceNet: '10', unitPriceGross: null } },
  { label: 'gross-only row at -100%', shape: { taxRate: '-100', unitPriceNet: null, unitPriceGross: '12' } },
  { label: 'net-only row at -150%', shape: { taxRate: '-150', unitPriceNet: '10', unitPriceGross: null } },
  { label: 'gross-only row at -150%', shape: { taxRate: '-150', unitPriceNet: null, unitPriceGross: '12' } },
  { label: 'two-sided row at -150%', shape: { taxRate: '-150', unitPriceNet: '10', unitPriceGross: '12' } },
];

const VALID_SHAPE: StoredPriceShape = { taxRate: '20', unitPriceNet: '10', unitPriceGross: '12' };

/**
 * TC-CART-TAX-01 — a stored catalog price with a negative tax rate is refused at the real
 * `POST /api/cart/current/lines` boundary instead of answering 500 (-100%, division by zero)
 * or pricing a negative gross (-150%). The catalog price and tax-rate APIs reject negative
 * rates, so the corrupt row is written with SQL. The refusal must leave the cart untouched,
 * stay stable on repeat, and a corrected price must then be accepted.
 *
 * Source: GitHub issue #11352.
 */
test.describe('TC-CART-TAX-01: negative tax rate on a stored catalog price', () => {
  test.describe.configure({ mode: 'serial', timeout: 180_000 });

  let token: string;
  let store: CartStorefrontFixture;
  let product: CartProductFixture;
  let cartId: string | null = null;
  let cartToken: string;

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request, 'admin');
    store = await createCartStorefrontFixture(request, token, {});
    product = await createCartProductFixture(request, token, {
      stamp: uniqueStamp(),
      label: 'negtax',
      salesChannelId: store.salesChannelId,
      unitPriceNet: 10,
      unitPriceGross: 12,
      taxRate: 20,
    });
    const cart = await createStorefrontCart(store.hostname);
    cartId = cart.cartId;
    cartToken = cart.token;
  });

  test.afterAll(async ({ request }) => {
    if (cartId) await deleteCartRowIfExists(cartId);
    await cleanupCartProductFixture(request, token, product);
    await cleanupCartStorefrontFixture(request, token, store);
  });

  async function addProductLine(quantity: string) {
    return cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
      method: 'POST',
      cartToken,
      body: { productId: product.productId, quantity },
    });
  }

  for (const { label, shape } of NEGATIVE_TAX_CASES) {
    test(`refuses add-to-cart for a ${label}, twice, without writing a line`, async () => {
      await storePriceShape(product.priceId, shape);
      try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const refused = await addProductLine('1');
          expect(refused.status, `negative-tax add should be refused with 422 (${refused.text})`).toBe(422);
          expect(refused.body).toMatchObject({ outcome: { status: 'rejected', reason: 'product_not_priceable' } });
          expect(await readCartLinesForProduct(cartId as string, product.productId)).toHaveLength(0);
        }

        const current = await cartStorefrontRequest(store.hostname, CART_CURRENT_PATH, { method: 'GET', cartToken });
        expect(current.status, current.text).toBe(200);
        expect((current.body as { cart: { lines: unknown[] } }).cart.lines).toHaveLength(0);
      } finally {
        await storePriceShape(product.priceId, VALID_SHAPE);
      }
    });
  }

  test('accepts the same add once the stored price is corrected', async () => {
    await storePriceShape(product.priceId, NEGATIVE_TAX_CASES[0].shape);
    const refused = await addProductLine('1');
    expect(refused.status, refused.text).toBe(422);
    expect(await readCartLinesForProduct(cartId as string, product.productId)).toHaveLength(0);

    await storePriceShape(product.priceId, VALID_SHAPE);
    const added = await addProductLine('1');
    expect(added.status, `corrected retry should add the line (${added.text})`).toBe(201);
    expect(await readCartLinesForProduct(cartId as string, product.productId)).toHaveLength(1);
  });
});
