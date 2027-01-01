import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  createOrganizationFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  CART_CURRENT_PATH,
  CART_LINES_PATH,
  PRICES_PATH,
  cartStorefrontRequest,
  cleanupCartProductFixture,
  cleanupCartStorefrontFixture,
  cleanupCartVariantPriceFixture,
  cleanupSecondTenantCartActor,
  createCartProductFixture,
  createCartStorefrontFixture,
  createCartVariantPriceFixture,
  createSecondTenantCartActor,
  createStorefrontCart,
  forceCartResolved,
  readCartRow,
  setCatalogPriceAmounts,
  uniqueStamp,
  updateChannelBindingAssortmentScope,
  type CartProductFixture,
  type CartStorefrontFixture,
  type CartVariantPriceFixture,
  type SecondTenantCartActor,
} from '@open-mercato/cart/modules/cart/__integration__/helpers';
import {
  BUYER_EVENTS_PATH,
  BUYER_THREAD_PATH,
  SETTINGS_PATH,
  THREADS_PATH,
  buyerCall,
  call,
  createActor,
  deleteConversationRows,
  deleteSettingsFixtures,
  insertThreadFixture,
  setMode,
  type Actor,
  type Json,
} from './helpers';

export const integrationMeta = {
  dependsOnModules: ['cart', 'ecommerce', 'catalog'],
};

/**
 * TC-ASSIST-010: proposal authoring, withdraw and re-author (spec §6.3, §6.4, §6.10, §10.2,
 * step AS3). Every fixture lives in a fresh tenant: organization A holds the main store, B is a
 * sibling organization (the cross-organization 404) and C is a child of A (a caller whose thread
 * sits in an organization other than the selected one). Threads are opened by the guest buyer, so
 * they start unassigned. The races are TC-ASSIST-011.
 */
const PRICE_KINDS_PATH = '/api/catalog/price-kinds';
const proposalsPath = (threadId: string) => `${THREADS_PATH}/${threadId}/proposals`;
const withdrawPath = (proposalId: string) => `/api/assisted_selling/proposals/${proposalId}/withdraw`;
const reauthorPath = (proposalId: string) => `/api/assisted_selling/proposals/${proposalId}/reauthor`;
const detailPath = (threadId: string) => `${THREADS_PATH}/${threadId}`;

const AUTHOR_FEATURES = ['assisted_selling.proposals.author', 'cart.proposals.author', 'assisted_selling.threads.view', 'cart.proposals.view'];
const PROPOSAL_TTL_SECONDS = 7200;
const STALE_VERSION = '2000-01-01T00:00:00.000Z';

type BuyerThread = { cartId: string; token: string; threadId: string };
type ProposalSnapshot = { proposalId: string; proposalCartId: string; messageId: string; expiresAt: string; rejectedLines: Json[] };
type ProposalRow = {
  status: string;
  organization_id: string;
  thread_id: string;
  proposal_cart_id: string;
  target_cart_id: string;
  superseded_by_proposal_id: string | null;
  authored_by_actor_type: string;
  authored_by_actor_id: string;
  expires_at: Date;
  resolved_at: Date | null;
};
type PricingRow = { unit_price_net: string | null; tax_rate: string | null; price_row_id: string | null };

function newKey(): string {
  return `qa-as10-${randomUUID()}`;
}

async function proposalRow(proposalId: string): Promise<ProposalRow> {
  return withClient(async (client) => {
    const { rows } = await client.query<ProposalRow>(
      `select status, organization_id, thread_id, proposal_cart_id, target_cart_id, superseded_by_proposal_id,
              authored_by_actor_type, authored_by_actor_id, expires_at, resolved_at
         from assisted_selling_proposals where id = $1`,
      [proposalId],
    );
    expect(rows[0], `proposal ${proposalId} should exist`).toBeTruthy();
    return rows[0];
  });
}

async function counters(threadId: string): Promise<{ live: number; published: number }> {
  return withClient(async (client) => {
    const thread = await client.query<{ live_proposal_count: number }>(`select live_proposal_count from assisted_selling_threads where id = $1`, [threadId]);
    const published = await client.query<{ count: string }>(
      `select count(*)::text as count from assisted_selling_proposals where thread_id = $1 and status = 'published' and deleted_at is null`,
      [threadId],
    );
    return { live: Number(thread.rows[0]?.live_proposal_count ?? -1), published: Number(published.rows[0]?.count ?? '0') };
  });
}

async function proposalCartsFor(targetCartId: string): Promise<Array<{ id: string; status: string }>> {
  return withClient(async (client) => {
    const { rows } = await client.query<{ id: string; status: string }>(
      `select id, status from carts where proposed_to_cart_id = $1 and kind = 'proposal' order by created_at, id`,
      [targetCartId],
    );
    return rows;
  });
}

async function cartLinePricing(cartId: string, productId: string): Promise<PricingRow> {
  return withClient(async (client) => {
    const { rows } = await client.query<PricingRow>(
      `select unit_price_net::text as unit_price_net, tax_rate::text as tax_rate, price_row_id
         from cart_lines where cart_id = $1 and product_id = $2 and deleted_at is null`,
      [cartId, productId],
    );
    expect(rows, `cart ${cartId} should hold one line of ${productId}`).toHaveLength(1);
    return rows[0];
  });
}

async function setProposalStatus(proposalId: string, status: string, options: { decrementLive?: boolean } = {}): Promise<void> {
  await withClient(async (client) => {
    const { rows } = await client.query<{ thread_id: string }>(
      `update assisted_selling_proposals set status = $2, resolved_at = case when $2 = 'published' then null else now() end, updated_at = now()
        where id = $1 returning thread_id`,
      [proposalId, status],
    );
    if (options.decrementLive && rows[0]) {
      await client.query(`update assisted_selling_threads set live_proposal_count = greatest(live_proposal_count - 1, 0) where id = $1`, [rows[0].thread_id]);
    }
  });
}

async function closeThread(threadId: string): Promise<void> {
  await withClient(async (client) => {
    await client.query(`update assisted_selling_threads set status = 'closed', closed_at = now(), updated_at = now() where id = $1`, [threadId]);
  });
}

async function softDeleteThread(threadId: string): Promise<void> {
  await withClient(async (client) => {
    await client.query(`update assisted_selling_threads set deleted_at = now() where id = $1`, [threadId]);
  });
}

async function threadRow(threadId: string): Promise<{ assigned_actor_id: string | null; organization_id: string }> {
  return withClient(async (client) => {
    const { rows } = await client.query<{ assigned_actor_id: string | null; organization_id: string }>(
      `select assigned_actor_id, organization_id from assisted_selling_threads where id = $1`,
      [threadId],
    );
    return rows[0];
  });
}

async function repParticipants(threadId: string): Promise<string[]> {
  return withClient(async (client) => {
    const { rows } = await client.query<{ actor_id: string }>(
      `select actor_id from assisted_selling_participants where thread_id = $1 and actor_type = 'rep' and deleted_at is null and left_at is null`,
      [threadId],
    );
    return rows.map((row) => row.actor_id);
  });
}

async function rawMessageBody(messageId: string): Promise<string | null> {
  return withClient(async (client) => {
    const { rows } = await client.query<{ body: string }>(`select body from assisted_selling_messages where id = $1`, [messageId]);
    return rows[0]?.body ?? null;
  });
}

async function proposalCartExtras(cartId: string): Promise<{ note: string | null; codeApplications: number }> {
  return withClient(async (client) => {
    const cart = await client.query<{ note: string | null }>(`select note from carts where id = $1`, [cartId]);
    const codes = await client.query<{ count: string }>(
      `select count(*)::text as count from cart_promotion_applications where cart_id = $1 and code_reservation_id is not null`,
      [cartId],
    );
    return { note: cart.rows[0]?.note ?? null, codeApplications: Number(codes.rows[0]?.count ?? '0') };
  });
}

async function postForId(request: APIRequestContext, token: string, path: string, data: Json, label: string): Promise<string> {
  const response = await apiRequest(request, 'POST', path, { token, data });
  expect(response.status(), `${label} create should be 201 (${await response.text()})`).toBe(201);
  return expectId((await readJsonSafe<{ id?: string }>(response))?.id, `${label} should return an id`);
}

test.describe('TC-ASSIST-010: proposal authoring, withdraw and re-author', () => {
  let superadminToken = '';
  let adminToken = '';
  let tenantActor: SecondTenantCartActor | null = null;
  let siblingOrganizationId: string | null = null;
  let childOrganizationId: string | null = null;
  let childBuilder: Actor | null = null;
  let outsider: Actor | null = null;
  let rep: Actor | null = null;
  let noCartAuthor: Actor | null = null;
  let wildcard: Actor | null = null;
  let multiOrg: Actor | null = null;
  let store: CartStorefrontFixture | null = null;
  let childStore: CartStorefrontFixture | null = null;
  let mainProduct: CartProductFixture | null = null;
  let otherProduct: CartProductFixture | null = null;
  let pricingProduct: CartProductFixture | null = null;
  let repricedProduct: CartProductFixture | null = null;
  let childProduct: CartProductFixture | null = null;
  let variantProduct: CartVariantPriceFixture | null = null;
  let secondPriceKindId: string | null = null;

  test.beforeAll(async ({ request }) => {
    test.setTimeout(300_000);
    superadminToken = await getAuthToken(request, 'superadmin');
    adminToken = await getAuthToken(request, 'admin');
    const stamp = uniqueStamp();
    tenantActor = await createSecondTenantCartActor(request, superadminToken, stamp);
    const { tenantId, organizationId } = tenantActor;
    siblingOrganizationId = await createOrganizationFixture(request, superadminToken, { name: `QA ASSIST10 Org B ${stamp}`, tenantId });
    childOrganizationId = await createOrganizationFixture(request, superadminToken, { name: `QA ASSIST10 Org C ${stamp}`, tenantId, parentId: organizationId });

    outsider = await createActor(request, superadminToken, {
      tenantId, organizationId: siblingOrganizationId, organizations: [siblingOrganizationId], features: ['*'], stamp, label: 'a10-outsider',
    });
    childBuilder = await createActor(request, superadminToken, {
      tenantId, organizationId: childOrganizationId, organizations: null, features: ['*'], stamp, label: 'a10-child-builder',
    });
    rep = await createActor(request, superadminToken, {
      tenantId, organizationId, organizations: [organizationId], features: AUTHOR_FEATURES, stamp, label: 'a10-rep', name: `QA Assist10 Rep ${stamp}`,
    });
    noCartAuthor = await createActor(request, superadminToken, {
      tenantId, organizationId, organizations: [organizationId], features: ['assisted_selling.*', 'cart.proposals.view'], stamp, label: 'a10-no-cart-author',
    });
    wildcard = await createActor(request, superadminToken, {
      tenantId, organizationId, organizations: null, features: ['assisted_selling.*', 'cart.*'], stamp, label: 'a10-wildcard',
    });
    multiOrg = await createActor(request, superadminToken, {
      tenantId, organizationId, organizations: [organizationId, childOrganizationId], features: AUTHOR_FEATURES, stamp, label: 'a10-multi-org',
    });

    store = await createCartStorefrontFixture(request, tenantActor.token);
    childStore = await createCartStorefrontFixture(request, childBuilder.token);
    for (const [token, storeId] of [[tenantActor.token, store.storeId], [childBuilder.token, childStore.storeId]] as const) {
      const saved = await call(request, 'PUT', SETTINGS_PATH(storeId), token, { data: { mode: 'rep', proposalTtlSeconds: PROPOSAL_TTL_SECONDS } });
      expect(saved.status, `settings save should be 200 (${saved.text})`).toBe(200);
    }

    const salesChannelId = store.salesChannelId;
    mainProduct = await createCartProductFixture(request, tenantActor.token, { stamp, label: 'a10-main', salesChannelId });
    otherProduct = await createCartProductFixture(request, tenantActor.token, { stamp, label: 'a10-other', salesChannelId });
    pricingProduct = await createCartProductFixture(request, tenantActor.token, { stamp, label: 'a10-pricing', salesChannelId, unitPriceNet: 20, unitPriceGross: 24.6, taxRate: 23 });
    repricedProduct = await createCartProductFixture(request, tenantActor.token, { stamp, label: 'a10-repriced', salesChannelId });
    variantProduct = await createCartVariantPriceFixture(request, tenantActor.token, { stamp, label: 'a10-variants' });
    childProduct = await createCartProductFixture(request, childBuilder.token, { stamp, label: 'a10-child', salesChannelId: childStore.salesChannelId });

    secondPriceKindId = await postForId(
      request,
      tenantActor.token,
      PRICE_KINDS_PATH,
      { code: `qa_as10_staff_${stamp}`.replace(/-/g, '_').toLowerCase(), title: `QA Assist10 staff ${stamp}`, displayMode: 'excluding-tax' },
      'second price kind',
    );
    await postForId(
      request,
      tenantActor.token,
      PRICES_PATH,
      { productId: pricingProduct.productId, priceKindId: secondPriceKindId, currencyCode: 'EUR', unitPriceNet: 3, unitPriceGross: 3.69 },
      'second price row',
    );
  });

  test.afterAll(async ({ request }) => {
    const tenantId = tenantActor?.tenantId ?? null;
    try {
      if (tenantId) {
        await deleteConversationRows({ tenantId });
        await deleteSettingsFixtures([store?.storeId, childStore?.storeId]);
        await withClient(async (client) => {
          await client.query(`update carts set kind = 'basket', proposed_to_cart_id = null where tenant_id = $1 and kind = 'proposal'`, [tenantId]);
          await client.query(`delete from carts where tenant_id = $1`, [tenantId]);
        }).catch(() => undefined);
        await withClient(async (client) => {
          await client.query(`delete from action_logs where tenant_id = $1`, [tenantId]);
        }).catch(() => undefined);
      }
    } finally {
      const token = tenantActor?.token ?? null;
      await cleanupCartProductFixture(request, childBuilder?.token ?? null, childProduct);
      for (const product of [mainProduct, otherProduct, pricingProduct, repricedProduct]) await cleanupCartProductFixture(request, token, product);
      await cleanupCartVariantPriceFixture(request, token, variantProduct);
      if (token && secondPriceKindId) {
        await apiRequest(request, 'DELETE', `${PRICE_KINDS_PATH}?id=${encodeURIComponent(secondPriceKindId)}`, { token }).catch(() => undefined);
      }
      await cleanupCartStorefrontFixture(request, childBuilder?.token ?? null, childStore);
      await cleanupCartStorefrontFixture(request, token, store);
      for (const actor of [multiOrg, wildcard, noCartAuthor, rep, childBuilder, outsider]) {
        if (!actor) continue;
        await deleteUserIfExists(request, superadminToken, actor.userId);
        await deleteRoleIfExists(request, superadminToken, actor.roleId);
      }
      await deleteOrganizationIfExists(request, superadminToken, childOrganizationId);
      await deleteOrganizationIfExists(request, superadminToken, siblingOrganizationId);
      if (superadminToken) await cleanupSecondTenantCartActor(request, superadminToken, tenantActor);
    }
  });

  async function buyerThread(target: CartStorefrontFixture = store!): Promise<BuyerThread> {
    const cart = await createStorefrontCart(target.hostname);
    const opened = await buyerCall(target.hostname, 'POST', BUYER_THREAD_PATH, { cartToken: cart.token });
    expect(opened.status, `buyer thread open should be 201 (${opened.text})`).toBe(201);
    return { ...cart, threadId: (opened.body.result as Json).threadId as string };
  }

  async function eventsCursor(thread: BuyerThread, target: CartStorefrontFixture = store!): Promise<string> {
    const events = await buyerCall(target.hostname, 'GET', BUYER_EVENTS_PATH, { cartToken: thread.token });
    expect(events.status, events.text).toBe(200);
    return events.body.cursor as string;
  }

  async function expectEventsList(thread: BuyerThread, since: string, proposalId: string): Promise<string> {
    const events = await buyerCall(store!.hostname, 'GET', `${BUYER_EVENTS_PATH}?since=${since}`, { cartToken: thread.token });
    expect(events.status, `the buyer cursor moved (${events.text})`).toBe(200);
    expect(events.body.changed).toBe(true);
    expect(events.body.proposalIds).toEqual(expect.arrayContaining([proposalId]));
    return events.body.cursor as string;
  }

  async function author(
    request: APIRequestContext,
    token: string,
    threadId: string,
    data: Json,
    selectedOrgId?: string,
  ) {
    return call(request, 'POST', proposalsPath(threadId), token, { data, selectedOrgId });
  }

  async function authored(request: APIRequestContext, thread: BuyerThread, lines: Json[], note?: string): Promise<ProposalSnapshot> {
    const created = await author(request, rep!.token, thread.threadId, { lines, idempotencyKey: newKey(), ...(note ? { note } : {}) });
    expect(created.status, `author should be 201 (${created.text})`).toBe(201);
    return created.body.result as ProposalSnapshot;
  }

  async function detailProposals(request: APIRequestContext, threadId: string): Promise<Json[]> {
    const detail = await call(request, 'GET', detailPath(threadId), rep!.token);
    expect(detail.status, detail.text).toBe(200);
    return detail.body.proposals as Json[];
  }

  async function withScope<T>(request: APIRequestContext, categoryIds: string[], run: () => Promise<T>): Promise<T> {
    await updateChannelBindingAssortmentScope(request, tenantActor!.token, store!.channelBindingId, { categoryIds });
    try {
      return await run();
    } finally {
      await updateChannelBindingAssortmentScope(request, tenantActor!.token, store!.channelBindingId, null);
    }
  }

  async function withModeOff<T>(request: APIRequestContext, run: () => Promise<T>): Promise<T> {
    await setMode(request, tenantActor!.token, store!.storeId, 'off');
    try {
      return await run();
    } finally {
      await setMode(request, tenantActor!.token, store!.storeId, 'rep');
    }
  }

  const mainLine = (quantity = '2'): Json => ({ productId: mainProduct!.productId, quantity });

  test('TC-ASSIST-010a: author on a guest basket: actor, expiry, encrypted note, counter, participant and the buyer cursor', async ({ request }) => {
    test.setTimeout(180_000);
    const thread = await buyerThread();
    const cursor = await eventsCursor(thread);
    expect(await threadRow(thread.threadId)).toMatchObject({ assigned_actor_id: null });

    const spoofed = await author(request, rep!.token, thread.threadId, { lines: [mainLine()], idempotencyKey: newKey(), authoredByActorId: wildcard!.userId });
    expect(spoofed.status, 'a body-supplied actor id is an unknown key').toBe(400);

    const note = `QA assist10 proposal note ${uniqueStamp()}`;
    const before = Date.now();
    const created = await author(request, rep!.token, thread.threadId, { lines: [mainLine()], note: `  ${note}  `, idempotencyKey: newKey() });
    expect(created.status, created.text).toBe(201);
    const result = created.body.result as ProposalSnapshot;
    expect(result).toEqual({
      proposalId: expect.any(String),
      proposalCartId: expect.any(String),
      messageId: expect.any(String),
      expiresAt: expect.any(String),
      rejectedLines: [],
    });

    const row = await proposalRow(result.proposalId);
    expect(row).toMatchObject({
      status: 'published',
      authored_by_actor_type: 'rep',
      authored_by_actor_id: rep!.userId,
      proposal_cart_id: result.proposalCartId,
      target_cart_id: thread.cartId,
      superseded_by_proposal_id: null,
    });
    const proposalCart = await readCartRow(result.proposalCartId);
    expect(proposalCart).toMatchObject({ status: 'active' });
    expect(row.expires_at.getTime(), "the row's expiry is the proposal cart's").toBe(new Date(proposalCart!.expiresAt).getTime());
    expect(new Date(result.expiresAt).getTime()).toBe(row.expires_at.getTime());
    const ttlMs = row.expires_at.getTime() - before;
    expect(ttlMs, 'the store proposal_ttl_seconds drives the expiry').toBeGreaterThan((PROPOSAL_TTL_SECONDS - 120) * 1000);
    expect(ttlMs).toBeLessThan((PROPOSAL_TTL_SECONDS + 120) * 1000);

    const raw = await rawMessageBody(result.messageId);
    expect(raw, 'the proposal message is stored').not.toBeNull();
    expect(raw).not.toContain(note);
    const detail = await call(request, 'GET', detailPath(thread.threadId), rep!.token);
    expect(detail.status, detail.text).toBe(200);
    expect(detail.body.messages as Json[]).toContainEqual(expect.objectContaining({ id: result.messageId, body: note, proposalId: result.proposalId }));
    const extras = await proposalCartExtras(result.proposalCartId);
    expect(extras.note ?? '', 'the proposal cart carries no note').toBe('');
    expect(extras.codeApplications, 'the proposal cart carries no code').toBe(0);

    expect(await counters(thread.threadId)).toEqual({ live: 1, published: 1 });
    expect(await repParticipants(thread.threadId)).toEqual([rep!.userId]);
    expect((await threadRow(thread.threadId)).assigned_actor_id, 'an unassigned thread is assigned to the author').toBe(rep!.userId);

    await expectEventsList(thread, cursor, result.proposalId);
  });

  test('TC-ASSIST-010b: author refusals: replay, key mismatch, strict body, store line limit, mode off, closed and erased threads', async ({ request }) => {
    test.setTimeout(180_000);
    const thread = await buyerThread();
    const key = newKey();
    const body = { lines: [mainLine()], idempotencyKey: key };
    const first = await author(request, rep!.token, thread.threadId, body);
    expect(first.status, first.text).toBe(201);
    const replay = await author(request, rep!.token, thread.threadId, body);
    expect(replay.status, replay.text).toBe(200);
    expect(replay.body).toEqual(first.body);
    expect(await proposalCartsFor(thread.cartId), 'a replay creates no second proposal cart').toHaveLength(1);

    const mismatch = await author(request, rep!.token, thread.threadId, { lines: [mainLine('3')], idempotencyKey: key });
    expect(mismatch.status, mismatch.text).toBe(409);
    expect(mismatch.body).toMatchObject({ code: 'idempotency_key_mismatch' });

    for (const extra of [{ assortmentScope: { categoryIds: [] } }, { buyerContext: { customerId: null } }]) {
      const refused = await author(request, rep!.token, thread.threadId, { lines: [mainLine()], idempotencyKey: newKey(), ...extra });
      expect(refused.status, `${Object.keys(extra)[0]} in the body (${refused.text})`).toBe(400);
    }
    const zero = await author(request, rep!.token, thread.threadId, { lines: [mainLine('0')], idempotencyKey: newKey() });
    expect(zero.status, 'quantity 0').toBe(400);

    const limited = await call(request, 'PUT', SETTINGS_PATH(store!.storeId), tenantActor!.token, { data: { maxProposalLines: 2 } });
    expect(limited.status, limited.text).toBe(200);
    try {
      const tooMany = await author(request, rep!.token, thread.threadId, {
        lines: [mainLine(), { productId: otherProduct!.productId, quantity: '1' }, { productId: repricedProduct!.productId, quantity: '1' }],
        idempotencyKey: newKey(),
      });
      expect(tooMany.status, tooMany.text).toBe(400);
      expect(tooMany.body.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'too_big', maximum: 2, path: ['lines'] })]));
    } finally {
      const restored = await call(request, 'PUT', SETTINGS_PATH(store!.storeId), tenantActor!.token, { data: { maxProposalLines: 50 } });
      expect(restored.status, restored.text).toBe(200);
    }

    await withModeOff(request, async () => {
      const off = await author(request, rep!.token, thread.threadId, { lines: [mainLine()], idempotencyKey: newKey() });
      expect(off.status, off.text).toBe(409);
      expect(off.body).toMatchObject({ code: 'assisted_selling_unavailable' });
    });
    expect(await proposalCartsFor(thread.cartId), 'no refusal created a proposal cart').toHaveLength(1);
    expect(await counters(thread.threadId)).toEqual({ live: 1, published: 1 });

    const scopeRow = { tenantId: tenantActor!.tenantId, organizationId: tenantActor!.organizationId, storeId: store!.storeId };
    const closed = await insertThreadFixture({ ...scopeRow, status: 'closed', minutesAgo: 5 });
    const onClosed = await author(request, rep!.token, closed, { lines: [mainLine()], idempotencyKey: newKey() });
    expect(onClosed.status, onClosed.text).toBe(409);
    expect(onClosed.body).toMatchObject({ code: 'thread_closed' });

    const erased = await insertThreadFixture({ ...scopeRow, status: 'open', minutesAgo: 5 });
    await softDeleteThread(erased);
    const onErased = await author(request, rep!.token, erased, { lines: [mainLine()], idempotencyKey: newKey() });
    expect(onErased.status, onErased.text).toBe(404);
    expect(onErased.body).toMatchObject({ code: 'thread_not_found' });
  });

  test('TC-ASSIST-010c: author rejections: assortment scope, every line restricted, several variants and a simple product', async ({ request }) => {
    test.setTimeout(180_000);
    const thread = await buyerThread();
    await withScope(request, [mainProduct!.categoryId], async () => {
      const partial = await author(request, rep!.token, thread.threadId, {
        lines: [mainLine(), { productId: otherProduct!.productId, quantity: '1' }],
        idempotencyKey: newKey(),
      });
      expect(partial.status, partial.text).toBe(201);
      expect((partial.body.result as ProposalSnapshot).rejectedLines).toEqual([
        { productId: otherProduct!.productId, variantId: null, reason: 'product_unavailable' },
      ]);

      const empty = await author(request, rep!.token, thread.threadId, {
        lines: [{ productId: otherProduct!.productId, quantity: '1' }],
        idempotencyKey: newKey(),
      });
      expect(empty.status, empty.text).toBe(422);
      expect(empty.body).toMatchObject({
        code: 'proposal_empty',
        rejectedLines: [{ productId: otherProduct!.productId, variantId: null, reason: 'product_unavailable' }],
      });
    });
    expect(await proposalCartsFor(thread.cartId), 'a proposal_empty refusal leaves no proposal cart').toHaveLength(1);
    expect(await counters(thread.threadId)).toEqual({ live: 1, published: 1 });

    const variants = await author(request, rep!.token, thread.threadId, {
      lines: [
        { productId: mainProduct!.productId, variantId: '', quantity: '1' },
        { productId: variantProduct!.productId, variantId: '', quantity: '1' },
      ],
      idempotencyKey: newKey(),
    });
    expect(variants.status, variants.text).toBe(201);
    const snapshot = variants.body.result as ProposalSnapshot;
    expect(snapshot.rejectedLines).toEqual([{ productId: variantProduct!.productId, variantId: null, reason: 'variant_required' }]);
    await cartLinePricing(snapshot.proposalCartId, mainProduct!.productId);
  });

  test('TC-ASSIST-010d: the proposal line is priced exactly like the guest buyer\'s own line', async ({ request }) => {
    test.setTimeout(180_000);
    const thread = await buyerThread();
    const added = await cartStorefrontRequest(store!.hostname, CART_LINES_PATH, {
      method: 'POST',
      cartToken: thread.token,
      body: { productId: pricingProduct!.productId, quantity: '2' },
    });
    expect(added.status, added.text).toBe(201);
    const current = await cartStorefrontRequest(store!.hostname, CART_CURRENT_PATH, { method: 'GET', cartToken: thread.token });
    expect(current.status, current.text).toBe(200);
    const buyerLine = await cartLinePricing(thread.cartId, pricingProduct!.productId);
    expect(buyerLine.price_row_id, 'the buyer line is priced').not.toBeNull();

    const snapshot = await authored(request, thread, [{ productId: pricingProduct!.productId, quantity: '2' }]);
    const proposalLine = await cartLinePricing(snapshot.proposalCartId, pricingProduct!.productId);
    expect(proposalLine).toEqual(buyerLine);

    const detailed = (await detailProposals(request, thread.threadId)).find((row) => row.id === snapshot.proposalId)!;
    expect((detailed.lines as Json[])[0]).toMatchObject({ productId: pricingProduct!.productId, priceRowId: buyerLine.price_row_id });
  });

  test('TC-ASSIST-010e: a caller authors on a thread in a non-selected organization', async ({ request }) => {
    test.setTimeout(180_000);
    const thread = await buyerThread(childStore!);
    const created = await author(
      request,
      multiOrg!.token,
      thread.threadId,
      { lines: [{ productId: childProduct!.productId, quantity: '1' }], idempotencyKey: newKey() },
      tenantActor!.organizationId,
    );
    expect(created.status, created.text).toBe(201);
    const result = created.body.result as ProposalSnapshot;
    expect(await proposalRow(result.proposalId)).toMatchObject({ organization_id: childOrganizationId, authored_by_actor_id: multiOrg!.userId });
    const proposalCart = await withClient(async (client) => (await client.query<{ organization_id: string }>(`select organization_id from carts where id = $1`, [result.proposalCartId])).rows[0]);
    expect(proposalCart.organization_id, 'the nested cart command runs in the thread organization').toBe(childOrganizationId);
    expect(await repParticipants(thread.threadId)).toEqual([multiOrg!.userId]);
  });

  test('TC-ASSIST-010f: access matrix of the three routes', async ({ request }) => {
    test.setTimeout(180_000);
    const thread = await buyerThread();
    const lines = [mainLine()];

    const anonymous = await author(request, '', thread.threadId, { lines, idempotencyKey: newKey() });
    expect(anonymous.status).toBe(401);
    const missingCartFeature = await author(request, noCartAuthor!.token, thread.threadId, { lines, idempotencyKey: newKey() });
    expect(missingCartFeature.status, missingCartFeature.text).toBe(403);
    const otherOrganization = await author(request, outsider!.token, thread.threadId, { lines, idempotencyKey: newKey() });
    expect(otherOrganization.status, otherOrganization.text).toBe(404);
    expect(otherOrganization.body).toMatchObject({ code: 'thread_not_found' });
    const otherTenant = await author(request, adminToken, thread.threadId, { lines, idempotencyKey: newKey() });
    expect(otherTenant.status, otherTenant.text).toBe(404);
    const invalidId = await author(request, rep!.token, 'not-a-uuid', { lines, idempotencyKey: newKey() });
    expect(invalidId.status).toBe(400);
    expect(invalidId.body).toMatchObject({ code: 'invalid_thread_id' });
    expect(await proposalCartsFor(thread.cartId), 'no refused caller created a proposal cart').toHaveLength(0);

    const byWildcard = await author(request, wildcard!.token, thread.threadId, { lines, idempotencyKey: newKey() });
    expect(byWildcard.status, `assisted_selling.* with cart.* authors (${byWildcard.text})`).toBe(201);
    const proposalId = (byWildcard.body.result as ProposalSnapshot).proposalId;

    for (const [label, path, data] of [
      ['withdraw', withdrawPath(proposalId), {}],
      ['re-author', reauthorPath(proposalId), { idempotencyKey: newKey() }],
    ] as const) {
      expect((await call(request, 'POST', path, '', { data })).status, `${label} without a principal`).toBe(401);
      expect((await call(request, 'POST', path, noCartAuthor!.token, { data })).status, `${label} without cart.proposals.author`).toBe(403);
      for (const token of [outsider!.token, adminToken]) {
        const hidden = await call(request, 'POST', path, token, { data });
        expect(hidden.status, `${label} from another organization or tenant (${hidden.text})`).toBe(404);
        expect(hidden.body).toMatchObject({ code: 'proposal_not_found' });
      }
      const unknown = await call(request, 'POST', path.replace(proposalId, randomUUID()), rep!.token, { data });
      expect(unknown.status, `${label} of an unknown proposal`).toBe(404);
      expect(unknown.body).toMatchObject({ code: 'proposal_not_found' });
      const invalid = await call(request, 'POST', path.replace(proposalId, 'not-a-uuid'), rep!.token, { data });
      expect(invalid.status).toBe(400);
      expect(invalid.body).toMatchObject({ code: 'invalid_proposal_id' });
    }
    expect(await proposalRow(proposalId)).toMatchObject({ status: 'published', superseded_by_proposal_id: null });
  });

  test('TC-ASSIST-010g: withdraw: version, not live, already resolved, the abandoned resume and a closed thread', async ({ request }) => {
    test.setTimeout(240_000);
    const thread = await buyerThread();
    const first = await authored(request, thread, [mainLine()]);
    const cursor = await eventsCursor(thread);

    const stale = await call(request, 'POST', withdrawPath(first.proposalId), rep!.token, { data: { updatedAt: STALE_VERSION } });
    expect(stale.status, stale.text).toBe(409);
    expect(await proposalRow(first.proposalId)).toMatchObject({ status: 'published' });

    const version = (await detailProposals(request, thread.threadId)).find((row) => row.id === first.proposalId)!.updatedAt as string;
    const withdrawn = await call(request, 'POST', withdrawPath(first.proposalId), rep!.token, { data: { updatedAt: version } });
    expect(withdrawn.status, withdrawn.text).toBe(200);
    expect(withdrawn.body).toEqual({ ok: true, result: { proposalId: first.proposalId, status: 'withdrawn', updatedAt: expect.any(String) } });
    expect((await readCartRow(first.proposalCartId))?.status).toBe('abandoned');
    expect(await counters(thread.threadId)).toEqual({ live: 0, published: 0 });
    const detailed = (await detailProposals(request, thread.threadId)).find((row) => row.id === first.proposalId)!;
    expect(detailed).toMatchObject({ status: 'withdrawn', resolvedAt: expect.any(String) });
    await expectEventsList(thread, cursor, first.proposalId);

    const again = await call(request, 'POST', withdrawPath(first.proposalId), rep!.token, { data: {} });
    expect(again.status, again.text).toBe(409);
    expect(again.body).toMatchObject({ code: 'proposal_not_live', status: 'withdrawn' });

    const expiredCart = await authored(request, thread, [mainLine()]);
    await forceCartResolved(expiredCart.proposalCartId, 'expired', new Date().toISOString());
    const resolved = await call(request, 'POST', withdrawPath(expiredCart.proposalId), rep!.token, { data: {} });
    expect(resolved.status, resolved.text).toBe(409);
    expect(resolved.body).toMatchObject({ code: 'proposal_already_resolved', status: 'expired' });
    expect(await proposalRow(expiredCart.proposalId)).toMatchObject({ status: 'published' });
    expect(await counters(thread.threadId)).toEqual({ live: 1, published: 1 });

    const abandonedCart = await authored(request, thread, [mainLine()]);
    await forceCartResolved(abandonedCart.proposalCartId, 'abandoned', new Date().toISOString());
    const resumed = await call(request, 'POST', withdrawPath(abandonedCart.proposalId), rep!.token, { data: {} });
    expect(resumed.status, `a cart already abandoned resumes the withdraw (${resumed.text})`).toBe(200);
    expect(await proposalRow(abandonedCart.proposalId)).toMatchObject({ status: 'withdrawn' });
    expect(await counters(thread.threadId)).toEqual({ live: 1, published: 1 });

    const closedThread = await buyerThread();
    const onClosed = await authored(request, closedThread, [mainLine()]);
    await closeThread(closedThread.threadId);
    const closedWithdraw = await call(request, 'POST', withdrawPath(onClosed.proposalId), rep!.token, { data: {} });
    expect(closedWithdraw.status, `withdraw works on a closed thread (${closedWithdraw.text})`).toBe(200);
    expect((await readCartRow(onClosed.proposalCartId))?.status).toBe('abandoned');
    expect(await counters(closedThread.threadId)).toEqual({ live: 0, published: 0 });
  });

  test('TC-ASSIST-010h: re-author from terminal rows links a freshly priced successor and keeps the old status', async ({ request }) => {
    test.setTimeout(300_000);
    const repricedLine = { productId: repricedProduct!.productId, quantity: '1' };
    const thread = await buyerThread();
    const old = await authored(request, thread, [repricedLine]);
    const oldPrice = await cartLinePricing(old.proposalCartId, repricedProduct!.productId);
    expect(Number(oldPrice.unit_price_net)).toBe(10);
    const withdrawn = await call(request, 'POST', withdrawPath(old.proposalId), rep!.token, { data: {} });
    expect(withdrawn.status, withdrawn.text).toBe(200);

    await setCatalogPriceAmounts(repricedProduct!.priceId, '15.0000', '18.0000');
    const key = newKey();
    const note = `QA assist10 re-author ${uniqueStamp()}`;
    const reauthored = await call(request, 'POST', reauthorPath(old.proposalId), rep!.token, { data: { idempotencyKey: key, note } });
    expect(reauthored.status, reauthored.text).toBe(201);
    const successor = reauthored.body.result as ProposalSnapshot;
    expect(successor.proposalId).not.toBe(old.proposalId);
    const newPrice = await cartLinePricing(successor.proposalCartId, repricedProduct!.productId);
    expect(Number(newPrice.unit_price_net), 'the successor is priced fresh').toBe(15);
    expect(await proposalRow(old.proposalId)).toMatchObject({ status: 'withdrawn', superseded_by_proposal_id: successor.proposalId });
    expect(await proposalRow(successor.proposalId)).toMatchObject({ status: 'published', authored_by_actor_id: rep!.userId });
    expect(await counters(thread.threadId)).toEqual({ live: 1, published: 1 });

    const replay = await call(request, 'POST', reauthorPath(old.proposalId), rep!.token, { data: { idempotencyKey: key, note } });
    expect(replay.status, replay.text).toBe(200);
    expect(replay.body).toEqual(reauthored.body);
    const second = await call(request, 'POST', reauthorPath(old.proposalId), rep!.token, { data: { idempotencyKey: newKey() } });
    expect(second.status, second.text).toBe(409);
    expect(second.body).toMatchObject({ code: 'proposal_already_superseded' });
    expect(await counters(thread.threadId)).toEqual({ live: 1, published: 1 });

    const terminal: Array<{ status: string; cartStatus: 'expired' | 'abandoned' }> = [
      { status: 'expired', cartStatus: 'expired' },
      { status: 'rejected', cartStatus: 'abandoned' },
      { status: 'superseded', cartStatus: 'abandoned' },
    ];
    for (const ending of terminal) {
      const endedThread = await buyerThread();
      const ended = await authored(request, endedThread, [mainLine()]);
      await setProposalStatus(ended.proposalId, ending.status, { decrementLive: true });
      await forceCartResolved(ended.proposalCartId, ending.cartStatus, new Date().toISOString());
      const fresh = await call(request, 'POST', reauthorPath(ended.proposalId), rep!.token, { data: { idempotencyKey: newKey() } });
      expect(fresh.status, `re-author from ${ending.status} (${fresh.text})`).toBe(201);
      const next = fresh.body.result as ProposalSnapshot;
      expect(await proposalRow(ended.proposalId), `the ${ending.status} row keeps its status and gains the link`).toMatchObject({
        status: ending.status,
        superseded_by_proposal_id: next.proposalId,
      });
      expect(await proposalRow(next.proposalId)).toMatchObject({ status: 'published' });
      await cartLinePricing(next.proposalCartId, mainProduct!.productId);
      expect(await counters(endedThread.threadId)).toEqual({ live: 1, published: 1 });
    }
  });

  test('TC-ASSIST-010i: re-author of a live proposal, its refusals and the reject-first failure path', async ({ request }) => {
    test.setTimeout(300_000);
    const thread = await buyerThread();
    const live = await authored(request, thread, [mainLine()]);
    const replaced = await call(request, 'POST', reauthorPath(live.proposalId), rep!.token, { data: { idempotencyKey: newKey() } });
    expect(replaced.status, replaced.text).toBe(201);
    const successor = replaced.body.result as ProposalSnapshot;
    expect((await readCartRow(live.proposalCartId))?.status, 'the old cart is rejected first').toBe('abandoned');
    expect(await proposalRow(live.proposalId)).toMatchObject({ status: 'superseded', superseded_by_proposal_id: successor.proposalId });
    expect(await counters(thread.threadId)).toEqual({ live: 1, published: 1 });

    await setProposalStatus(successor.proposalId, 'accepted', { decrementLive: true });
    const accepted = await call(request, 'POST', reauthorPath(successor.proposalId), rep!.token, { data: { idempotencyKey: newKey() } });
    expect(accepted.status, accepted.text).toBe(409);
    expect(accepted.body).toMatchObject({ code: 'proposal_already_accepted' });

    const offThread = await buyerThread();
    const offLive = await authored(request, offThread, [mainLine()]);
    await withModeOff(request, async () => {
      const off = await call(request, 'POST', reauthorPath(offLive.proposalId), rep!.token, { data: { idempotencyKey: newKey() } });
      expect(off.status, off.text).toBe(409);
      expect(off.body).toMatchObject({ code: 'assisted_selling_unavailable' });
    });
    expect(await proposalRow(offLive.proposalId)).toMatchObject({ status: 'published', superseded_by_proposal_id: null });
    expect((await readCartRow(offLive.proposalCartId))?.status, 'a refused re-author leaves the live cart untouched').toBe('active');
    expect(await counters(offThread.threadId)).toEqual({ live: 1, published: 1 });

    await withScope(request, [otherProduct!.categoryId], async () => {
      const restricted = await call(request, 'POST', reauthorPath(offLive.proposalId), rep!.token, { data: { idempotencyKey: newKey() } });
      expect(restricted.status, restricted.text).toBe(422);
      expect(restricted.body).toMatchObject({
        code: 'proposal_empty',
        rejectedLines: [{ productId: mainProduct!.productId, reason: 'product_unavailable' }],
      });
    });
    expect(await proposalRow(offLive.proposalId), 'after the reject, a failed successor withdraws the old row').toMatchObject({
      status: 'withdrawn',
      superseded_by_proposal_id: null,
    });
    expect((await readCartRow(offLive.proposalCartId))?.status).toBe('abandoned');
    expect(await counters(offThread.threadId), 'the counter drops once').toEqual({ live: 0, published: 0 });
    expect(await proposalCartsFor(offThread.cartId), 'the failed successor left no proposal cart').toHaveLength(1);

    const closedThread = await buyerThread();
    const onClosed = await authored(request, closedThread, [mainLine()]);
    await closeThread(closedThread.threadId);
    const closed = await call(request, 'POST', reauthorPath(onClosed.proposalId), rep!.token, { data: { idempotencyKey: newKey() } });
    expect(closed.status, closed.text).toBe(409);
    expect(closed.body).toMatchObject({ code: 'thread_closed' });
    expect(await proposalRow(onClosed.proposalId)).toMatchObject({ status: 'published', superseded_by_proposal_id: null });
    expect((await readCartRow(onClosed.proposalCartId))?.status).toBe('active');
  });
});
