import { expect, test } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  CART_LINES_PATH,
  PRICES_PATH,
  backdateCartTotalsComputedAt,
  setCatalogPriceAmounts,
  cartStorefrontRequest,
  cleanupCartProductFixture,
  cleanupCartStorefrontFixture,
  createCartProductFixture,
  createCartStorefrontFixture,
  createStorefrontCart,
  updateStoreLocaleAndCurrency,
  uniqueStamp,
  type CartProductFixture,
  type CartStorefrontFixture,
} from './helpers';

/**
 * TC-CART-PRICE-01/02 — §5.2 re-price triggers 3 (currency/locale) and 4 (staleness budget)
 * exercised over real HTTP. Flagged by Step 5.1's own report, built here in Step 5.5 per its
 * explicit brief: a new `backdateCartTotalsComputedAt` helper (same `backdateCart*` pattern
 * as `touchCartUpdatedAt`/`backdateCartLastActivity`/`backdateCartExpiresAt`) for trigger 4,
 * and a currency/locale-changing follow-up request against the same token for trigger 3.
 *
 * **Real-HTTP finding worth recording** (not a bug — a consequence of how the digest this
 * module compares is built elsewhere, in `ecommerce`): `ecommerce/lib/buyerContext.ts`'s
 * `computeStoreContextDigest` hashes `effectiveLocale` and a `priceScopeKey` that itself
 * embeds `currencyCode` (`computePriceScopeKey`). So a REAL `ResolvedCartRouteContext`
 * resolved by `storeContextService.resolve` can never present a currency/locale drift
 * without the `buyerDigest` ALSO differing from whatever the cart last stored — and
 * `detectCartRepriceTrigger`'s own documented precedence (buyer identity > currency > locale
 * > staleness, `lib/triggers.ts`) means trigger 2 always wins the label in that case. TC-
 * CART-PRICE-02a/02b below therefore assert what a real buyer's browser actually observes —
 * a correct re-price, firing once, disclosed as `buyer_context_changed` — rather than a
 * `currency_changed`/`locale_changed` label that is provably unreachable through this route.
 * Trigger 3's own label IS exercised in true isolation (a synthetic `freshContext` whose
 * digest matches the stored cart while only currency or only locale differs — a shape no
 * real `StoreContext` ever produces, but the one `detectCartRepriceTrigger`'s own contract
 * commits to) at the Jest level: `lib/__tests__/triggers.test.ts`'s pure-function tests and
 * `commands/__tests__/cart.test.ts`'s "trigger 3 (currency)"/"trigger 3 (locale)"
 * `cart.get`-level tests (both added in this same step).
 *
 * Trigger 2's OWN isolation (a genuine identity change with nothing else drifted) is also
 * Jest-only here, for a different reason: it requires an authenticated, customer-group-
 * membership-bearing storefront buyer session, which this suite's anonymous
 * `X-Cart-Token`-only fixture does not construct (no helper in this worktree builds one for
 * an authenticated storefront buyer either, checked). Covered in isolation both as a pure-
 * function assertion (`lib/__tests__/triggers.test.ts`) and as a full `cart.get` command-
 * level assertion (`commands/__tests__/cart.test.ts`'s "trigger 2: reprices and discloses a
 * buyer_context_changed..." test, pre-existing from Step 5.1) — see this step's own report
 * for why that is judged sufficient rather than a gap.
 *
 * **Currency/locale/buyer combined synchronization (#11099)**: `commands/cart.ts`'s
 * `buildCartRepriceInputForTrigger` and `applyCartRepriceTriggerFields` derive and persist
 * every changed context field (`buyerDigest`/buyer identity, `currencyCode`, and `locale`)
 * atomically inside the first reprice transaction, resolving effective currency precision
 * and catalog prices against the new currency while still disclosing one primary
 * `buyer_context_changed` reason. TC-CART-PRICE-02a/02b/02c below verify that the first
 * storefront GET updates `currencyCode` and `locale` together with line prices/totals and
 * that an immediate second unchanged GET performs no additional repricing.
 *
 * Source: .ai/specs/2026-08-14-cart-module.md §5.2, §14 "Re-pricing triggers".
 */
test.describe('TC-CART-PRICE-01/02: re-price triggers 3 and 4 over real HTTP', () => {
  test.describe.configure({ timeout: 120_000 });

  let store: CartStorefrontFixture;
  let product: CartProductFixture;
  let token: string;

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request, 'admin');
    store = await createCartStorefrontFixture(request, token, {});
    product = await createCartProductFixture(request, token, {
      stamp: uniqueStamp(),
      label: 'price',
      salesChannelId: store.salesChannelId,
      taxRate: 20,
    });
    // Add a USD catalog price alongside the fixture's EUR price so currency switches
    // from EUR -> USD resolve a real USD price row on the first reprice (#11099).
    const usdRes = await apiRequest(request, 'POST', PRICES_PATH, {
      token,
      data: {
        productId: product.productId,
        channelId: store.salesChannelId,
        priceKindId: product.priceKindId,
        currencyCode: 'USD',
        unitPriceNet: 15,
        unitPriceGross: 18,
        taxRate: 20,
      },
    });
    expect(usdRes.status(), `USD price fixture should return 201 (${await usdRes.text()})`).toBe(201);
  });

  test.afterAll(async ({ request }) => {
    await cleanupCartProductFixture(request, token, product);
    await cleanupCartStorefrontFixture(request, token, store);
  });

  // TC-CART-PRICE-01: two GETs inside the staleness budget leave `updated_at` unchanged and
  // disclose no re-price; a GET past the budget re-prices and discloses `stale_snapshot`.
  test('TC-CART-PRICE-01: trigger 4 — staleness fires alone once the budget elapses, never before', async () => {
    const cart = await createStorefrontCart(store.hostname);
    await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
      method: 'POST',
      cartToken: cart.token,
      body: { productId: product.productId, quantity: '1' },
    });

    const first = await cartStorefrontRequest(store.hostname, '/api/cart/current', { method: 'GET', cartToken: cart.token });
    expect(first.status, first.text).toBe(200);
    const firstBody = first.body as { cart: { updatedAt: string }; versionBumpReason?: string };
    expect(firstBody.versionBumpReason).toBeUndefined();
    const updatedAtAfterFirstGet = firstBody.cart.updatedAt;

    // Second GET, still inside the default 30-minute budget: no trigger, no write.
    const second = await cartStorefrontRequest(store.hostname, '/api/cart/current', { method: 'GET', cartToken: cart.token });
    expect(second.status, second.text).toBe(200);
    const secondBody = second.body as { cart: { updatedAt: string }; versionBumpReason?: string; priceChanges?: unknown };
    expect(secondBody.versionBumpReason).toBeUndefined();
    expect(secondBody.priceChanges).toBeUndefined();
    expect(secondBody.cart.updatedAt).toBe(updatedAtAfterFirstGet);

    // Push the snapshot 31 minutes stale — past the default 30-minute
    // `CART_PRICE_STALENESS_MINUTES` budget — with nothing else (digest/currency/locale)
    // drifted, isolating trigger 4.
    const thirtyOneMinutesAgo = new Date(Date.now() - 31 * 60 * 1000).toISOString();
    await backdateCartTotalsComputedAt(cart.cartId, thirtyOneMinutesAgo);
    // `priceChanges` lists only lines whose price actually changed (§5.3, TC-CART-PRICE-07).
    await setCatalogPriceAmounts(product.priceId, '11', '13.2');

    try {
      const third = await cartStorefrontRequest(store.hostname, '/api/cart/current', { method: 'GET', cartToken: cart.token });
      expect(third.status, third.text).toBe(200);
      const thirdBody = third.body as { versionBumpReason?: string; priceChanges?: Array<{ reason: string }> };
      expect(thirdBody.versionBumpReason).toBe('repricing');
      expect(thirdBody.priceChanges).toEqual([expect.objectContaining({ reason: 'stale_snapshot' })]);
    } finally {
      await setCatalogPriceAmounts(product.priceId, '10', '12');
    }
  });

  // TC-CART-PRICE-02: real currency, locale, and combined currency+locale changes each
  // synchronize the cart's persisted context, re-price lines/totals against the effective
  // currency in one transaction, disclose a single repricing version bump, and leave an
  // immediate unchanged second GET free of further repricing (#11099).
  test('TC-CART-PRICE-02a: a real store currency change updates currencyCode and re-prices in the first GET (#11099)', async ({ request }) => {
    const cart = await createStorefrontCart(store.hostname);
    await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
      method: 'POST',
      cartToken: cart.token,
      body: { productId: product.productId, quantity: '1' },
    });
    const baseline = await cartStorefrontRequest(store.hostname, '/api/cart/current', { method: 'GET', cartToken: cart.token });
    expect((baseline.body as { cart: { currencyCode: string } }).cart.currencyCode).toBe('EUR');

    try {
      await updateStoreLocaleAndCurrency(request, token, store.storeId, { defaultCurrencyCode: 'USD' });

      const response = await cartStorefrontRequest(store.hostname, '/api/cart/current', { method: 'GET', cartToken: cart.token });
      expect(response.status, response.text).toBe(200);
      const body = response.body as {
        cart: { currencyCode: string; locale: string; updatedAt: string };
        versionBumpReason?: string;
        priceChanges?: Array<{ reason: string; oldUnitPriceNet: string; newUnitPriceNet: string; oldUnitPriceGross: string; newUnitPriceGross: string }>;
      };
      expect(body.versionBumpReason).toBe('repricing');
      expect(body.priceChanges).toEqual([
        expect.objectContaining({ reason: 'buyer_context_changed' }),
      ]);
      expect(Number(body.priceChanges?.[0]?.oldUnitPriceNet)).toBe(10);
      expect(Number(body.priceChanges?.[0]?.newUnitPriceNet)).toBe(15);
      expect(Number(body.priceChanges?.[0]?.oldUnitPriceGross)).toBe(12);
      expect(Number(body.priceChanges?.[0]?.newUnitPriceGross)).toBe(18);
      expect(body.cart.currencyCode).toBe('USD');
      expect(body.cart.locale).toBe('en');

      // Second immediate unchanged GET performs no additional repricing.
      const followUp = await cartStorefrontRequest(store.hostname, '/api/cart/current', { method: 'GET', cartToken: cart.token });
      expect(followUp.status, followUp.text).toBe(200);
      const followUpBody = followUp.body as { cart: { currencyCode: string; updatedAt: string }; versionBumpReason?: string; priceChanges?: unknown };
      expect(followUpBody.versionBumpReason).toBeUndefined();
      expect(followUpBody.priceChanges).toBeUndefined();
      expect(followUpBody.cart.currencyCode).toBe('USD');
      expect(followUpBody.cart.updatedAt).toBe(body.cart.updatedAt);
    } finally {
      await updateStoreLocaleAndCurrency(request, token, store.storeId, { defaultCurrencyCode: 'EUR' });
    }
  });

  test('TC-CART-PRICE-02b: a real resolved-locale change updates locale and re-prices in the first GET (#11099)', async ({ request }) => {
    const cart = await createStorefrontCart(store.hostname);
    await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
      method: 'POST',
      cartToken: cart.token,
      body: { productId: product.productId, quantity: '1' },
    });
    const baseline = await cartStorefrontRequest(store.hostname, '/api/cart/current', { method: 'GET', cartToken: cart.token });
    expect((baseline.body as { cart: { locale: string; currencyCode: string } }).cart.locale).toBe('en');

    await updateStoreLocaleAndCurrency(request, token, store.storeId, { supportedLocales: ['en', 'de'] });
    await setCatalogPriceAmounts(product.priceId, '11', '13.2');

    // `?locale=de` is honored only because it is now in `store.supportedLocales` — the
    // currency stays untouched.
    const response = await cartStorefrontRequest(store.hostname, '/api/cart/current?locale=de', {
      method: 'GET',
      cartToken: cart.token,
    }).finally(() => setCatalogPriceAmounts(product.priceId, '10', '12'));
    expect(response.status, response.text).toBe(200);
    const body = response.body as {
      cart: { currencyCode: string; locale: string; updatedAt: string };
      versionBumpReason?: string;
      priceChanges?: Array<{ reason: string; oldUnitPriceNet: string; newUnitPriceNet: string; oldUnitPriceGross: string; newUnitPriceGross: string }>;
    };
    expect(body.versionBumpReason).toBe('repricing');
    expect(body.priceChanges).toEqual([
      expect.objectContaining({ reason: 'buyer_context_changed' }),
    ]);
    expect(Number(body.priceChanges?.[0]?.oldUnitPriceNet)).toBe(10);
    expect(Number(body.priceChanges?.[0]?.newUnitPriceNet)).toBe(11);
    expect(Number(body.priceChanges?.[0]?.oldUnitPriceGross)).toBe(12);
    expect(Number(body.priceChanges?.[0]?.newUnitPriceGross)).toBe(13.2);
    expect(body.cart.locale).toBe('de');
    expect(body.cart.currencyCode).toBe('EUR');

    const followUp = await cartStorefrontRequest(store.hostname, '/api/cart/current?locale=de', {
      method: 'GET',
      cartToken: cart.token,
    });
    expect(followUp.status, followUp.text).toBe(200);
    const followUpBody = followUp.body as { cart: { locale: string; updatedAt: string }; versionBumpReason?: string; priceChanges?: unknown };
    expect(followUpBody.versionBumpReason).toBeUndefined();
    expect(followUpBody.priceChanges).toBeUndefined();
    expect(followUpBody.cart.locale).toBe('de');
    expect(followUpBody.cart.updatedAt).toBe(body.cart.updatedAt);
  });

  test('TC-CART-PRICE-02c: a combined currency + locale change syncs both in a single repricing bump (#11099)', async ({ request }) => {
    const cart = await createStorefrontCart(store.hostname);
    await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
      method: 'POST',
      cartToken: cart.token,
      body: { productId: product.productId, quantity: '1' },
    });

    try {
      await updateStoreLocaleAndCurrency(request, token, store.storeId, {
        defaultCurrencyCode: 'USD',
        supportedLocales: ['en', 'de'],
      });

      const response = await cartStorefrontRequest(store.hostname, '/api/cart/current?locale=de', {
        method: 'GET',
        cartToken: cart.token,
      });
      expect(response.status, response.text).toBe(200);
      const body = response.body as {
        cart: { currencyCode: string; locale: string; updatedAt: string };
        versionBumpReason?: string;
        priceChanges?: Array<{ reason: string; newUnitPriceNet: string; newUnitPriceGross: string }>;
      };
      expect(body.versionBumpReason).toBe('repricing');
      expect(body.priceChanges).toEqual([
        expect.objectContaining({ reason: 'buyer_context_changed' }),
      ]);
      expect(Number(body.priceChanges?.[0]?.newUnitPriceNet)).toBe(15);
      expect(Number(body.priceChanges?.[0]?.newUnitPriceGross)).toBe(18);
      expect(body.cart.currencyCode).toBe('USD');
      expect(body.cart.locale).toBe('de');

      const followUp = await cartStorefrontRequest(store.hostname, '/api/cart/current?locale=de', {
        method: 'GET',
        cartToken: cart.token,
      });
      expect(followUp.status, followUp.text).toBe(200);
      const followUpBody = followUp.body as { cart: { currencyCode: string; locale: string; updatedAt: string }; versionBumpReason?: string; priceChanges?: unknown };
      expect(followUpBody.versionBumpReason).toBeUndefined();
      expect(followUpBody.priceChanges).toBeUndefined();
      expect(followUpBody.cart.currencyCode).toBe('USD');
      expect(followUpBody.cart.locale).toBe('de');
      expect(followUpBody.cart.updatedAt).toBe(body.cart.updatedAt);
    } finally {
      await updateStoreLocaleAndCurrency(request, token, store.storeId, { defaultCurrencyCode: 'EUR' });
    }
  });

  // Control for the gate's "no other action re-prices" half: a plain add on a brand-new
  // cart, with nothing drifted and well inside the staleness budget, discloses neither
  // `priceChanges` nor `versionBumpReason` — none of triggers 1-4 apply to it.
  test('TC-CART-PRICE-CONTROL: an ordinary lines.add with nothing drifted never discloses a re-price', async () => {
    const cart = await createStorefrontCart(store.hostname);
    const response = await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
      method: 'POST',
      cartToken: cart.token,
      body: { productId: product.productId, quantity: '1' },
    });
    expect(response.status, response.text).toBe(201);
    const body = response.body as { versionBumpReason?: string; priceChanges?: unknown };
    expect(body.versionBumpReason).toBeUndefined();
    expect(body.priceChanges).toBeUndefined();
  });
});
