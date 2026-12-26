import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { getTokenContext, getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  createCustomerUserFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
  type CustomerUserFixture,
  type PortalSession,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import {
  cleanupCartStorefrontFixture,
  cleanupSecondTenantCartActor,
  createCartStorefrontFixture,
  createSecondTenantCartActor,
  createStorefrontCart,
  deleteCartRowIfExists,
  uniqueStamp,
  type CartStorefrontFixture,
  type SecondTenantCartActor,
} from '@open-mercato/cart/modules/cart/__integration__/helpers';

import {
  BUYER_EVENTS_PATH,
  BUYER_MESSAGES_PATH,
  BUYER_THREAD_PATH,
  buyerCall,
  call,
  deleteConversationRows,
  deleteSettingsFixtures,
  insertProposalFixture,
  moveProposalUpdatedAt,
  openThread,
  rawMessageBodiesOf,
  setCartColumns,
  setMode,
  type Json,
} from './helpers';

export const integrationMeta = {
  dependsOnModules: ['cart', 'ecommerce', 'customer_accounts'],
};

type Buyer = { user: CustomerUserFixture; session: PortalSession };

const UNKNOWN_CART_BODY = { error: 'Basket not found.', code: 'cart_not_found' };
const rateLimitsEnabled = process.env.OM_TEST_RATE_LIMIT_MODE === 'enabled';

/**
 * TC-ASSIST-008: the buyer thread routes (spec §6.2, §10.1 buyer rows, step AS5). Every route is
 * bound to the `X-Cart-Token` header within the store the `Host` resolves; an identified basket
 * also needs its own customer session. Every unusable credential answers one unknown-cart body.
 * Staff opens and staff messages use the seeded `employee` of the default tenant (TC-ASSIST-002).
 */
test.describe('TC-ASSIST-008: buyer thread routes bound to the cart token', () => {
  test.describe.configure({ mode: 'serial' });

  let adminToken = '';
  let superadminToken = '';
  let employeeToken = '';
  let tenantId = '';
  let organizationId = '';
  let store: CartStorefrontFixture | null = null;
  let otherStore: CartStorefrontFixture | null = null;
  let foreignStore: CartStorefrontFixture | null = null;
  let foreignActor: SecondTenantCartActor | null = null;
  let owner: Buyer | null = null;
  let otherBuyer: Buyer | null = null;
  const cartIds: string[] = [];
  const foreignCartIds: string[] = [];

  test.beforeAll(async ({ request }) => {
    test.setTimeout(240_000);
    superadminToken = await getAuthToken(request, 'superadmin');
    adminToken = await getAuthToken(request, 'admin');
    employeeToken = await getAuthToken(request, 'employee');
    ({ tenantId, organizationId } = getTokenContext(adminToken));
    const stamp = uniqueStamp();
    store = await createCartStorefrontFixture(request, adminToken);
    otherStore = await createCartStorefrontFixture(request, adminToken);
    await setMode(request, adminToken, store.storeId, 'rep');
    foreignActor = await createSecondTenantCartActor(request, superadminToken, stamp);
    foreignStore = await createCartStorefrontFixture(request, foreignActor.token);
    const ownerUser = await createCustomerUserFixture(request, adminToken, { displayName: `QA Assist Buyer ${stamp}` });
    owner = { user: ownerUser, session: await portalLogin(request, { email: ownerUser.email, password: ownerUser.password, tenantId }) };
    const otherUser = await createCustomerUserFixture(request, adminToken, { displayName: `QA Assist Other Buyer ${stamp}` });
    otherBuyer = { user: otherUser, session: await portalLogin(request, { email: otherUser.email, password: otherUser.password, tenantId }) };
  });

  test.afterAll(async ({ request }) => {
    try {
      await deleteConversationRows({ tenantId: foreignActor?.tenantId ?? null, cartIds: [...cartIds, ...foreignCartIds] });
      await deleteSettingsFixtures([store?.storeId, otherStore?.storeId]);
      await withClient(async (client) => {
        await client.query(`update carts set kind = 'basket', proposed_to_cart_id = null where id = any($1::uuid[]) and kind = 'proposal'`, [cartIds]);
      }).catch(() => undefined);
      for (const cartId of [...cartIds, ...foreignCartIds].reverse()) await deleteCartRowIfExists(cartId);
    } finally {
      await deleteCustomerUserFixture(request, adminToken, otherBuyer?.user.id ?? null);
      await deleteCustomerUserFixture(request, adminToken, owner?.user.id ?? null);
      await cleanupCartStorefrontFixture(request, adminToken, store);
      await cleanupCartStorefrontFixture(request, adminToken, otherStore);
      await cleanupCartStorefrontFixture(request, foreignActor?.token ?? null, foreignStore);
      await cleanupSecondTenantCartActor(request, superadminToken, foreignActor);
    }
  });

  async function basket(headers?: Record<string, string>, target: CartStorefrontFixture = store!): Promise<{ cartId: string; token: string }> {
    const cart = await createStorefrontCart(target.hostname, headers);
    (target === foreignStore ? foreignCartIds : cartIds).push(cart.cartId);
    return cart;
  }

  function host(): string {
    return store!.hostname;
  }

  test('TC-ASSIST-008a: every unusable credential answers one unknown-cart body on all four routes', async () => {
    const guest = await basket();
    const target = await basket();
    const proposal = await basket();
    await setCartColumns(proposal.cartId, { kind: 'proposal', proposedToCartId: target.cartId });
    const foreign = await basket(undefined, foreignStore!);
    const identified = await basket(portalCookieHeaders(owner!.session));

    const routes: Array<{ name: string; method: 'GET' | 'POST'; path: string; body?: unknown }> = [
      { name: 'GET /thread', method: 'GET', path: BUYER_THREAD_PATH },
      { name: 'POST /thread', method: 'POST', path: BUYER_THREAD_PATH, body: {} },
      { name: 'POST /thread/messages', method: 'POST', path: BUYER_MESSAGES_PATH, body: { body: 'Hi' } },
      { name: 'GET /thread/events', method: 'GET', path: BUYER_EVENTS_PATH },
    ];
    const failures: Array<{ name: string; hostname: string; cartToken?: string; headers?: Record<string, string> }> = [
      { name: 'no header', hostname: host() },
      { name: 'an unknown token', hostname: host(), cartToken: randomUUID() },
      { name: "a proposal cart's token", hostname: host(), cartToken: proposal.token },
      { name: "another tenant's token", hostname: host(), cartToken: foreign.token },
      { name: "another store's host", hostname: otherStore!.hostname, cartToken: guest.token },
      { name: 'a cookie named X-Cart-Token without the header', hostname: host(), headers: { Cookie: `X-Cart-Token=${guest.token}` } },
      { name: 'an identified basket with the token only', hostname: host(), cartToken: identified.token },
      { name: "an identified basket with another customer's JWT", hostname: host(), cartToken: identified.token, headers: { Authorization: `Bearer ${otherBuyer!.session.authToken}` } },
    ];

    for (const route of routes) {
      for (const failure of failures) {
        const refused = await buyerCall(failure.hostname, route.method, route.path, { cartToken: failure.cartToken, headers: failure.headers, body: route.body });
        expect(refused.status, `${route.name} with ${failure.name} (${refused.text})`).toBe(404);
        expect(refused.body, `${route.name} with ${failure.name}`).toEqual(UNKNOWN_CART_BODY);
        expect(refused.text, `${route.name} with ${failure.name}`).toBe(JSON.stringify(UNKNOWN_CART_BODY));
      }
    }
    const rows = await withClient(async (client) => (await client.query(`select id from assisted_selling_threads where buyer_cart_id = any($1::uuid[])`, [[guest.cartId, proposal.cartId, identified.cartId, foreign.cartId]])).rows);
    expect(rows, 'a refused request opens nothing').toEqual([]);

    const guestThread = await buyerCall(host(), 'GET', BUYER_THREAD_PATH, { cartToken: guest.token });
    expect(guestThread.status, 'a guest token works: no thread yet').toBe(404);
    expect(guestThread.body).toMatchObject({ code: 'thread_not_found' });

    for (const headers of [portalCookieHeaders(owner!.session), { Authorization: `Bearer ${owner!.session.authToken}` }]) {
      const own = await buyerCall(host(), 'GET', BUYER_THREAD_PATH, { cartToken: identified.token, headers });
      expect(own.status, `own session works (${own.text})`).toBe(404);
      expect(own.body).toMatchObject({ code: 'thread_not_found' });
    }
  });

  test('TC-ASSIST-008b: open, read, post and the staff-opened thread', async ({ request }) => {
    const guest = await basket();
    let threadId = '';

    await test.step('POST /thread opens once, then answers alreadyOpen; mode off refuses a new thread', async () => {
      const opened = await buyerCall(host(), 'POST', BUYER_THREAD_PATH, { cartToken: guest.token });
      expect(opened.status, opened.text).toBe(201);
      expect(opened.headers['cache-control']).toBe('no-store');
      const result = opened.body.result as Json;
      expect(result).toMatchObject({ status: 'open', alreadyOpen: false });
      threadId = result.threadId as string;

      const again = await buyerCall(host(), 'POST', BUYER_THREAD_PATH, { cartToken: guest.token });
      expect(again.status, again.text).toBe(200);
      expect(again.body.result).toEqual({ threadId, status: 'open', alreadyOpen: true });

      expect((await buyerCall(host(), 'POST', BUYER_THREAD_PATH, { cartToken: guest.token, body: { cartId: guest.cartId } })).status).toBe(400);

      const offBasket = await basket();
      await setMode(request, adminToken, store!.storeId, 'off');
      try {
        const refused = await buyerCall(host(), 'POST', BUYER_THREAD_PATH, { cartToken: offBasket.token });
        expect(refused.status, refused.text).toBe(409);
        expect(refused.body).toMatchObject({ code: 'assisted_selling_unavailable' });
      } finally {
        await setMode(request, adminToken, store!.storeId, 'rep');
      }
    });

    await test.step('POST /thread/messages stores the body encrypted and the next GET shows it', async () => {
      const plaintext = `QA assist buyer question ${uniqueStamp()}`;
      const posted = await buyerCall(host(), 'POST', BUYER_MESSAGES_PATH, { cartToken: guest.token, body: { body: `  ${plaintext}  ` } });
      expect(posted.status, posted.text).toBe(201);
      expect(posted.body.result).toMatchObject({ threadId, messageId: expect.any(String), participantId: expect.any(String) });
      for (const raw of await rawMessageBodiesOf(threadId)) expect(raw).not.toContain(plaintext);

      const read = await buyerCall(host(), 'GET', BUYER_THREAD_PATH, { cartToken: guest.token });
      expect(read.status, read.text).toBe(200);
      expect(read.headers['cache-control']).toBe('private, no-store');
      expect(read.body.thread).toMatchObject({ id: threadId, status: 'open' });
      expect(read.body.messages).toEqual([expect.objectContaining({ body: plaintext, bodyFormat: 'text' })]);
      expect(read.body.messagesTruncated).toBe(false);
      expect(read.body.participants).toEqual([expect.objectContaining({ actorType: 'buyer', displayName: null, displayLabel: 'Guest' })]);
      expect(JSON.stringify(read.body)).not.toContain('actorId');

      const markdown = await buyerCall(host(), 'POST', BUYER_MESSAGES_PATH, { cartToken: guest.token, body: { body: '**Hi**', bodyFormat: 'markdown' } });
      expect(markdown.status).toBe(400);
      const tooLong = await buyerCall(host(), 'POST', BUYER_MESSAGES_PATH, { cartToken: guest.token, body: { body: 'x'.repeat(2001) } });
      expect(tooLong.status).toBe(400);
    });

    await test.step('a buyer posts after the store moved to off; no open thread answers 404', async () => {
      await setMode(request, adminToken, store!.storeId, 'off');
      try {
        const underOff = await buyerCall(host(), 'POST', BUYER_MESSAGES_PATH, { cartToken: guest.token, body: { body: 'Still there?' } });
        expect(underOff.status, underOff.text).toBe(201);
      } finally {
        await setMode(request, adminToken, store!.storeId, 'rep');
      }
      const noThread = await basket();
      const refused = await buyerCall(host(), 'POST', BUYER_MESSAGES_PATH, { cartToken: noThread.token, body: { body: 'Hello?' } });
      expect(refused.status).toBe(404);
      expect(refused.body).toMatchObject({ code: 'thread_not_found' });
    });

    await test.step('a staff-opened thread shows the rep participant and the opening message (S6)', async () => {
      const staffBasket = await basket(portalCookieHeaders(owner!.session));
      const opening = `QA assist staff opening ${uniqueStamp()}`;
      const opened = await openThread(request, employeeToken, { cartId: staffBasket.cartId, message: opening });
      expect(opened.status, opened.text).toBe(201);

      const read = await buyerCall(host(), 'GET', BUYER_THREAD_PATH, { cartToken: staffBasket.token, headers: portalCookieHeaders(owner!.session) });
      expect(read.status, read.text).toBe(200);
      expect(read.body.participants).toEqual([expect.objectContaining({ actorType: 'rep', displayLabel: expect.any(String) })]);
      expect(read.body.messages).toEqual([expect.objectContaining({ body: opening })]);

      const reply = await buyerCall(host(), 'POST', BUYER_MESSAGES_PATH, {
        cartToken: staffBasket.token,
        headers: { Authorization: `Bearer ${owner!.session.authToken}` },
        body: { body: 'Thanks, looking at it' },
      });
      expect(reply.status, reply.text).toBe(201);
      const after = await buyerCall(host(), 'GET', BUYER_THREAD_PATH, { cartToken: staffBasket.token, headers: portalCookieHeaders(owner!.session) });
      expect((after.body.participants as Json[]).map((row) => [row.actorType, row.displayLabel])).toContainEqual(['buyer', 'Customer']);
      expect(JSON.stringify(after.body)).not.toContain(owner!.user.id);
    });
  });

  test('TC-ASSIST-008c: /thread/events is a signal with an ETag and 304', async ({ request }) => {
    const guest = await basket();
    const opened = await buyerCall(host(), 'POST', BUYER_THREAD_PATH, { cartToken: guest.token });
    expect(opened.status, opened.text).toBe(201);
    const threadId = (opened.body.result as Json).threadId as string;
    await buyerCall(host(), 'POST', BUYER_MESSAGES_PATH, { cartToken: guest.token, body: { body: 'Secret buyer body' } });

    const first = await buyerCall(host(), 'GET', BUYER_EVENTS_PATH, { cartToken: guest.token });
    expect(first.status, first.text).toBe(200);
    expect(Object.keys(first.body).sort()).toEqual(['changed', 'cursor', 'proposalIds', 'threadUpdatedAt']);
    expect(first.body).toMatchObject({ changed: true, proposalIds: [] });
    const cursor = first.body.cursor as string;
    expect(first.headers.etag).toBe(`"${cursor}"`);
    expect(first.headers['cache-control']).toBe('private, no-cache');
    expect(first.text).not.toContain('Secret buyer body');

    const notModified = await buyerCall(host(), 'GET', BUYER_EVENTS_PATH, { cartToken: guest.token, headers: { 'If-None-Match': first.headers.etag } });
    expect(notModified.status).toBe(304);
    expect(notModified.text).toBe('');
    const weak = await buyerCall(host(), 'GET', BUYER_EVENTS_PATH, { cartToken: guest.token, headers: { 'If-None-Match': `"stale", W/"${cursor}"` } });
    expect(weak.status).toBe(304);
    const bySince = await buyerCall(host(), 'GET', `${BUYER_EVENTS_PATH}?since=${cursor}`, { cartToken: guest.token });
    expect(bySince.status).toBe(304);

    const invalid = await buyerCall(host(), 'GET', `${BUYER_EVENTS_PATH}?since=${encodeURIComponent(new Date().toISOString())}`, { cartToken: guest.token });
    expect(invalid.status).toBe(400);

    const staffPost = await call(request, 'POST', `/api/assisted_selling/threads/${threadId}/messages`, employeeToken, { data: { body: 'A staff reply' } });
    expect(staffPost.status, staffPost.text).toBe(201);
    const changed = await buyerCall(host(), 'GET', `${BUYER_EVENTS_PATH}?since=${cursor}`, { cartToken: guest.token });
    expect(changed.status, changed.text).toBe(200);
    expect(changed.body.changed).toBe(true);
    expect(changed.body.cursor).not.toBe(cursor);
    expect(changed.text).not.toContain('A staff reply');

    const proposalId = await insertProposalFixture({
      tenantId, organizationId, threadId, targetCartId: guest.cartId, authorId: getTokenScope(employeeToken).userId, updatedSecondsAgo: 600,
    });
    const nextCursor = changed.body.cursor as string;
    const quiet = await buyerCall(host(), 'GET', `${BUYER_EVENTS_PATH}?since=${nextCursor}`, { cartToken: guest.token });
    expect(quiet.status, 'a proposal row alone does not move the thread cursor').toBe(304);
    const all = await buyerCall(host(), 'GET', BUYER_EVENTS_PATH, { cartToken: guest.token });
    expect(all.body.proposalIds, 'without since every proposal is listed').toEqual([proposalId]);

    const earlier = Buffer.from(`v1:${new Date(Date.now() - 300_000).toISOString()}`).toString('base64url');
    const outside = await buyerCall(host(), 'GET', `${BUYER_EVENTS_PATH}?since=${earlier}`, { cartToken: guest.token });
    expect(outside.body.proposalIds, 'a proposal updated before since minus 120 s is not listed').toEqual([]);
    await moveProposalUpdatedAt(proposalId, 0);
    const moved = await buyerCall(host(), 'GET', `${BUYER_EVENTS_PATH}?since=${earlier}`, { cartToken: guest.token });
    expect(moved.body.proposalIds).toEqual([proposalId]);
    for (const response of [all, moved]) expect(response.text).not.toMatch(/price|lines|displayName|body/);

    const closedBasket = await basket();
    const noThread = await buyerCall(host(), 'GET', BUYER_EVENTS_PATH, { cartToken: closedBasket.token });
    expect(noThread.status).toBe(404);
    expect(noThread.body).toMatchObject({ code: 'thread_not_found' });
  });

  test('TC-ASSIST-008d: the open limit answers 429 with Retry-After', async () => {
    test.skip(!rateLimitsEnabled, 'rate limits are exercised only with OM_TEST_RATE_LIMIT_MODE=enabled');
    const guest = await basket();
    const points = Number(process.env.RATE_LIMIT_ASSISTED_SELLING_THREAD_OPEN_POINTS ?? 10);
    let last = await buyerCall(host(), 'POST', BUYER_THREAD_PATH, { cartToken: guest.token });
    for (let attempt = 1; attempt <= points; attempt += 1) {
      last = await buyerCall(host(), 'POST', BUYER_THREAD_PATH, { cartToken: guest.token });
    }
    expect(last.status).toBe(429);
    expect(last.headers['retry-after']).toMatch(/^[1-9]\d*$/);
    expect(last.headers['cache-control']).toBe('no-store');
  });
});
