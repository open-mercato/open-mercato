import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  createCustomerCompanyFixture,
  createCustomerUserFixture,
  deleteCustomerCompanyFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
  type CustomerUserFixture,
  type PortalSession,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures';
import {
  createCustomerGroupFixture,
  createCustomerGroupMembershipFixture,
  deleteCustomerGroupIfExists,
  deleteCustomerGroupMembershipIfExists,
} from '@open-mercato/core/helpers/integration/customerGroupsFixtures';
import {
  CART_CURRENT_PATH,
  CART_LINES_BULK_PATH,
  CART_LINES_PATH,
  CART_MERGE_PATH,
  CART_PROMOTIONS_PATH,
  CART_REQUEST_APPROVAL_PATH,
  CART_UNDO_MERGE_PATH,
  cartLinePath,
  cartStorefrontRequest,
  cleanupCartProductFixture,
  cleanupCartStorefrontFixture,
  createCartProductFixture,
  createCartStorefrontFixture,
  createStorefrontCart,
  deleteCartRowIfExists,
  readCartLinePricing,
  readCartRow,
  uniqueStamp,
  type CartProductFixture,
  type CartStorefrontFixture,
  type CartStorefrontResponse,
} from './helpers';

export const integrationMeta = {
  dependsOnModules: ['cart', 'ecommerce', 'customer_accounts', 'customer_groups', 'customers', 'sales'],
};

type Buyer = { user: CustomerUserFixture; session: PortalSession };
type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';
type Handler = { name: string; method: HttpMethod; path: string; body?: unknown };
type CartEnvelope = { cart: { token?: string; lines: Array<{ id: string; productId: string; quantity: string }> } };

const UNKNOWN_CART_BODY = { error: '[internal] cart not found' };

function bearerHeaders(session: PortalSession): Record<string, string> {
  return { Authorization: `Bearer ${session.authToken}` };
}

function envelope(response: CartStorefrontResponse): CartEnvelope {
  return response.body as CartEnvelope;
}

function lineIdFor(response: CartStorefrontResponse, productId: string): string {
  const line = envelope(response).cart.lines.find((entry) => entry.productId === productId);
  expect(line, `the response should carry a line for product ${productId}`).toBeDefined();
  return line!.id;
}

async function readCartFullRow(cartId: string): Promise<Record<string, unknown> | undefined> {
  return withClient(async (client) => {
    const result = await client.query<Record<string, unknown>>('select * from carts where id = $1', [cartId]);
    return (result as unknown as { rows: Array<Record<string, unknown>> }).rows[0];
  });
}

async function readCartLineRows(cartId: string): Promise<Array<Record<string, unknown>>> {
  return withClient(async (client) => {
    const result = await client.query<Record<string, unknown>>(
      'select * from cart_lines where cart_id = $1 order by line_number, id',
      [cartId],
    );
    return (result as unknown as { rows: Array<Record<string, unknown>> }).rows;
  });
}

/**
 * TC-CART-BIND-01/02/03/05/06 — an identified basket answers only to its own buyer (spec §8.4,
 * D-R5-21, §10 binding rule, §14). An identified cart (`customer_user_id` set) resolves on every
 * `/api/cart/current/*` route only with that buyer's customer session (cookie or Bearer customer
 * JWT); without it, with another buyer's session of the same organization, or with a staff JWT
 * it answers the unknown-cart `404` and nothing runs. A guest cart stays token-only.
 *
 * The owner buys for a company that belongs to a customer group, so the owner's buyer digest
 * differs from an anonymous request's: trigger 2 (and the X1 re-identification this suite guards
 * against) fires on a digest change, and a buyer with the anonymous digest never triggers it.
 *
 * Not here: BIND-04 (the proposal routes, CA9b) and BIND-01's `PATCH /current` row (no such route
 * on main, spec rev 10.11). The `request-approval` row (CA7) is here: the owner reaches the command,
 * which answers `409 approval_not_required` on this tenant (no threshold). A foreign-tenant session is
 * refused earlier, at the store edge (TC-CART-ERR-01).
 */
test.describe('TC-CART-BIND-01/02/03/05/06: an identified cart answers only to its own buyer', () => {
  test.describe.configure({ mode: 'serial' });

  let adminToken = '';
  let store: CartStorefrontFixture | null = null;
  let product: CartProductFixture | null = null;
  let owner: Buyer | null = null;
  let otherBuyer: Buyer | null = null;
  let ownerCompanyId: string | null = null;
  let ownerGroupId: string | null = null;
  let ownerMembershipId: string | null = null;
  const cartIds: string[] = [];

  test.beforeAll(async ({ request }) => {
    adminToken = await getAuthToken(request, 'admin');
    const { tenantId } = getTokenContext(adminToken);
    const stamp = uniqueStamp();
    store = await createCartStorefrontFixture(request, adminToken, {});
    product = await createCartProductFixture(request, adminToken, { stamp, label: 'bind', salesChannelId: store.salesChannelId });
    ownerCompanyId = await createCustomerCompanyFixture(request, adminToken, `QA Cart Bind Company ${stamp}`);
    ownerGroupId = await createCustomerGroupFixture(request, adminToken, { code: `qa-cart-bind-${stamp}`, name: `QA Cart Bind ${stamp}`, kind: 'b2b' });
    ownerMembershipId = await createCustomerGroupMembershipFixture(request, adminToken, { groupId: ownerGroupId, customerId: ownerCompanyId });
    const ownerUser = await createCustomerUserFixture(request, adminToken, {
      displayName: `QA Cart Bind Owner ${stamp}`,
      customerEntityId: ownerCompanyId,
    });
    owner = { user: ownerUser, session: await portalLogin(request, { email: ownerUser.email, password: ownerUser.password, tenantId }) };
    const otherUser = await createCustomerUserFixture(request, adminToken, { displayName: `QA Cart Bind Other ${stamp}` });
    otherBuyer = { user: otherUser, session: await portalLogin(request, { email: otherUser.email, password: otherUser.password, tenantId }) };
  });

  test.afterAll(async ({ request }) => {
    try {
      for (const cartId of cartIds) await deleteCartRowIfExists(cartId);
    } finally {
      await deleteCustomerUserFixture(request, adminToken, otherBuyer?.user.id ?? null);
      await deleteCustomerUserFixture(request, adminToken, owner?.user.id ?? null);
      await deleteCustomerGroupMembershipIfExists(request, adminToken, ownerMembershipId);
      await deleteCustomerGroupIfExists(request, adminToken, ownerGroupId);
      await deleteCustomerCompanyFixture(request, adminToken, ownerCompanyId);
      await cleanupCartProductFixture(request, adminToken, product);
      await cleanupCartStorefrontFixture(request, adminToken, store);
    }
  });

  function hostname(): string {
    return store!.hostname;
  }

  function productId(): string {
    return product!.productId;
  }

  async function createCart(headers?: Record<string, string>): Promise<{ cartId: string; token: string }> {
    const cart = await createStorefrontCart(hostname(), headers);
    cartIds.push(cart.cartId);
    return cart;
  }

  async function send(handler: Handler, cartToken: string, headers: Record<string, string> = {}): Promise<CartStorefrontResponse> {
    return cartStorefrontRequest(hostname(), handler.path, { method: handler.method, cartToken, headers, body: handler.body });
  }

  async function addLine(cartToken: string, headers: Record<string, string>, extraHeaders: Record<string, string> = {}): Promise<CartStorefrontResponse> {
    return cartStorefrontRequest(hostname(), CART_LINES_PATH, {
      method: 'POST',
      cartToken,
      headers: { ...headers, ...extraHeaders },
      body: { productId: productId(), quantity: '1' },
    });
  }

  async function createIdentifiedCartWithLine(): Promise<{ cartId: string; token: string; lineId: string }> {
    const ownCookie = portalCookieHeaders(owner!.session);
    const cart = await createCart(ownCookie);
    expect((await readCartRow(cart.cartId))?.customerUserId, 'a cart created with a customer session is identified').toBe(owner!.user.id);
    const added = await addLine(cart.token, ownCookie);
    expect(added.status, added.text).toBe(201);
    return { ...cart, lineId: lineIdFor(added, productId()) };
  }

  test('TC-CART-BIND-01: every /current/* handler answers the unknown-cart 404 to an identified cart without its buyer\'s session', async () => {
    const ownCookie = portalCookieHeaders(owner!.session);
    const ownBearer = bearerHeaders(owner!.session);
    const staffToken = adminToken;
    const identified = await createIdentifiedCartWithLine();
    const guestSource = await createCart();
    const guestAdd = await addLine(guestSource.token, {});
    expect(guestAdd.status, guestAdd.text).toBe(201);

    const handlers: Handler[] = [
      { name: 'GET /current', method: 'GET', path: CART_CURRENT_PATH },
      { name: 'POST /current/lines', method: 'POST', path: CART_LINES_PATH, body: { productId: productId(), quantity: '1' } },
      { name: 'PATCH /current/lines/[lineId]', method: 'PATCH', path: cartLinePath(identified.lineId), body: { quantity: '2' } },
      { name: 'DELETE /current/lines/[lineId]', method: 'DELETE', path: cartLinePath(identified.lineId) },
      { name: 'POST /current/lines/bulk', method: 'POST', path: CART_LINES_BULK_PATH, body: { lines: [{ productId: productId(), quantity: '1' }] } },
      { name: 'POST /current/promotions', method: 'POST', path: CART_PROMOTIONS_PATH, body: { codeString: `QA-BIND-${uniqueStamp()}` } },
      { name: 'DELETE /current/promotions/[id]', method: 'DELETE', path: `${CART_PROMOTIONS_PATH}/${randomUUID()}` },
      { name: 'POST /current/merge', method: 'POST', path: CART_MERGE_PATH, body: { sourceToken: guestSource.token } },
      { name: 'POST /current/undo-merge', method: 'POST', path: CART_UNDO_MERGE_PATH, body: {} },
      { name: 'POST /current/request-approval', method: 'POST', path: CART_REQUEST_APPROVAL_PATH, body: {} },
    ];
    const refusedVariants: Array<[string, Record<string, string>]> = [
      ['the token alone', {}],
      ['another buyer\'s session of the same organization', portalCookieHeaders(otherBuyer!.session)],
      ['a staff JWT', { Authorization: `Bearer ${staffToken}` }],
    ];

    const cartBefore = await readCartFullRow(identified.cartId);
    const linesBefore = await readCartLineRows(identified.cartId);
    const sourceBefore = await readCartFullRow(guestSource.cartId);

    for (const handler of handlers) {
      const unknown = await send(handler, randomUUID());
      expect(unknown.status, `${handler.name} with an unknown token (${unknown.text})`).toBe(404);
      expect(unknown.body).toEqual(UNKNOWN_CART_BODY);
      for (const [label, headers] of refusedVariants) {
        const refused = await send(handler, identified.token, headers);
        expect(refused.status, `${handler.name} with ${label} (${refused.text})`).toBe(404);
        expect(refused.text, `${handler.name} with ${label}`).toBe(unknown.text);
      }
    }

    expect(await readCartFullRow(identified.cartId), 'a refused request writes nothing on the identified cart').toEqual(cartBefore);
    expect(await readCartLineRows(identified.cartId)).toEqual(linesBefore);
    expect(await readCartFullRow(guestSource.cartId), 'a refused merge leaves its source untouched').toEqual(sourceBefore);

    const readByCookie = await send(handlers[0], identified.token, ownCookie);
    expect(readByCookie.status, readByCookie.text).toBe(200);
    const readByBearer = await send(handlers[0], identified.token, ownBearer);
    expect(readByBearer.status, readByBearer.text).toBe(200);

    const addByBearer = await send(handlers[1], identified.token, ownBearer);
    expect([200, 201], addByBearer.text).toContain(addByBearer.status);
    const updateByCookie = await send(handlers[2], identified.token, ownCookie);
    expect(updateByCookie.status, updateByCookie.text).toBe(200);
    const bulkByCookie = await send(handlers[4], identified.token, ownCookie);
    expect([200, 201], bulkByCookie.text).toContain(bulkByCookie.status);

    const applyByCookie = await send(handlers[5], identified.token, ownCookie);
    expect(applyByCookie.status, `the buyer reaches the promotion command (${applyByCookie.text})`).toBe(409);
    expect(applyByCookie.body).toMatchObject({ code: 'code_reservation_unavailable' });
    const removeByBearer = await send(handlers[6], identified.token, ownBearer);
    expect(removeByBearer.status, removeByBearer.text).toBe(404);
    expect(removeByBearer.body, 'the buyer reaches the promotion command').not.toEqual(UNKNOWN_CART_BODY);

    const merged = await send(handlers[7], identified.token, ownCookie);
    expect(merged.status, merged.text).toBe(200);
    const rotatedToken = envelope(merged).cart.token;
    expect(rotatedToken, 'a merge rotates the surviving cart token').toBeTruthy();
    const undone = await send(handlers[8], rotatedToken!, ownBearer);
    expect(undone.status, undone.text).toBe(200);

    const removed = await send(handlers[3], rotatedToken!, ownCookie);
    expect(removed.status, removed.text).toBe(200);

    const approvalByCookie = await send(handlers[9], rotatedToken!, ownCookie);
    expect(approvalByCookie.status, `the buyer reaches the request-approval command (${approvalByCookie.text})`).toBe(409);
    expect(approvalByCookie.body).toMatchObject({ code: 'approval_not_required' });
  });

  test('TC-CART-BIND-02: an anonymous GET leaves an identified cart\'s owner, prices and updated_at unchanged (X1)', async () => {
    const identified = await createIdentifiedCartWithLine();
    const rowBefore = await readCartRow(identified.cartId);
    const fullBefore = await readCartFullRow(identified.cartId);
    const pricingBefore = await readCartLinePricing(identified.lineId);
    expect(rowBefore?.customerUserId).toBe(owner!.user.id);

    const anonymous = await cartStorefrontRequest(hostname(), CART_CURRENT_PATH, { method: 'GET', cartToken: identified.token });
    expect(anonymous.status, anonymous.text).toBe(404);
    expect(anonymous.body).toEqual(UNKNOWN_CART_BODY);

    const rowAfter = await readCartRow(identified.cartId);
    expect(rowAfter?.customerUserId).toBe(owner!.user.id);
    expect(rowAfter?.updatedAt).toEqual(rowBefore?.updatedAt);
    expect(await readCartLinePricing(identified.lineId)).toEqual(pricingBefore);
    expect(await readCartFullRow(identified.cartId)).toEqual(fullBefore);
  });

  test('TC-CART-BIND-03: a guest cart stays token-only until a customer session identifies it', async () => {
    const guest = await createCart();
    expect((await readCartRow(guest.cartId))?.customerUserId ?? null).toBeNull();

    const tokenOnly = await cartStorefrontRequest(hostname(), CART_CURRENT_PATH, { method: 'GET', cartToken: guest.token });
    expect(tokenOnly.status, tokenOnly.text).toBe(200);

    const withSession = await cartStorefrontRequest(hostname(), CART_CURRENT_PATH, {
      method: 'GET',
      cartToken: guest.token,
      headers: portalCookieHeaders(owner!.session),
    });
    expect(withSession.status, withSession.text).toBe(200);
    expect((await readCartRow(guest.cartId))?.customerUserId, 'trigger 2 identifies the guest cart').toBe(owner!.user.id);

    const afterLogin = await cartStorefrontRequest(hostname(), CART_CURRENT_PATH, { method: 'GET', cartToken: guest.token });
    expect(afterLogin.status, afterLogin.text).toBe(404);
    expect(afterLogin.body).toEqual(UNKNOWN_CART_BODY);
    expect((await readCartRow(guest.cartId))?.customerUserId).toBe(owner!.user.id);
  });

  test('TC-CART-BIND-05: a merge whose sourceToken names another buyer\'s identified cart answers 404 and merges nothing', async () => {
    const victim = await createIdentifiedCartWithLine();
    const otherCookie = portalCookieHeaders(otherBuyer!.session);
    const attacker = await createCart(otherCookie);
    expect((await readCartRow(attacker.cartId))?.customerUserId).toBe(otherBuyer!.user.id);
    const attackerAdd = await addLine(attacker.token, otherCookie);
    expect(attackerAdd.status, attackerAdd.text).toBe(201);

    const victimBefore = await readCartFullRow(victim.cartId);
    const victimLinesBefore = await readCartLineRows(victim.cartId);
    const attackerLinesBefore = await readCartLineRows(attacker.cartId);

    const unknownSource = await cartStorefrontRequest(hostname(), CART_MERGE_PATH, {
      method: 'POST',
      cartToken: attacker.token,
      headers: otherCookie,
      body: { sourceToken: randomUUID() },
    });
    expect(unknownSource.status, unknownSource.text).toBe(404);

    const refused = await cartStorefrontRequest(hostname(), CART_MERGE_PATH, {
      method: 'POST',
      cartToken: attacker.token,
      headers: otherCookie,
      body: { sourceToken: victim.token },
    });
    expect(refused.status, refused.text).toBe(404);
    expect(refused.text).toBe(unknownSource.text);

    expect(await readCartFullRow(victim.cartId), 'the source keeps its status, owner and token').toEqual(victimBefore);
    expect(await readCartLineRows(victim.cartId)).toEqual(victimLinesBefore);
    expect(await readCartLineRows(attacker.cartId), 'nothing is merged into the requester\'s cart').toEqual(attackerLinesBefore);
    const victimStillReadable = await cartStorefrontRequest(hostname(), CART_CURRENT_PATH, {
      method: 'GET',
      cartToken: victim.token,
      headers: portalCookieHeaders(owner!.session),
    });
    expect(victimStillReadable.status, victimStillReadable.text).toBe(200);
  });

  test('TC-CART-BIND-06: a replayed Idempotency-Key returns nothing to a request that fails the binding', async () => {
    const ownCookie = portalCookieHeaders(owner!.session);
    const cart = await createCart(ownCookie);
    const key = `bind-06-${uniqueStamp()}`;

    const first = await addLine(cart.token, ownCookie, { 'Idempotency-Key': key });
    expect(first.status, first.text).toBe(201);

    const unknown = await addLine(randomUUID(), {}, { 'Idempotency-Key': key });
    expect(unknown.status, unknown.text).toBe(404);

    for (const headers of [{}, portalCookieHeaders(otherBuyer!.session)]) {
      const replayWithoutBinding = await addLine(cart.token, headers, { 'Idempotency-Key': key });
      expect(replayWithoutBinding.status, replayWithoutBinding.text).toBe(404);
      expect(replayWithoutBinding.text, 'no stored response leaks to a request failing the binding').toBe(unknown.text);
    }

    const replayByOwner = await addLine(cart.token, ownCookie, { 'Idempotency-Key': key });
    expect(replayByOwner.status, replayByOwner.text).toBe(201);
    expect(replayByOwner.body, 'the owner still gets the stored response').toEqual(first.body);
    const lines = await readCartLineRows(cart.cartId);
    expect(lines.filter((line) => line.deleted_at === null)).toHaveLength(1);
  });
});
