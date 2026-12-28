import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  CART_CURRENT_PATH,
  CART_LINES_BULK_PATH,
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
  readCartPromotionApplications,
  touchCartUpdatedAt,
  uniqueStamp,
  type CartProductFixture,
  type CartStorefrontFixture,
} from './helpers';

/**
 * TC-CART-PROM-06 (#13920): free gift (`ADD_FREE_ITEM`) line quantities stay synced with
 * promotion re-evaluations across add, lower, raise to cap, bulk add, remove, code-bearing
 * zero-effect preservation, and failed/retried mutations through the real promotion engine,
 * PostgreSQL transaction flush, and `/api/cart/current/*` serialization boundary.
 */
export const integrationMeta = {
  dependsOnModules: ['catalog', 'customer_accounts', 'ecommerce', 'promotions', 'sales'],
};

const PROMOTIONS_PATH = '/api/promotions';
const CODES_PATH = '/api/promotions/codes';
const OPTIMISTIC_LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at';

type PromotionFixture = { id: string; updatedAt: string; rootGroupId: string };
type CodeFixture = { id: string; code: string };

type CartLineTotalsBody = {
  line?: { quantity?: number | string; currencyCode?: string };
  netAmount?: number;
  grossAmount?: number;
  taxAmount?: number;
  discountAmount?: number;
};

type CartLineBody = {
  id: string;
  productId: string;
  variantId: string | null;
  quantity: string;
  unitPriceNet: string | null;
  unitPriceGross: string | null;
  taxRate: string | null;
  discountTotalNet: string | null;
  origin: 'customer' | 'promotion';
  promotionId: string | null;
  lineTotals: CartLineTotalsBody | null;
};

type AppliedPromotionBody = {
  promotionId: string;
  promotionName: string;
  code: string | null;
  scope: 'order' | 'line';
  cartLineId: string | null;
  amountNet: string | null;
  amountGross: string | null;
};

type CartTotalsBody = {
  subtotalNetAmount?: number;
  subtotalGrossAmount?: number;
  discountTotalAmount?: number;
  taxTotalAmount?: number;
  grandTotalNetAmount?: number;
  grandTotalGrossAmount?: number;
};

type CartEnvelopeBody = {
  cart: {
    updatedAt: string;
    currencyCode: string;
    lines: CartLineBody[];
    totals: CartTotalsBody;
    promotions: AppliedPromotionBody[];
    itemCount: number;
    lineCount: number;
  };
};

async function createActivePromotion(
  request: APIRequestContext,
  token: string,
  overrides: Record<string, unknown>,
): Promise<PromotionFixture> {
  const stamp = uniqueStamp();
  const createResponse = await apiRequest(request, 'POST', PROMOTIONS_PATH, {
    token,
    data: { name: `QA Gift Sync Promo ${stamp}`, order: 0, active: true, eligibleCurrencies: ['EUR'], ...overrides },
  });
  expect(createResponse.status(), `promotion create should be 201 (${await createResponse.text()})`).toBe(201);
  const id = expectId((await readJsonSafe<{ id?: string }>(createResponse))?.id, 'promotion create should return an id');

  const detailResponse = await apiRequest(request, 'GET', `${PROMOTIONS_PATH}/${id}`, { token });
  expect(detailResponse.status()).toBe(200);
  const detail = await readJsonSafe<{ updatedAt: string; ruleGroupTree: { id: string } | null }>(detailResponse);
  const rootGroupId = detail?.ruleGroupTree?.id;
  expect(typeof rootGroupId === 'string' && rootGroupId.length > 0, 'promotion must have a root rule group').toBe(true);

  return { id, updatedAt: detail!.updatedAt, rootGroupId: rootGroupId as string };
}

async function putPromotionTree(
  request: APIRequestContext,
  token: string,
  promotion: PromotionFixture,
  root: Record<string, unknown>,
): Promise<void> {
  const response = await apiRequest(request, 'PUT', `${PROMOTIONS_PATH}/${promotion.id}/tree`, {
    token,
    data: { updatedAt: promotion.updatedAt, root: { id: promotion.rootGroupId, operator: 'and', sortOrder: 0, children: [], ...root } },
  });
  expect(response.status(), `tree PUT should succeed (${await response.text()})`).toBe(200);
}

async function deletePromotionIfExists(request: APIRequestContext, token: string | null, id: string | null): Promise<void> {
  if (!token || !id) return;
  await apiRequest(request, 'DELETE', `${PROMOTIONS_PATH}?id=${encodeURIComponent(id)}`, { token }).catch(() => undefined);
}

async function createStaticCode(request: APIRequestContext, token: string): Promise<CodeFixture> {
  const stamp = uniqueStamp();
  const code = `QA-GIFT-${stamp}`.toUpperCase();
  const response = await apiRequest(request, 'POST', CODES_PATH, {
    token,
    data: { name: `QA Gift Sync Code ${stamp}`, type: 'static', code, usage: 'single', active: true },
  });
  expect(response.status(), `code create should be 201 (${await response.text()})`).toBe(201);
  const id = expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'code create should return an id');
  return { id, code };
}

async function deleteCodeIfExists(request: APIRequestContext, token: string | null, id: string | null): Promise<void> {
  if (!token || !id) return;
  await apiRequest(request, 'DELETE', `${CODES_PATH}?id=${encodeURIComponent(id)}`, { token }).catch(() => undefined);
}

async function fetchFreshCart(hostname: string, cartToken: string): Promise<CartEnvelopeBody['cart']> {
  const response = await cartStorefrontRequest(hostname, CART_CURRENT_PATH, { method: 'GET', cartToken });
  expect(response.status, `GET ${CART_CURRENT_PATH}: ${response.text}`).toBe(200);
  return (response.body as CartEnvelopeBody).cart;
}

function assertGiftLineState(
  cart: CartEnvelopeBody['cart'],
  expected: {
    promotionId: string;
    productId: string;
    quantity: number;
    expectedId?: string;
  },
): CartLineBody {
  const giftLines = cart.lines.filter((line) => line.origin === 'promotion');
  expect(giftLines, `expected exactly one gift line, got ${JSON.stringify(giftLines)}`).toHaveLength(1);
  const [gift] = giftLines;
  if (expected.expectedId !== undefined) {
    expect(gift.id, 'gift line identity must remain stable across in-place updates').toBe(expected.expectedId);
  }
  expect(gift.promotionId).toBe(expected.promotionId);
  expect(gift.productId).toBe(expected.productId);
  expect(Number(gift.quantity)).toBe(expected.quantity);
  expect(Number(gift.unitPriceNet ?? 'NaN')).toBe(0);
  expect(Number(gift.unitPriceGross ?? 'NaN')).toBe(0);
  expect(gift.taxRate).toBeNull();
  expect(gift.discountTotalNet).toBeNull();
  expect(gift.lineTotals).toBeTruthy();
  expect(Number(gift.lineTotals?.line?.quantity ?? NaN)).toBe(expected.quantity);
  expect(gift.lineTotals?.line?.currencyCode).toBe(cart.currencyCode);
  expect(Number(gift.lineTotals?.netAmount ?? NaN)).toBe(0);
  expect(Number(gift.lineTotals?.grossAmount ?? NaN)).toBe(0);
  expect(Number(gift.lineTotals?.taxAmount ?? NaN)).toBe(0);
  expect(Number(gift.lineTotals?.discountAmount ?? NaN)).toBe(0);
  return gift;
}

function assertCartTotals(cart: CartEnvelopeBody['cart'], expectedNet: number, expectedGross: number): void {
  expect(Number(cart.totals.grandTotalNetAmount ?? NaN)).toBeCloseTo(expectedNet, 4);
  expect(Number(cart.totals.grandTotalGrossAmount ?? NaN)).toBeCloseTo(expectedGross, 4);
  expect(Number(cart.totals.taxTotalAmount ?? NaN)).toBeCloseTo(expectedGross - expectedNet, 4);
}

test.describe('TC-CART-PROM-06: free gift line quantities stay synced with promotion evaluations', () => {
  test.describe.configure({ timeout: 120_000 });

  let adminToken: string;
  let store: CartStorefrontFixture;
  let paidProduct: CartProductFixture;
  let codeTriggerProduct: CartProductFixture;
  let giftProduct: CartProductFixture;
  let autoPromotionId: string | null = null;
  let codePromotionId: string | null = null;
  let codeId: string | null = null;
  let codeString = '';

  test.beforeAll(async ({ request }) => {
    adminToken = await getAuthToken(request, 'admin');
    const stamp = uniqueStamp();
    store = await createCartStorefrontFixture(request, adminToken, {});
    paidProduct = await createCartProductFixture(request, adminToken, {
      stamp,
      label: 'gift-paid',
      salesChannelId: store.salesChannelId,
      grossPrice: { unitPriceGross: 12, taxRate: 20 },
    });
    codeTriggerProduct = await createCartProductFixture(request, adminToken, {
      stamp,
      label: 'gift-code-trigger',
      salesChannelId: store.salesChannelId,
      grossPrice: { unitPriceGross: 12, taxRate: 20 },
    });
    giftProduct = await createCartProductFixture(request, adminToken, {
      stamp,
      label: 'gift-reward',
      salesChannelId: store.salesChannelId,
      grossPrice: { unitPriceGross: 6, taxRate: 20 },
    });

    // Automatic Buy-1-Get-1-Free capped at 100 applications:
    // add 100 paid -> 100 free; lower to 1 -> 1 free; raise/bulk-add past 100 -> capped at 100; remove -> removed.
    const autoPromo = await createActivePromotion(request, adminToken, {
      name: `QA Gift Sync Auto ${stamp}`,
      cumulative: true,
    });
    autoPromotionId = autoPromo.id;
    await putPromotionTree(request, adminToken, autoPromo, {
      rules: [{ ruleType: 'product', config: { productId: paidProduct.productId, variantId: null, quantity: 1, operator: 'gte' } }],
      benefits: [
        {
          benefitType: 'buy_x_get_y',
          appliesTo: 'unit',
          config: {
            triggerProductId: paidProduct.productId,
            triggerCategoryId: null,
            triggerQuantity: 1,
            rewardProductId: giftProduct.productId,
            rewardVariantId: null,
            rewardQuantity: 1,
            discountType: 'percentage',
            value: '100',
            maxApplications: 100,
            maxDiscount: null,
            labels: { en: 'Buy 1 Get 1 Free' },
          },
        },
      ],
    });

    // Code-bearing Buy-2-Get-1-Free promotion: when code is applied and qualifying quantity drops
    // below 2, the promotion matches its code rule but emits zero effects (0 free items) — the
    // entered-code application row must survive zeroed and reactivate once quantity >= 2 again.
    const code = await createStaticCode(request, adminToken);
    codeId = code.id;
    codeString = code.code;
    const codedPromo = await createActivePromotion(request, adminToken, {
      name: `QA Gift Sync Coded ${stamp}`,
      cumulative: true,
    });
    codePromotionId = codedPromo.id;
    await putPromotionTree(request, adminToken, codedPromo, {
      rules: [{ ruleType: 'code', config: { codeId } }],
      benefits: [
        {
          benefitType: 'buy_x_get_y',
          appliesTo: 'unit',
          config: {
            triggerProductId: codeTriggerProduct.productId,
            triggerCategoryId: null,
            triggerQuantity: 2,
            rewardProductId: giftProduct.productId,
            rewardVariantId: null,
            rewardQuantity: 1,
            discountType: 'percentage',
            value: '100',
            maxApplications: 5,
            maxDiscount: null,
            labels: { en: 'Code Buy 2 Get 1 Free' },
          },
        },
      ],
    });
  });

  test.afterAll(async ({ request }) => {
    await deletePromotionIfExists(request, adminToken, autoPromotionId);
    await deletePromotionIfExists(request, adminToken, codePromotionId);
    await deleteCodeIfExists(request, adminToken, codeId);
    await cleanupCartProductFixture(request, adminToken, paidProduct);
    await cleanupCartProductFixture(request, adminToken, codeTriggerProduct);
    await cleanupCartProductFixture(request, adminToken, giftProduct);
    await cleanupCartStorefrontFixture(request, adminToken, store);
  });

  test('add 100 -> lower to 1 -> raise to cap -> bulk add past cap -> remove keeps gift synced and identity stable', async () => {
    const cart = await createStorefrontCart(store.hostname);
    try {
      // 1. Add 100 paid units -> 100 free gifts persisted.
      const addRes = await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
        method: 'POST',
        cartToken: cart.token,
        body: { productId: paidProduct.productId, quantity: '100' },
      });
      expect(addRes.status, addRes.text).toBe(201);

      const afterAdd = await fetchFreshCart(store.hostname, cart.token);
      const paidLine = afterAdd.lines.find((line) => line.origin === 'customer' && line.productId === paidProduct.productId);
      expect(paidLine).toBeTruthy();
      expect(Number(paidLine!.quantity)).toBe(100);
      const initialGift = assertGiftLineState(afterAdd, {
        promotionId: autoPromotionId!,
        productId: giftProduct.productId,
        quantity: 100,
      });
      assertCartTotals(afterAdd, 1000, 1200);

      // 2. Lower paid quantity from 100 -> 1 -> kept gift shrinks to 1 with the SAME line id.
      const lowerRes = await cartStorefrontRequest(store.hostname, cartLinePath(paidLine!.id), {
        method: 'PATCH',
        cartToken: cart.token,
        body: { quantity: '1' },
      });
      expect(lowerRes.status, lowerRes.text).toBe(200);

      const afterLower = await fetchFreshCart(store.hostname, cart.token);
      const paidAfterLower = afterLower.lines.find((line) => line.id === paidLine!.id);
      expect(Number(paidAfterLower?.quantity)).toBe(1);
      assertGiftLineState(afterLower, {
        promotionId: autoPromotionId!,
        productId: giftProduct.productId,
        quantity: 1,
        expectedId: initialGift.id,
      });
      assertCartTotals(afterLower, 10, 12);

      // 3. Raise paid quantity to the promotion cap (100) -> kept gift grows to 100, same id.
      const raiseRes = await cartStorefrontRequest(store.hostname, cartLinePath(paidLine!.id), {
        method: 'PATCH',
        cartToken: cart.token,
        body: { quantity: '100' },
      });
      expect(raiseRes.status, raiseRes.text).toBe(200);

      const afterRaise = await fetchFreshCart(store.hostname, cart.token);
      assertGiftLineState(afterRaise, {
        promotionId: autoPromotionId!,
        productId: giftProduct.productId,
        quantity: 100,
        expectedId: initialGift.id,
      });
      assertCartTotals(afterRaise, 1000, 1200);

      // 4. Lower to 2 then bulk-add 150 (paid = 152 > cap 100) -> gift syncs up to cap 100, same id.
      const lowerTo2Res = await cartStorefrontRequest(store.hostname, cartLinePath(paidLine!.id), {
        method: 'PATCH',
        cartToken: cart.token,
        body: { quantity: '2' },
      });
      expect(lowerTo2Res.status, lowerTo2Res.text).toBe(200);
      const afterLower2 = await fetchFreshCart(store.hostname, cart.token);
      assertGiftLineState(afterLower2, {
        promotionId: autoPromotionId!,
        productId: giftProduct.productId,
        quantity: 2,
        expectedId: initialGift.id,
      });

      const bulkRes = await cartStorefrontRequest(store.hostname, CART_LINES_BULK_PATH, {
        method: 'POST',
        cartToken: cart.token,
        body: { lines: [{ productId: paidProduct.productId, quantity: '150' }] },
      });
      expect(bulkRes.status, bulkRes.text).toBe(200);

      const afterBulk = await fetchFreshCart(store.hostname, cart.token);
      const paidAfterBulk = afterBulk.lines.find((line) => line.id === paidLine!.id);
      expect(Number(paidAfterBulk?.quantity)).toBe(152);
      assertGiftLineState(afterBulk, {
        promotionId: autoPromotionId!,
        productId: giftProduct.productId,
        quantity: 100,
        expectedId: initialGift.id,
      });
      assertCartTotals(afterBulk, 1520, 1824);

      // 5. Remove paid line -> gift line removed and totals zeroed.
      const removeRes = await cartStorefrontRequest(store.hostname, cartLinePath(paidLine!.id), {
        method: 'DELETE',
        cartToken: cart.token,
      });
      expect(removeRes.status, removeRes.text).toBe(200);

      const afterRemove = await fetchFreshCart(store.hostname, cart.token);
      expect(afterRemove.lines).toHaveLength(0);
      assertCartTotals(afterRemove, 0, 0);
    } finally {
      await deleteCartRowIfExists(cart.cartId);
    }
  });

  test('code-bearing gift promotion whose effect drops to zero retains one entered-code row and reactivates when qualifying again', async () => {
    const cart = await createStorefrontCart(store.hostname);
    try {
      const addRes = await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
        method: 'POST',
        cartToken: cart.token,
        body: { productId: codeTriggerProduct.productId, quantity: '2' },
      });
      expect(addRes.status, addRes.text).toBe(201);

      const applyRes = await cartStorefrontRequest(store.hostname, CART_PROMOTIONS_PATH, {
        method: 'POST',
        cartToken: cart.token,
        body: { codeString },
      });
      expect(applyRes.status, applyRes.text).toBe(200);

      const afterApply = await fetchFreshCart(store.hostname, cart.token);
      const paidLine = afterApply.lines.find((line) => line.origin === 'customer' && line.productId === codeTriggerProduct.productId)!;
      const giftLine = assertGiftLineState(afterApply, {
        promotionId: codePromotionId!,
        productId: giftProduct.productId,
        quantity: 1,
      });
      const promoEntriesAfterApply = afterApply.promotions.filter((entry) => entry.promotionId === codePromotionId);
      expect(promoEntriesAfterApply).toHaveLength(1);
      expect(promoEntriesAfterApply[0]).toMatchObject({
        promotionId: codePromotionId,
        code: codeString,
        cartLineId: giftLine.id,
      });

      // Lower qualifying quantity from 2 -> 1 so buy_x_get_y produces 0 free units while the code rule still matches.
      const lowerRes = await cartStorefrontRequest(store.hostname, cartLinePath(paidLine.id), {
        method: 'PATCH',
        cartToken: cart.token,
        body: { quantity: '1' },
      });
      expect(lowerRes.status, lowerRes.text).toBe(200);

      const afterZeroEffect = await fetchFreshCart(store.hostname, cart.token);
      expect(afterZeroEffect.lines.filter((line) => line.origin === 'promotion')).toHaveLength(0);
      const promoEntriesZeroed = afterZeroEffect.promotions.filter((entry) => entry.promotionId === codePromotionId);
      expect(promoEntriesZeroed, 'exactly one zeroed entered-code row must survive').toHaveLength(1);
      expect(promoEntriesZeroed[0]).toMatchObject({
        promotionId: codePromotionId,
        code: codeString,
        cartLineId: null,
        amountNet: null,
        amountGross: null,
      });

      const persistedRowsZeroed = (await readCartPromotionApplications(cart.cartId)).filter(
        (row) => row.promotionId === codePromotionId,
      );
      expect(persistedRowsZeroed).toHaveLength(1);
      expect(persistedRowsZeroed[0]).toMatchObject({
        promotionId: codePromotionId,
        cartLineId: null,
        amountNet: null,
        amountGross: null,
      });

      // Raising quantity back to 4 must automatically re-grant 2 gifts using the retained code without re-applying it.
      const raiseRes = await cartStorefrontRequest(store.hostname, cartLinePath(paidLine.id), {
        method: 'PATCH',
        cartToken: cart.token,
        body: { quantity: '4' },
      });
      expect(raiseRes.status, raiseRes.text).toBe(200);

      const afterReactivate = await fetchFreshCart(store.hostname, cart.token);
      const reactivatedGift = assertGiftLineState(afterReactivate, {
        promotionId: codePromotionId!,
        productId: giftProduct.productId,
        quantity: 2,
      });
      const promoEntriesReactivated = afterReactivate.promotions.filter((entry) => entry.promotionId === codePromotionId);
      expect(promoEntriesReactivated).toHaveLength(1);
      expect(promoEntriesReactivated[0]).toMatchObject({
        promotionId: codePromotionId,
        code: codeString,
        cartLineId: reactivatedGift.id,
      });
      assertCartTotals(afterReactivate, 40, 48);
    } finally {
      await deleteCartRowIfExists(cart.cartId);
    }
  });

  test('failed and retried mutations (409 conflict, idempotency replay, immutable gift edit) cannot leave excess gifts', async () => {
    const cart = await createStorefrontCart(store.hostname);
    try {
      // 1. Add 10 paid units with an Idempotency-Key, then replay the exact request -> still 10 paid + 10 free (not 20).
      const addKey = `gift-sync-add-${uniqueStamp()}`;
      const addBody = { productId: paidProduct.productId, quantity: '10' };
      const firstAdd = await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
        method: 'POST',
        cartToken: cart.token,
        headers: { 'Idempotency-Key': addKey },
        body: addBody,
      });
      expect(firstAdd.status, firstAdd.text).toBe(201);

      const replayAdd = await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
        method: 'POST',
        cartToken: cart.token,
        headers: { 'Idempotency-Key': addKey },
        body: addBody,
      });
      expect(replayAdd.status, replayAdd.text).toBe(201);
      expect(replayAdd.body).toEqual(firstAdd.body);

      const afterAdd = await fetchFreshCart(store.hostname, cart.token);
      const paidLine = afterAdd.lines.find((line) => line.origin === 'customer' && line.productId === paidProduct.productId)!;
      expect(Number(paidLine.quantity)).toBe(10);
      const giftLine = assertGiftLineState(afterAdd, {
        promotionId: autoPromotionId!,
        productId: giftProduct.productId,
        quantity: 10,
      });

      // 2. Rejected direct mutation on the gift line (409 promotion_line_immutable) and invalid quantity on paid line (400).
      const tamperGift = await cartStorefrontRequest(store.hostname, cartLinePath(giftLine.id), {
        method: 'PATCH',
        cartToken: cart.token,
        body: { quantity: '999' },
      });
      expect(tamperGift.status, tamperGift.text).toBe(409);

      const invalidLower = await cartStorefrontRequest(store.hostname, cartLinePath(paidLine.id), {
        method: 'PATCH',
        cartToken: cart.token,
        body: { quantity: '-5' },
      });
      expect(invalidLower.status, invalidLower.text).toBe(400);

      const afterRejected = await fetchFreshCart(store.hostname, cart.token);
      assertGiftLineState(afterRejected, {
        promotionId: autoPromotionId!,
        productId: giftProduct.productId,
        quantity: 10,
        expectedId: giftLine.id,
      });

      // 3. Optimistic-lock failure (409) on lower-to-1 followed by retry with fresh updatedAt -> settles cleanly at 1 free.
      const staleUpdatedAt = afterRejected.updatedAt;
      const bumpedUpdatedAt = new Date(Date.parse(staleUpdatedAt) + 60_000).toISOString();
      await touchCartUpdatedAt(cart.cartId, bumpedUpdatedAt);

      const conflictedLower = await cartStorefrontRequest(store.hostname, cartLinePath(paidLine.id), {
        method: 'PATCH',
        cartToken: cart.token,
        headers: { [OPTIMISTIC_LOCK_HEADER]: staleUpdatedAt },
        body: { quantity: '1' },
      });
      expect(conflictedLower.status, conflictedLower.text).toBe(409);

      const afterConflict = await fetchFreshCart(store.hostname, cart.token);
      expect(Number(afterConflict.lines.find((line) => line.id === paidLine.id)?.quantity)).toBe(10);
      assertGiftLineState(afterConflict, {
        promotionId: autoPromotionId!,
        productId: giftProduct.productId,
        quantity: 10,
        expectedId: giftLine.id,
      });

      const retriedLower = await cartStorefrontRequest(store.hostname, cartLinePath(paidLine.id), {
        method: 'PATCH',
        cartToken: cart.token,
        headers: { [OPTIMISTIC_LOCK_HEADER]: afterConflict.updatedAt },
        body: { quantity: '1' },
      });
      expect(retriedLower.status, retriedLower.text).toBe(200);

      const afterRetry = await fetchFreshCart(store.hostname, cart.token);
      expect(Number(afterRetry.lines.find((line) => line.id === paidLine.id)?.quantity)).toBe(1);
      assertGiftLineState(afterRetry, {
        promotionId: autoPromotionId!,
        productId: giftProduct.productId,
        quantity: 1,
        expectedId: giftLine.id,
      });
      assertCartTotals(afterRetry, 10, 12);
    } finally {
      await deleteCartRowIfExists(cart.cartId);
    }
  });
});
