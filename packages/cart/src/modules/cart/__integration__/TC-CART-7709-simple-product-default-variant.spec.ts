import { expect, test } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  CART_LINES_BULK_PATH,
  CART_LINES_PATH,
  cartStorefrontRequest,
  cleanupCartStorefrontFixture,
  createCartStorefrontFixture,
  createStorefrontCart,
  deleteCartRowIfExists,
  uniqueStamp,
  type CartStorefrontFixture,
} from './helpers';

/**
 * TC-CART-7709: Simple product priced on its sole active default variant can be added to cart
 * without supplying `variantId` (#7709).
 */

const CATEGORIES_PATH = '/api/catalog/categories';
const PRODUCTS_PATH = '/api/catalog/products';
const VARIANTS_PATH = '/api/catalog/variants';
const PRICE_KINDS_PATH = '/api/catalog/price-kinds';
const PRICES_PATH = '/api/catalog/prices';

test.describe('TC-CART-7709: simple product add without variantId resolves sole default variant', () => {
  test('single add, merge with explicit variantId, and bulkAdd resolve the sole active default variant', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin');
    const stamp = uniqueStamp();
    let store: CartStorefrontFixture | null = null;
    let categoryId: string | null = null;
    let productId: string | null = null;
    let multiProductId: string | null = null;
    let variantId: string | null = null;
    let priceKindId: string | null = null;
    const cartIds: string[] = [];

    try {
      store = await createCartStorefrontFixture(request, adminToken, {});

      const catRes = await apiRequest(request, 'POST', CATEGORIES_PATH, {
        token: adminToken,
        data: { name: `QA 7709 Cat ${stamp}` },
      });
      expect(catRes.status(), await catRes.text()).toBe(201);
      categoryId = expectId((await readJsonSafe<{ id?: string }>(catRes))?.id, 'category id');

      const prodRes = await apiRequest(request, 'POST', PRODUCTS_PATH, {
        token: adminToken,
        data: {
          title: `QA 7709 Simple Product ${stamp}`,
          handle: `qa-7709-simple-${stamp}`.toLowerCase(),
          sku: `QA-7709-${stamp}`.toUpperCase(),
          productType: 'simple',
          isConfigurable: false,
          description: 'Simple product priced on its sole active default variant for QA #7709.',
          categoryIds: [categoryId],
        },
      });
      expect(prodRes.status(), await prodRes.text()).toBe(201);
      productId = expectId((await readJsonSafe<{ id?: string }>(prodRes))?.id, 'product id');

      const varRes = await apiRequest(request, 'POST', VARIANTS_PATH, {
        token: adminToken,
        data: {
          productId,
          name: 'Default',
          sku: `QA-7709-DEF-${stamp}`.toUpperCase(),
          isDefault: true,
          isActive: true,
        },
      });
      expect(varRes.status(), await varRes.text()).toBe(201);
      variantId = expectId((await readJsonSafe<{ id?: string }>(varRes))?.id, 'variant id');

      const pkRes = await apiRequest(request, 'POST', PRICE_KINDS_PATH, {
        token: adminToken,
        data: {
          code: `qa_7709_${stamp}`.replace(/-/g, '_').toLowerCase(),
          title: `QA 7709 Price Kind ${stamp}`,
          displayMode: 'including-tax',
        },
      });
      expect(pkRes.status(), await pkRes.text()).toBe(201);
      priceKindId = expectId((await readJsonSafe<{ id?: string }>(pkRes))?.id, 'price kind id');

      // Attach price ONLY to the default variant (matches Catalog -> Products -> Create UI).
      const priceRes = await apiRequest(request, 'POST', PRICES_PATH, {
        token: adminToken,
        data: {
          productId,
          variantId,
          channelId: store.salesChannelId,
          priceKindId,
          currencyCode: 'EUR',
          unitPriceGross: 20,
          taxRate: 23,
        },
      });
      expect(priceRes.status(), await priceRes.text()).toBe(201);

      const cart = await createStorefrontCart(store.hostname);
      cartIds.push(cart.cartId);

      // Add WITHOUT variantId — must succeed with 201 and resolve default variantId at 20.00 gross.
      const addWithoutVariant = await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
        method: 'POST',
        cartToken: cart.token,
        body: { productId, quantity: '2' },
      });
      expect(addWithoutVariant.status, addWithoutVariant.text).toBe(201);
      const firstBody = addWithoutVariant.body as {
        cart: { lines: Array<{ variantId: string | null; quantity: string }>; totals: { grandTotalGrossAmount: number } };
      };
      expect(firstBody.cart.lines).toHaveLength(1);
      expect(firstBody.cart.lines[0].variantId).toBe(variantId);
      expect(Number(firstBody.cart.lines[0].quantity)).toBe(2);
      expect(firstBody.cart.totals.grandTotalGrossAmount).toBe(40);

      // Adding again WITH explicit variantId merges into the exact same line.
      const addWithExplicitVariant = await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
        method: 'POST',
        cartToken: cart.token,
        body: { productId, variantId, quantity: '1' },
      });
      expect(addWithExplicitVariant.status, addWithExplicitVariant.text).toBe(200);
      const mergedBody = addWithExplicitVariant.body as {
        cart: { lines: Array<{ variantId: string | null; quantity: string }>; totals: { grandTotalGrossAmount: number } };
      };
      expect(mergedBody.cart.lines).toHaveLength(1);
      expect(mergedBody.cart.lines[0].variantId).toBe(variantId);
      expect(Number(mergedBody.cart.lines[0].quantity)).toBe(3);
      expect(mergedBody.cart.totals.grandTotalGrossAmount).toBe(60);

      // Bulk add without variantId on a fresh cart also resolves the sole active default variant.
      const bulkCart = await createStorefrontCart(store.hostname);
      cartIds.push(bulkCart.cartId);
      const bulkAdd = await cartStorefrontRequest(store.hostname, CART_LINES_BULK_PATH, {
        method: 'POST',
        cartToken: bulkCart.token,
        body: { lines: [{ productId, quantity: '2' }] },
      });
      expect(bulkAdd.status, bulkAdd.text).toBe(200);
      const bulkBody = bulkAdd.body as {
        cart: { lines: Array<{ variantId: string | null; quantity: string }>; totals: { grandTotalGrossAmount: number } };
      };
      expect(bulkBody.cart.lines).toHaveLength(1);
      expect(bulkBody.cart.lines[0].variantId).toBe(variantId);
      expect(Number(bulkBody.cart.lines[0].quantity)).toBe(2);
      expect(bulkBody.cart.totals.grandTotalGrossAmount).toBe(40);

      // Negative control: a product with 2 active variants must NOT silently pick a variant when variantId is omitted.
      const multiProdRes = await apiRequest(request, 'POST', PRODUCTS_PATH, {
        token: adminToken,
        data: {
          title: `QA 7709 Two Variants ${stamp}`,
          handle: `qa-7709-multi-${stamp}`.toLowerCase(),
          sku: `QA-7709-M-${stamp}`.toUpperCase(),
          productType: 'simple',
          isConfigurable: false,
          description: 'Negative control with two active variants for QA #7709.',
          categoryIds: [categoryId],
        },
      });
      expect(multiProdRes.status(), await multiProdRes.text()).toBe(201);
      multiProductId = expectId((await readJsonSafe<{ id?: string }>(multiProdRes))?.id, 'multi product id');

      for (const [index, isDefault] of [true, false].entries()) {
        const mvRes = await apiRequest(request, 'POST', VARIANTS_PATH, {
          token: adminToken,
          data: {
            productId: multiProductId,
            name: `Option ${index + 1}`,
            sku: `QA-7709-M${index + 1}-${stamp}`.toUpperCase(),
            isDefault,
            isActive: true,
          },
        });
        expect(mvRes.status(), await mvRes.text()).toBe(201);
        const mvId = expectId((await readJsonSafe<{ id?: string }>(mvRes))?.id, 'multi variant id');
        const mpRes = await apiRequest(request, 'POST', PRICES_PATH, {
          token: adminToken,
          data: {
            productId: multiProductId,
            variantId: mvId,
            channelId: store.salesChannelId,
            priceKindId,
            currencyCode: 'EUR',
            unitPriceGross: 25 + index,
            taxRate: 23,
          },
        });
        expect(mpRes.status(), await mpRes.text()).toBe(201);
      }

      const ambiguousAdd = await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
        method: 'POST',
        cartToken: bulkCart.token,
        body: { productId: multiProductId, quantity: '1' },
      });
      expect(ambiguousAdd.status, ambiguousAdd.text).toBe(422);
    } finally {
      for (const id of cartIds) await deleteCartRowIfExists(id);
      if (multiProductId) await apiRequest(request, 'DELETE', `${PRODUCTS_PATH}?id=${encodeURIComponent(multiProductId)}`, { token: adminToken }).catch(() => undefined);
      if (productId) await apiRequest(request, 'DELETE', `${PRODUCTS_PATH}?id=${encodeURIComponent(productId)}`, { token: adminToken }).catch(() => undefined);
      if (priceKindId) await apiRequest(request, 'DELETE', `${PRICE_KINDS_PATH}?id=${encodeURIComponent(priceKindId)}`, { token: adminToken }).catch(() => undefined);
      if (categoryId) await apiRequest(request, 'DELETE', `${CATEGORIES_PATH}?id=${encodeURIComponent(categoryId)}`, { token: adminToken }).catch(() => undefined);
      await cleanupCartStorefrontFixture(request, adminToken, store);
    }
  });
});
