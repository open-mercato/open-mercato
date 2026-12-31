import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  createOrganizationFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import {
  CART_LINES_PATH,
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
} from '@open-mercato/cart/modules/cart/__integration__/helpers';
import {
  THREADS_PATH,
  assignedActorOf,
  call,
  childRows,
  createActor,
  deleteConversationRows,
  deleteSettingsFixtures,
  insertThreadFixture,
  openThread,
  setCartColumns,
  setMode,
  type Actor,
  type Json,
} from './helpers';

export const integrationMeta = {
  dependsOnModules: ['cart', 'ecommerce'],
};

/**
 * TC-ASSIST-006: staff thread detail, join, leave, assign and messages (spec §6.1, §6.10,
 * §10.1 rows `GET /threads/:id` and `POST /threads/:id/{join,leave,assign,messages}`, step AS2b).
 * The main fixtures live in a fresh tenant; the seeded `employee` of the default tenant covers
 * the employee role (#8405) and the cross-tenant boundary. Proposal rows are DB fixtures (AS3
 * writes them), one on a real proposal-kind cart with a priced line and one on a missing cart.
 */
const detailPath = (threadId: string) => `${THREADS_PATH}/${threadId}`;
const actionPath = (threadId: string, action: 'join' | 'leave' | 'assign' | 'messages') => `${THREADS_PATH}/${threadId}/${action}`;

const REP_FEATURES = ['assisted_selling.threads.view', 'assisted_selling.threads.participate', 'assisted_selling.messages.post', 'cart.proposals.view'];

function tokenSubject(token: string): string {
  const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { sub?: string };
  if (!payload.sub) throw new Error('[internal] token without a subject');
  return payload.sub;
}

async function threadColumns(threadId: string) {
  return withClient(async (client) => {
    const { rows } = await client.query<{ assigned_actor_id: string | null; updated_at: Date; last_activity_at: Date }>(
      `select assigned_actor_id, updated_at, last_activity_at from assisted_selling_threads where id = $1`,
      [threadId],
    );
    return rows[0];
  });
}

async function participantRows(threadId: string) {
  return withClient(async (client) => {
    const { rows } = await client.query<{ id: string; actor_id: string | null; actor_type: string; left_at: Date | null }>(
      `select id, actor_id, actor_type, left_at from assisted_selling_participants where thread_id = $1 and deleted_at is null`,
      [threadId],
    );
    return rows;
  });
}

async function insertParticipantFixture(input: { threadId: string; tenantId: string; organizationId: string; actorType: 'buyer' | 'rep'; actorId: string | null }) {
  await withClient(async (client) => {
    await client.query(
      `insert into assisted_selling_participants
         (id, organization_id, tenant_id, thread_id, actor_type, actor_id, display_name, joined_at, created_at, updated_at)
       values (gen_random_uuid(), $1, $2, $3, $4, $5, null, now(), now(), now())`,
      [input.organizationId, input.tenantId, input.threadId, input.actorType, input.actorId],
    );
  });
}

async function insertProposalFixture(input: {
  threadId: string;
  tenantId: string;
  organizationId: string;
  proposalCartId: string | null;
  targetCartId: string;
  authorId: string;
}): Promise<string> {
  return withClient(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `insert into assisted_selling_proposals
         (id, organization_id, tenant_id, thread_id, proposal_cart_id, target_cart_id, authored_by_actor_type, authored_by_actor_id,
          status, published_at, expires_at, idempotency_key, request_digest, created_at, updated_at)
       values (gen_random_uuid(), $1, $2, $3, coalesce($4::uuid, gen_random_uuid()), $5, 'rep', $6,
          'published', now(), now() + interval '1 day', gen_random_uuid()::text, 'qa-digest', now(), now())
       returning id`,
      [input.organizationId, input.tenantId, input.threadId, input.proposalCartId, input.targetCartId, input.authorId],
    );
    return rows[0].id;
  });
}

async function softDeleteThread(threadId: string) {
  await withClient(async (client) => {
    await client.query(`update assisted_selling_threads set deleted_at = now() where id = $1`, [threadId]);
  });
}

async function rawMessageBodies(threadId: string): Promise<string[]> {
  return (await childRows(threadId)).messages.map((row) => row.body);
}

async function detailOf(request: APIRequestContext, token: string, threadId: string) {
  const detail = await call(request, 'GET', detailPath(threadId), token);
  expect(detail.status, detail.text).toBe(200);
  return detail.body as { thread: Json; participants: Json[]; messages: Json[]; proposals: Json[] };
}

test('TC-ASSIST-006: staff thread detail, join, leave, assign and messages', async ({ request }) => {
  test.setTimeout(300_000);
  const superadminToken = await getAuthToken(request, 'superadmin');
  const adminToken = await getAuthToken(request, 'admin');
  const employeeToken = await getAuthToken(request, 'employee');
  const stamp = uniqueStamp();
  let tenantActor: SecondTenantCartActor | null = null;
  let otherOrganizationId: string | null = null;
  let builderB: Actor | null = null;
  let wildcard: Actor | null = null;
  let repTwo: Actor | null = null;
  let departing: Actor | null = null;
  let viewOnly: Actor | null = null;
  let storeA: CartStorefrontFixture | null = null;
  let homeStore: CartStorefrontFixture | null = null;
  let product: CartProductFixture | null = null;
  const cartIds: string[] = [];

  const newBasket = async (store: CartStorefrontFixture) => {
    const cart = await createStorefrontCart(store.hostname);
    cartIds.push(cart.cartId);
    return cart;
  };

  try {
    tenantActor = await createSecondTenantCartActor(request, superadminToken, stamp);
    const { tenantId, organizationId } = tenantActor;
    otherOrganizationId = await createOrganizationFixture(request, superadminToken, { name: `QA ASSIST6 Org B ${stamp}`, tenantId });
    builderB = await createActor(request, superadminToken, {
      tenantId, organizationId: otherOrganizationId, organizations: [otherOrganizationId], features: ['*'], stamp, label: 'a6-builder-b',
    });
    wildcard = await createActor(request, superadminToken, {
      tenantId, organizationId, organizations: null, features: ['assisted_selling.*', 'cart.*'], stamp, label: 'a6-wildcard', name: `QA Assist6 Rep ${stamp}`,
    });
    repTwo = await createActor(request, superadminToken, {
      tenantId, organizationId, organizations: [organizationId], features: REP_FEATURES, stamp, label: 'a6-rep-two', name: `QA Assist6 Second ${stamp}`,
    });
    departing = await createActor(request, superadminToken, {
      tenantId, organizationId, organizations: [organizationId], features: REP_FEATURES, stamp, label: 'a6-departing', name: `QA Assist6 Departing ${stamp}`,
    });
    viewOnly = await createActor(request, superadminToken, {
      tenantId, organizationId, organizations: [organizationId], features: ['assisted_selling.threads.view'], stamp, label: 'a6-view-only',
    });

    storeA = await createCartStorefrontFixture(request, tenantActor.token);
    homeStore = await createCartStorefrontFixture(request, adminToken);
    await setMode(request, tenantActor.token, storeA.storeId, 'rep');
    await setMode(request, adminToken, homeStore.storeId, 'rep');
    product = await createCartProductFixture(request, tenantActor.token, { stamp, label: 'a6', salesChannelId: storeA.salesChannelId });

    const buyerBasket = await newBasket(storeA);
    const opened = await openThread(request, wildcard.token, { cartId: buyerBasket.cartId, message: 'Hello from the rep' });
    expect(opened.status, opened.text).toBe(201);
    const threadId = (opened.body.result as Json).threadId as string;
    const scopeRow = { tenantId, organizationId, storeId: storeA.storeId };

    await test.step('detail: the thread with participants, labels, messages and priced proposals', async () => {
      const proposalBasket = await newBasket(storeA!);
      const added = await cartStorefrontRequest(storeA!.hostname, CART_LINES_PATH, {
        method: 'POST',
        cartToken: proposalBasket.token,
        body: { productId: product!.productId, quantity: '3' },
      });
      expect(added.status, added.text).toBe(201);
      await setCartColumns(proposalBasket.cartId, { kind: 'proposal', proposedToCartId: buyerBasket.cartId });
      const pricedId = await insertProposalFixture({
        threadId, tenantId, organizationId, proposalCartId: proposalBasket.cartId, targetCartId: buyerBasket.cartId, authorId: wildcard!.userId,
      });
      const missingId = await insertProposalFixture({
        threadId, tenantId, organizationId, proposalCartId: null, targetCartId: buyerBasket.cartId, authorId: wildcard!.userId,
      });
      await insertParticipantFixture({ threadId, tenantId, organizationId, actorType: 'buyer', actorId: null });

      const detail = await detailOf(request, wildcard!.token, threadId);
      expect(detail.thread).toMatchObject({
        id: threadId,
        organizationId,
        storeId: storeA!.storeId,
        status: 'open',
        assignedActorId: wildcard!.userId,
        assignedActorName: `QA Assist6 Rep ${stamp}`,
      });
      expect(detail.thread.updatedAt).toEqual(expect.any(String));
      const labels = detail.participants.map((row) => row.displayLabel);
      expect(labels).toEqual(expect.arrayContaining([`QA Assist6 Rep ${stamp}`, 'Guest']));
      for (const label of labels) expect(label).toBeTruthy();
      expect(detail.messages).toEqual([expect.objectContaining({ body: 'Hello from the rep', bodyFormat: 'text', participantId: expect.any(String) })]);

      const priced = detail.proposals.find((row) => row.id === pricedId)!;
      expect(priced).toMatchObject({ linesAvailable: true, currencyCode: 'EUR', updatedAt: expect.any(String) });
      const lines = priced.lines as Json[];
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ productId: product!.productId, quantity: expect.stringMatching(/^3(\.0+)?$/) });
      expect(lines[0].priceRowId).toEqual(expect.any(String));
      expect(detail.proposals.find((row) => row.id === missingId)).toMatchObject({ lines: [], linesAvailable: false, updatedAt: expect.any(String) });
      expect(JSON.stringify(detail)).not.toContain('@test.invalid');
    });

    await test.step('detail access: features in the thread organization, 401, other organization and tenant 404', async () => {
      const forbidden = await call(request, 'GET', detailPath(threadId), viewOnly!.token);
      expect(forbidden.status, 'threads.view without cart.proposals.view').toBe(403);
      expect((await call(request, 'GET', detailPath(threadId), '')).status).toBe(401);
      expect((await call(request, 'GET', detailPath(threadId), builderB!.token)).status, 'another organization of the tenant').toBe(404);
      expect((await call(request, 'GET', detailPath(threadId), adminToken)).status, 'another tenant').toBe(404);
      expect((await call(request, 'GET', `${THREADS_PATH}/not-a-uuid`, wildcard!.token)).body).toMatchObject({ code: 'invalid_thread_id' });

      const erased = await insertThreadFixture({ ...scopeRow, status: 'open', minutesAgo: 5 });
      await softDeleteThread(erased);
      expect((await call(request, 'GET', detailPath(erased), wildcard!.token)).status, 'a soft-deleted thread').toBe(404);
      expect((await call(request, 'POST', actionPath(erased, 'join'), wildcard!.token, { data: {} })).status).toBe(404);

      const closed = await insertThreadFixture({ ...scopeRow, status: 'closed', minutesAgo: 5 });
      expect((await detailOf(request, wildcard!.token, closed)).thread).toMatchObject({ status: 'closed' });
    });

    await test.step('the seeded employee opens a thread and reads its detail (#8405)', async () => {
      const homeBasket = await newBasket(homeStore!);
      const employeeOpen = await openThread(request, employeeToken, { cartId: homeBasket.cartId });
      expect(employeeOpen.status, employeeOpen.text).toBe(201);
      const homeThreadId = (employeeOpen.body.result as Json).threadId as string;
      const detail = await detailOf(request, employeeToken, homeThreadId);
      expect(detail.thread).toMatchObject({ id: homeThreadId, assignedActorId: tokenSubject(employeeToken) });
      expect((await call(request, 'GET', detailPath(homeThreadId), wildcard!.token)).status).toBe(404);
    });

    await test.step('join: assigns an unassigned thread, repeats alreadyJoined, refuses mode off and closed', async () => {
      const unassigned = await insertThreadFixture({ ...scopeRow, status: 'open', minutesAgo: 5 });
      const joined = await call(request, 'POST', actionPath(unassigned, 'join'), repTwo!.token, { data: {} });
      expect(joined.status, joined.text).toBe(200);
      expect(joined.body.result).toMatchObject({ threadId: unassigned, alreadyJoined: false, assignedActorId: repTwo!.userId });
      expect(await assignedActorOf(unassigned)).toBe(repTwo!.userId);

      const again = await call(request, 'POST', actionPath(unassigned, 'join'), repTwo!.token, { data: {} });
      expect(again.body.result).toMatchObject({ alreadyJoined: true, participantId: (joined.body.result as Json).participantId });
      expect((await participantRows(unassigned)).filter((row) => row.actor_id === repTwo!.userId)).toHaveLength(1);

      await setMode(request, tenantActor!.token, storeA!.storeId, 'off');
      try {
        const off = await call(request, 'POST', actionPath(unassigned, 'join'), wildcard!.token, { data: {} });
        expect(off.status).toBe(409);
        expect(off.body).toMatchObject({ code: 'assisted_selling_unavailable' });
      } finally {
        await setMode(request, tenantActor!.token, storeA!.storeId, 'rep');
      }

      const closed = await insertThreadFixture({ ...scopeRow, status: 'closed', minutesAgo: 5 });
      const refused = await call(request, 'POST', actionPath(closed, 'join'), wildcard!.token, { data: {} });
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ code: 'thread_closed' });
    });

    await test.step('leave: a non-participant is alreadyLeft; a participant leaves and the thread version moves', async () => {
      const notJoined = await call(request, 'POST', actionPath(threadId, 'leave'), repTwo!.token, { data: {} });
      expect(notJoined.status, notJoined.text).toBe(200);
      expect(notJoined.body.result).toEqual({ threadId, alreadyLeft: true });

      expect((await call(request, 'POST', actionPath(threadId, 'join'), departing!.token, { data: {} })).status).toBe(200);
      const before = await threadColumns(threadId);
      const left = await call(request, 'POST', actionPath(threadId, 'leave'), departing!.token, { data: {} });
      expect(left.status, left.text).toBe(200);
      expect(left.body.result).toEqual({ threadId, alreadyLeft: false });
      const row = (await participantRows(threadId)).find((entry) => entry.actor_id === departing!.userId);
      expect(row?.left_at).not.toBeNull();
      const after = await threadColumns(threadId);
      expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
      expect(after.assigned_actor_id).toBe(before.assigned_actor_id);
    });

    await test.step('assign: the version is required, a stale one is 409, assignees must be granted staff of the tenant', async () => {
      const missing = await call(request, 'POST', actionPath(threadId, 'assign'), wildcard!.token, { data: { actorId: repTwo!.userId } });
      expect(missing.status).toBe(400);
      expect(missing.body).toMatchObject({ code: 'version_required' });

      const stale = await call(request, 'POST', actionPath(threadId, 'assign'), wildcard!.token, {
        data: { actorId: repTwo!.userId, updatedAt: '2000-01-01T00:00:00.000Z' },
      });
      expect(stale.status, stale.text).toBe(409);

      const version = (await detailOf(request, wildcard!.token, threadId)).thread.updatedAt as string;
      for (const actorId of [tokenSubject(adminToken), viewOnly!.userId, '00000000-0000-4000-8000-000000000000']) {
        const invalid = await call(request, 'POST', actionPath(threadId, 'assign'), wildcard!.token, { data: { actorId, updatedAt: version } });
        expect(invalid.status, `assignee ${actorId}`).toBe(400);
        expect(invalid.body).toMatchObject({ code: 'invalid_assignee' });
      }

      const assigned = await call(request, 'POST', actionPath(threadId, 'assign'), wildcard!.token, { data: { actorId: repTwo!.userId, updatedAt: version } });
      expect(assigned.status, assigned.text).toBe(200);
      expect(assigned.body.result).toMatchObject({ threadId, assignedActorId: repTwo!.userId, updatedAt: expect.any(String) });
      expect(await assignedActorOf(threadId)).toBe(repTwo!.userId);
      expect((await detailOf(request, wildcard!.token, threadId)).thread.assignedActorName).toBe(`QA Assist6 Second ${stamp}`);

      const chained = await call(request, 'POST', actionPath(threadId, 'assign'), wildcard!.token, {
        data: { updatedAt: (assigned.body.result as Json).updatedAt },
      });
      expect(chained.status, `the version an assign returns is the stored one (${chained.text})`).toBe(200);
      expect(await assignedActorOf(threadId)).toBe(wildcard!.userId);
    });

    await test.step('messages: plain text only, encrypted at rest, implicit join once, mode off only for a rep who has not joined', async () => {
      expect((await call(request, 'POST', actionPath(threadId, 'messages'), wildcard!.token, { data: { body: 'Hi', bodyFormat: 'markdown' } })).status).toBe(400);
      const tooLong = await call(request, 'POST', actionPath(threadId, 'messages'), wildcard!.token, { data: { body: 'x'.repeat(2001) } });
      expect(tooLong.status).toBe(400);
      expect(tooLong.body.error).toEqual(expect.stringContaining('2000'));
      expect(tooLong.body.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'too_big', maximum: 2000, path: ['body'] })]),
      );

      const tooLongOpen = await openThread(request, wildcard!.token, { cartId: buyerBasket.cartId, message: 'x'.repeat(2001) });
      expect(tooLongOpen.status).toBe(400);
      expect(tooLongOpen.body.error).toEqual(expect.stringContaining('2000'));
      expect(tooLongOpen.body.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'too_big', maximum: 2000, path: ['message'] })]),
      );

      const plaintext = `QA assist6 staff note ${stamp}`;
      const posted = await call(request, 'POST', actionPath(threadId, 'messages'), wildcard!.token, { data: { body: `  ${plaintext}  ` } });
      expect(posted.status, posted.text).toBe(201);
      expect(posted.body.result).toMatchObject({ threadId, joined: false });
      const raw = await rawMessageBodies(threadId);
      expect(raw.length).toBeGreaterThanOrEqual(2);
      for (const body of raw) expect(body).not.toContain(plaintext);
      expect((await detailOf(request, wildcard!.token, threadId)).messages.map((row) => row.body)).toContain(plaintext);

      const fresh = await insertThreadFixture({ ...scopeRow, status: 'open', minutesAgo: 5 });
      const first = await call(request, 'POST', actionPath(fresh, 'messages'), repTwo!.token, { data: { body: 'First words' } });
      expect(first.status, first.text).toBe(201);
      expect(first.body.result).toMatchObject({ joined: true });
      const second = await call(request, 'POST', actionPath(fresh, 'messages'), repTwo!.token, { data: { body: 'Second words' } });
      expect(second.body.result).toMatchObject({ joined: false, participantId: (first.body.result as Json).participantId });
      expect(await participantRows(fresh)).toHaveLength(1);

      await setMode(request, tenantActor!.token, storeA!.storeId, 'off');
      try {
        const refused = await call(request, 'POST', actionPath(fresh, 'messages'), wildcard!.token, { data: { body: 'Not joined yet' } });
        expect(refused.status).toBe(409);
        expect(refused.body).toMatchObject({ code: 'assisted_selling_unavailable' });
        const stillJoined = await call(request, 'POST', actionPath(fresh, 'messages'), repTwo!.token, { data: { body: 'Joined rep under off' } });
        expect(stillJoined.status, stillJoined.text).toBe(201);
      } finally {
        await setMode(request, tenantActor!.token, storeA!.storeId, 'rep');
      }

      const closed = await insertThreadFixture({ ...scopeRow, status: 'closed', minutesAgo: 5 });
      const onClosed = await call(request, 'POST', actionPath(closed, 'messages'), wildcard!.token, { data: { body: 'Too late' } });
      expect(onClosed.status).toBe(409);
      expect(onClosed.body).toMatchObject({ code: 'thread_closed' });
      const leaveClosed = await call(request, 'POST', actionPath(closed, 'leave'), wildcard!.token, { data: {} });
      expect(leaveClosed.status, 'leave works on a closed thread').toBe(200);
    });

    await test.step('a rep deleted through DELETE /api/auth/users shows "Former team member"', async () => {
      const deleted = await apiRequest(request, 'DELETE', `/api/auth/users?id=${encodeURIComponent(departing!.userId)}`, { token: superadminToken });
      expect(deleted.status(), await deleted.text()).toBe(200);
      await expect
        .poll(async () => {
          const detail = await detailOf(request, wildcard!.token, threadId);
          return detail.participants.find((row) => row.actorId === departing!.userId)?.displayLabel;
        }, { timeout: 30_000 })
        .toBe('Former team member');
    });
  } finally {
    await deleteConversationRows({ tenantId: tenantActor?.tenantId ?? null, cartIds });
    await deleteSettingsFixtures([storeA?.storeId, homeStore?.storeId]);
    await withClient(async (client) => {
      await client.query(`update carts set kind = 'basket', proposed_to_cart_id = null where id = any($1::uuid[]) and kind = 'proposal'`, [cartIds]);
    }).catch(() => undefined);
    for (const cartId of [...cartIds].reverse()) await deleteCartRowIfExists(cartId);
    await cleanupCartProductFixture(request, tenantActor?.token ?? null, product);
    await cleanupCartStorefrontFixture(request, adminToken, homeStore);
    await cleanupCartStorefrontFixture(request, tenantActor?.token ?? null, storeA);
    for (const actor of [viewOnly, departing, repTwo, wildcard, builderB]) {
      if (!actor) continue;
      await deleteUserIfExists(request, superadminToken, actor.userId);
      await deleteRoleIfExists(request, superadminToken, actor.roleId);
    }
    await deleteOrganizationIfExists(request, superadminToken, otherOrganizationId);
    await cleanupSecondTenantCartActor(request, superadminToken, tenantActor);
  }
});
