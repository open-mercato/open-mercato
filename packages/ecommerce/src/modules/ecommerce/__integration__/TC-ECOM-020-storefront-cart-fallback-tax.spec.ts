import { expect, test } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import {
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  CART_CURRENT_PATH,
  CART_LINES_PATH,
  cartLinePath,
  cartStorefrontRequest,
  createStorefrontCart,
  deleteCartRowIfExists,
} from '@open-mercato/cart/modules/cart/__integration__/helpers';
import {
  cleanupSecondTenantActor,
  cleanupStorefrontFixture,
  createPriceKindFixture,
  createSecondTenantActor,
  createStorefrontFixture,
  uniqueStamp,
  type SecondTenantActor,
  type StorefrontFixture,
} from './helpers';
import {
  cleanupStorefrontCatalogFixtures,
  createCategoryFixture,
  createPriceRowFixture,
  createProductFixture,
  createStorefrontFixtureTracker,
  getStorefrontProduct,
  getStorefrontProducts,
  itemPrice,
} from './storefrontCatalogHelpers';

export const integrationMeta = { dependsOnModules: ['cart', 'catalog', 'customer_accounts', 'sales'] };

const TAX_RATES_PATH = '/api/sales/tax-rates';
const NET_UNIT_PRICE = 1.031;
const GROSS_UNIT_PRICE = 1.0826;

test('TC-ECOM-020: storefront and cart agree on channel fallback tax for a net-only price', async ({ request }) => {
  test.setTimeout(240_000);
  const superadminToken = await getAuthToken(request, 'superadmin');
  const tracker = createStorefrontFixtureTracker();
  const taxRateIds: string[] = [];
  let actor: SecondTenantActor | null = null;
  let store: StorefrontFixture | null = null;
  let cartId: string | null = null;

  try {
    const stamp = uniqueStamp();
    actor = await createSecondTenantActor(request, superadminToken, stamp, [
      'ecommerce.*', 'sales.*', 'catalog.*', 'customer_accounts.*',
    ]);
    const { token } = actor;
    const priceKindId = await createPriceKindFixture(request, token, {
      stamp,
      suffix: 'fallback-tax',
      displayMode: 'including-tax',
    });
    tracker.priceKindIds.push(priceKindId);
    const categoryId = await createCategoryFixture(request, token, tracker, { name: `QA ECOM 020 ${stamp}` });
    store = await createStorefrontFixture(request, token, {
      stamp,
      channelPriceKindId: priceKindId,
      channelAssortmentScope: { categoryIds: [categoryId] },
    });

    for (const [label, rate, channelId] of [
      ['general', '12', undefined],
      ['channel', '5', store.salesChannelId],
    ] as const) {
      const response = await apiRequest(request, 'POST', TAX_RATES_PATH, {
        token,
        data: {
          name: `QA ECOM 020 ${label} ${stamp}`,
          code: `qa-ecom-020-${label}-${stamp}`,
          rate,
          channelId,
          priority: label === 'general' ? 10 : 0,
        },
      });
      expect(response.status(), await response.text()).toBe(201);
      const body = await readJsonSafe<{ id?: string }>(response);
      taxRateIds.push(expectId(body?.id, 'Expected a tax rate fixture ID'));
    }

    const handle = `qa-ecom-020-${stamp}`;
    const productId = await createProductFixture(request, token, tracker, {
      title: `QA ECOM 020 Product ${stamp}`,
      handle,
      sku: `QA-ECOM-020-${stamp}`,
      categoryIds: [categoryId],
    });
    const priceId = await createPriceRowFixture(request, token, tracker, {
      productId,
      priceKindId,
      channelId: store.salesChannelId,
      unitPriceNet: NET_UNIT_PRICE,
      unitPriceGross: GROSS_UNIT_PRICE,
      taxRate: 5,
    });
    const { tenantId, organizationId } = store;
    await withClient(async (client) => {
      const result = await client.query(
        'update catalog_product_variant_prices set unit_price_gross = null, tax_rate = null where id = $1 and tenant_id = $2 and organization_id = $3',
        [priceId, tenantId, organizationId],
      );
      expect(result.rowCount).toBe(1);
    });

    const detail = await getStorefrontProduct(store.hostname, handle);
    expect(detail.status, detail.text).toBe(200);
    expect(detail.detail?.price).toMatchObject({ amount: GROSS_UNIT_PRICE, displayMode: 'gross' });

    const list = await getStorefrontProducts(store.hostname);
    expect(list.status, list.text).toBe(200);
    expect(itemPrice(list.list, productId)?.amount).toBe(GROSS_UNIT_PRICE);

    const cart = await createStorefrontCart(store.hostname);
    cartId = cart.cartId;
    const added = await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
      method: 'POST',
      cartToken: cart.token,
      body: { productId, quantity: '2' },
    });
    expect(added.status, added.text).toBe(201);

    const current = await cartStorefrontRequest(store.hostname, CART_CURRENT_PATH, { method: 'GET', cartToken: cart.token });
    expect(current.status, current.text).toBe(200);
    expect(current.body).toMatchObject({
      cart: {
        lines: [{ unitPriceNet: String(NET_UNIT_PRICE), unitPriceGross: String(GROSS_UNIT_PRICE) }],
        totals: {
          subtotalNetAmountExact: '2.062',
          taxTotalAmountExact: '0.1031',
          subtotalGrossAmountExact: '2.1651',
        },
      },
    });
    const view = current.body as { cart: { lines: Array<{ id: string }> } };
    const removed = await cartStorefrontRequest(store.hostname, cartLinePath(view.cart.lines[0].id), {
      method: 'DELETE',
      cartToken: cart.token,
    });
    expect(removed.status, removed.text).toBe(200);

    const empty = await cartStorefrontRequest(store.hostname, CART_CURRENT_PATH, { method: 'GET', cartToken: cart.token });
    expect(empty.status, empty.text).toBe(200);
    expect(empty.body).toMatchObject({ cart: { lines: [], totals: { subtotalGrossAmount: 0 } } });
  } finally {
    if (cartId) await deleteCartRowIfExists(cartId);
    if (actor) {
      for (const id of taxRateIds) await deleteGeneralEntityIfExists(request, actor.token, TAX_RATES_PATH, id);
      await cleanupStorefrontCatalogFixtures(request, actor.token, tracker);
      await cleanupStorefrontFixture(request, actor.token, store);
    }
    await cleanupSecondTenantActor(request, superadminToken, actor);
  }
});
