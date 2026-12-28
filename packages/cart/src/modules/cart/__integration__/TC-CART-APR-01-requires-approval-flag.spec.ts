import { expect, test } from '@playwright/test';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  createCustomerGroupFixture,
  createCustomerGroupTermsFixture,
  deleteCustomerGroupIfExists,
} from '@open-mercato/core/helpers/integration/customerGroupsFixtures';
import {
  CART_CURRENT_PATH,
  CART_LINES_PATH,
  cartLinePath,
  cartStorefrontRequest,
  cleanupCartProductFixture,
  cleanupCartStorefrontFixture,
  cleanupSecondTenantCartActor,
  createCartProductFixture,
  createCartStorefrontFixture,
  createSecondTenantCartActor,
  createStorefrontCart,
  deleteCartRowIfExists,
  uniqueStamp,
  type CartProductFixture,
  type CartStorefrontFixture,
  type SecondTenantCartActor,
} from './helpers';

type CartEnvelope = { cart: { requiresApproval: boolean; lines: Array<{ id: string; productId: string }> } };

/**
 * TC-CART-APR-01 (HTTP slice) — `requiresApproval` in `GET /api/cart/current` follows every
 * totals change (spec §9a.1, §9a.2, slice CA6). A guest cart is judged against the tenant's
 * default group (D-R5-12): its threshold is 20.00 EUR and every line is 12.00 gross, so one
 * line stays under it, two lines cross it, and removing one falls back under.
 *
 * Runs in its own tenant: a default group with a threshold on the shared admin tenant would
 * gate every other spec's guest carts. The gate itself (`cart.lock`) has no HTTP caller until
 * checkout CH4; its command-level proof is `approvalGate.realCommands.integration.test.ts`.
 * Source: .ai/specs/2026-08-14-cart-module.md §9a, §14.
 */
test.describe('TC-CART-APR-01: requiresApproval follows the goods gross in GET /api/cart/current', () => {
  test.describe.configure({ timeout: 180_000 });

  test('a guest cart crosses the default-group threshold and falls back under it', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin');
    const stamp = uniqueStamp();

    let actor: SecondTenantCartActor | null = null;
    let store: CartStorefrontFixture | null = null;
    const products: CartProductFixture[] = [];
    let groupId: string | null = null;
    let cartId: string | null = null;

    try {
      actor = await createSecondTenantCartActor(request, superadminToken, stamp);
      store = await createCartStorefrontFixture(request, actor.token);
      for (const label of ['apr-a', 'apr-b']) {
        products.push(await createCartProductFixture(request, actor.token, { stamp, label, salesChannelId: store.salesChannelId, grossPrice: { unitPriceGross: 12, taxRate: 20 } }));
      }
      groupId = await createCustomerGroupFixture(request, actor.token, {
        code: `qa-cart-apr-${stamp}`,
        name: `QA Cart APR ${stamp}`,
        isDefault: true,
      });
      await createCustomerGroupTermsFixture(request, actor.token, {
        groupId,
        approvalRequiredAbove: 20,
        termsCurrencyCode: 'EUR',
      });

      const cart = await createStorefrontCart(store.hostname);
      cartId = cart.cartId;
      const hostname = store.hostname;
      const read = async (): Promise<CartEnvelope> => {
        const response = await cartStorefrontRequest(hostname, CART_CURRENT_PATH, { method: 'GET', cartToken: cart.token });
        expect(response.status, response.text).toBe(200);
        return response.body as CartEnvelope;
      };
      const add = async (product: CartProductFixture): Promise<CartEnvelope> => {
        const response = await cartStorefrontRequest(hostname, CART_LINES_PATH, {
          method: 'POST',
          cartToken: cart.token,
          body: { productId: product.productId, quantity: '1' },
        });
        expect(response.status, response.text).toBe(201);
        return response.body as CartEnvelope;
      };

      const first = await add(products[0]);
      expect(first.cart.requiresApproval).toBe(false);
      expect((await read()).cart.requiresApproval).toBe(false);

      const second = await add(products[1]);
      expect(second.cart.lines).toHaveLength(2);
      expect((await read()).cart.requiresApproval).toBe(true);

      const secondLineId = second.cart.lines.find((line) => line.productId === products[1].productId)?.id;
      expect(secondLineId).toBeTruthy();
      const removed = await cartStorefrontRequest(hostname, cartLinePath(secondLineId as string), {
        method: 'DELETE',
        cartToken: cart.token,
      });
      expect(removed.status, removed.text).toBe(200);
      expect((await read()).cart.requiresApproval).toBe(false);
    } finally {
      if (cartId) await deleteCartRowIfExists(cartId);
      for (const product of products) await cleanupCartProductFixture(request, actor?.token ?? null, product);
      await deleteCustomerGroupIfExists(request, actor?.token ?? null, groupId);
      await cleanupCartStorefrontFixture(request, actor?.token ?? null, store);
      await cleanupSecondTenantCartActor(request, superadminToken, actor);
    }
  });
});
