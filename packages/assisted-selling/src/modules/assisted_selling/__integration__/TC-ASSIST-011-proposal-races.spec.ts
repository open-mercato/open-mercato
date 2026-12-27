import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { deleteRoleIfExists, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import {
  cleanupCartProductFixture,
  cleanupCartStorefrontFixture,
  cleanupSecondTenantCartActor,
  createCartProductFixture,
  createCartStorefrontFixture,
  createSecondTenantCartActor,
  createStorefrontCart,
  readCartRow,
  uniqueStamp,
  type CartProductFixture,
  type CartStorefrontFixture,
  type SecondTenantCartActor,
} from '@open-mercato/cart/modules/cart/__integration__/helpers';
import {
  BUYER_THREAD_PATH,
  SETTINGS_PATH,
  THREADS_PATH,
  buyerCall,
  call,
  createActor,
  deleteConversationRows,
  deleteSettingsFixtures,
  type Actor,
  type CallResult,
  type Json,
} from './helpers';

export const integrationMeta = {
  dependsOnModules: ['cart', 'ecommerce', 'catalog'],
};

/**
 * TC-ASSIST-011: proposal races (spec §5.4 counter, §6.3 I3 and #9359, §6.4 supersede CAS,
 * step AS3). Concurrent requests are fired with `Promise.all` against one thread; each case
 * asserts the invariants that must hold whichever request wins: one row per idempotency key, one
 * participant per rep, `live_proposal_count` equal to the `published` rows, one linked successor
 * and no `active` proposal cart without a `published` row. Fixtures live in a fresh tenant.
 */
const proposalsPath = (threadId: string) => `${THREADS_PATH}/${threadId}/proposals`;
const withdrawPath = (proposalId: string) => `/api/assisted_selling/proposals/${proposalId}/withdraw`;
const reauthorPath = (proposalId: string) => `/api/assisted_selling/proposals/${proposalId}/reauthor`;

const AUTHOR_FEATURES = ['assisted_selling.proposals.author', 'cart.proposals.author', 'assisted_selling.threads.view', 'cart.proposals.view'];

type BuyerThread = { cartId: string; token: string; threadId: string };
type ProposalSnapshot = { proposalId: string; proposalCartId: string; messageId: string; expiresAt: string; rejectedLines: Json[] };
type ProposalRow = { id: string; status: string; proposal_cart_id: string; superseded_by_proposal_id: string | null; idempotency_key: string };

function newKey(): string {
  return `qa-as11-${randomUUID()}`;
}

async function proposalRows(threadId: string): Promise<ProposalRow[]> {
  return withClient(async (client) => {
    const { rows } = await client.query<ProposalRow>(
      `select id, status, proposal_cart_id, superseded_by_proposal_id, idempotency_key
         from assisted_selling_proposals where thread_id = $1 and deleted_at is null order by created_at, id`,
      [threadId],
    );
    return rows;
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

async function repParticipantRows(threadId: string, actorId: string): Promise<number> {
  return withClient(async (client) => {
    const { rows } = await client.query<{ count: string }>(
      `select count(*)::text as count from assisted_selling_participants where thread_id = $1 and actor_type = 'rep' and actor_id = $2 and deleted_at is null`,
      [threadId, actorId],
    );
    return Number(rows[0]?.count ?? '0');
  });
}

/** Every `active` proposal cart of the basket is referenced by a `published` row, and the counter matches. */
async function expectConsistent(thread: BuyerThread): Promise<{ rows: ProposalRow[]; live: number }> {
  const rows = await proposalRows(thread.threadId);
  const carts = await proposalCartsFor(thread.cartId);
  const publishedCartIds = new Set(rows.filter((row) => row.status === 'published').map((row) => row.proposal_cart_id));
  for (const cart of carts.filter((entry) => entry.status === 'active')) {
    expect(publishedCartIds.has(cart.id), `active proposal cart ${cart.id} must belong to a published row`).toBe(true);
  }
  for (const row of rows.filter((entry) => entry.status === 'published')) {
    expect(carts.find((cart) => cart.id === row.proposal_cart_id)?.status, `published row ${row.id} keeps an active cart`).toBe('active');
  }
  const count = await counters(thread.threadId);
  expect(count.live, 'live_proposal_count equals the published rows').toBe(count.published);
  return { rows, live: count.live };
}

test.describe('TC-ASSIST-011: proposal races', () => {
  let superadminToken = '';
  let tenantActor: SecondTenantCartActor | null = null;
  let rep: Actor | null = null;
  let store: CartStorefrontFixture | null = null;
  let product: CartProductFixture | null = null;

  test.beforeAll(async ({ request }) => {
    test.setTimeout(240_000);
    superadminToken = await getAuthToken(request, 'superadmin');
    const stamp = uniqueStamp();
    tenantActor = await createSecondTenantCartActor(request, superadminToken, stamp);
    const { tenantId, organizationId } = tenantActor;
    rep = await createActor(request, superadminToken, {
      tenantId, organizationId, organizations: [organizationId], features: AUTHOR_FEATURES, stamp, label: 'a11-rep', name: `QA Assist11 Rep ${stamp}`,
    });
    store = await createCartStorefrontFixture(request, tenantActor.token);
    const saved = await call(request, 'PUT', SETTINGS_PATH(store.storeId), tenantActor.token, { data: { mode: 'rep' } });
    expect(saved.status, `settings save should be 200 (${saved.text})`).toBe(200);
    product = await createCartProductFixture(request, tenantActor.token, { stamp, label: 'a11', salesChannelId: store.salesChannelId });
  });

  test.afterAll(async ({ request }) => {
    const tenantId = tenantActor?.tenantId ?? null;
    try {
      if (tenantId) {
        await deleteConversationRows({ tenantId });
        await deleteSettingsFixtures([store?.storeId]);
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
      await cleanupCartProductFixture(request, token, product);
      await cleanupCartStorefrontFixture(request, token, store);
      if (rep) {
        await deleteUserIfExists(request, superadminToken, rep.userId);
        await deleteRoleIfExists(request, superadminToken, rep.roleId);
      }
      if (superadminToken) await cleanupSecondTenantCartActor(request, superadminToken, tenantActor);
    }
  });

  async function buyerThread(): Promise<BuyerThread> {
    const cart = await createStorefrontCart(store!.hostname);
    const opened = await buyerCall(store!.hostname, 'POST', BUYER_THREAD_PATH, { cartToken: cart.token });
    expect(opened.status, `buyer thread open should be 201 (${opened.text})`).toBe(201);
    return { ...cart, threadId: (opened.body.result as Json).threadId as string };
  }

  const lines = (quantity = '1'): Json[] => [{ productId: product!.productId, quantity }];

  function author(request: APIRequestContext, threadId: string, data: Json): Promise<CallResult> {
    return call(request, 'POST', proposalsPath(threadId), rep!.token, { data });
  }

  async function authored(request: APIRequestContext, thread: BuyerThread): Promise<ProposalSnapshot> {
    const created = await author(request, thread.threadId, { lines: lines(), idempotencyKey: newKey() });
    expect(created.status, `author should be 201 (${created.text})`).toBe(201);
    return created.body.result as ProposalSnapshot;
  }

  function withdraw(request: APIRequestContext, proposalId: string): Promise<CallResult> {
    return call(request, 'POST', withdrawPath(proposalId), rep!.token, { data: {} });
  }

  function reauthor(request: APIRequestContext, proposalId: string): Promise<CallResult> {
    return call(request, 'POST', reauthorPath(proposalId), rep!.token, { data: { idempotencyKey: newKey() } });
  }

  test('TC-ASSIST-011a: two concurrent first authors with one key create one proposal and answer one body (I3)', async ({ request }) => {
    test.setTimeout(120_000);
    const thread = await buyerThread();
    const body = { lines: lines('2'), idempotencyKey: newKey() };
    const answers = await Promise.all([author(request, thread.threadId, body), author(request, thread.threadId, body)]);
    expect(answers.map((answer) => answer.status).sort(), answers.map((answer) => answer.text).join(' | ')).toEqual([200, 201]);
    expect(answers[0].body).toEqual(answers[1].body);
    const winner = answers[0].body.result as ProposalSnapshot;

    const rows = await proposalRows(thread.threadId);
    expect(rows.map((row) => row.id)).toEqual([winner.proposalId]);
    const carts = await proposalCartsFor(thread.cartId);
    expect(carts.filter((cart) => cart.status === 'active').map((cart) => cart.id), 'one active proposal cart, the winner').toEqual([winner.proposalCartId]);
    for (const cart of carts.filter((entry) => entry.id !== winner.proposalCartId)) {
      expect(cart.status, 'the loser cart is compensated').toBe('abandoned');
    }
    expect(carts.length).toBeLessThanOrEqual(2);
    expect((await expectConsistent(thread)).live).toBe(1);
  });

  test('TC-ASSIST-011b: two concurrent first authors with different keys by a rep who never joined (#9359)', async ({ request }) => {
    test.setTimeout(120_000);
    const thread = await buyerThread();
    expect(await repParticipantRows(thread.threadId, rep!.userId)).toBe(0);
    const answers = await Promise.all([
      author(request, thread.threadId, { lines: lines(), idempotencyKey: newKey() }),
      author(request, thread.threadId, { lines: lines(), idempotencyKey: newKey() }),
    ]);
    expect(answers.map((answer) => answer.status), answers.map((answer) => answer.text).join(' | ')).toEqual([201, 201]);
    expect(await repParticipantRows(thread.threadId, rep!.userId), 'one participant row for the rep').toBe(1);
    expect((await proposalRows(thread.threadId)).filter((row) => row.status === 'published')).toHaveLength(2);
    expect((await expectConsistent(thread)).live).toBe(2);
  });

  test('TC-ASSIST-011c: six concurrent authors, then three concurrent withdraws keep the counter atomic', async ({ request }) => {
    test.setTimeout(180_000);
    const thread = await buyerThread();
    const created = await Promise.all(Array.from({ length: 6 }, () => author(request, thread.threadId, { lines: lines(), idempotencyKey: newKey() })));
    expect(created.map((answer) => answer.status), created.map((answer) => answer.text).join(' | ')).toEqual([201, 201, 201, 201, 201, 201]);
    expect((await expectConsistent(thread)).live).toBe(6);

    const targets = created.slice(0, 3).map((answer) => (answer.body.result as ProposalSnapshot).proposalId);
    const withdrawn = await Promise.all(targets.map((proposalId) => withdraw(request, proposalId)));
    expect(withdrawn.map((answer) => answer.status), withdrawn.map((answer) => answer.text).join(' | ')).toEqual([200, 200, 200]);
    const { rows, live } = await expectConsistent(thread);
    expect(live).toBe(3);
    expect(rows.filter((row) => row.status === 'withdrawn').map((row) => row.id).sort()).toEqual([...targets].sort());
  });

  test('TC-ASSIST-011d: two concurrent re-authors of one proposal link exactly one successor (supersede CAS)', async ({ request }) => {
    test.setTimeout(180_000);
    const thread = await buyerThread();
    const old = await authored(request, thread);
    const answers = await Promise.all([reauthor(request, old.proposalId), reauthor(request, old.proposalId)]);
    const statuses = answers.map((answer) => answer.status).sort();
    expect(statuses, answers.map((answer) => answer.text).join(' | ')).toEqual([201, 409]);
    const winner = answers.find((answer) => answer.status === 201)!.body.result as ProposalSnapshot;
    const loser = answers.find((answer) => answer.status === 409)!;
    expect(loser.body).toMatchObject({ code: 'proposal_already_superseded' });

    const { rows, live } = await expectConsistent(thread);
    const oldRow = rows.find((row) => row.id === old.proposalId)!;
    expect(oldRow).toMatchObject({ status: 'superseded', superseded_by_proposal_id: winner.proposalId });
    expect((await readCartRow(old.proposalCartId))?.status).toBe('abandoned');
    expect(rows.find((row) => row.id === winner.proposalId)).toMatchObject({ status: 'published', superseded_by_proposal_id: null });
    const others = rows.filter((row) => row.id !== old.proposalId && row.id !== winner.proposalId);
    expect(others.length, 'at most one discarded successor').toBeLessThanOrEqual(1);
    for (const discarded of others) {
      expect(discarded.status, "the loser's successor is withdrawn").toBe('withdrawn');
      expect((await readCartRow(discarded.proposal_cart_id))?.status, "the loser's successor cart is abandoned").toBe('abandoned');
    }
    expect(rows.filter((row) => row.superseded_by_proposal_id !== null), 'one link').toHaveLength(1);
    expect(live).toBe(1);
  });

  test('TC-ASSIST-011e: two concurrent withdraws of one proposal: one 200, one proposal_not_live, the count drops once', async ({ request }) => {
    test.setTimeout(120_000);
    const thread = await buyerThread();
    const target = await authored(request, thread);
    await authored(request, thread);
    expect((await counters(thread.threadId)).live).toBe(2);

    const answers = await Promise.all([withdraw(request, target.proposalId), withdraw(request, target.proposalId)]);
    expect(answers.map((answer) => answer.status).sort(), answers.map((answer) => answer.text).join(' | ')).toEqual([200, 409]);
    expect(answers.find((answer) => answer.status === 409)!.body).toMatchObject({ code: 'proposal_not_live' });
    const { rows, live } = await expectConsistent(thread);
    expect(live, 'the counter dropped once').toBe(1);
    expect(rows.find((row) => row.id === target.proposalId)).toMatchObject({ status: 'withdrawn' });
    expect((await readCartRow(target.proposalCartId))?.status).toBe('abandoned');
  });

  test('TC-ASSIST-011f: a concurrent withdraw and re-author of one live proposal end it exactly once', async ({ request }) => {
    test.setTimeout(180_000);
    const thread = await buyerThread();
    const live = await authored(request, thread);
    const [withdrawAnswer, reauthorAnswer] = await Promise.all([withdraw(request, live.proposalId), reauthor(request, live.proposalId)]);
    const trace = `withdraw ${withdrawAnswer.status} ${withdrawAnswer.text} | re-author ${reauthorAnswer.status} ${reauthorAnswer.text}`;
    expect([200, 409], trace).toContain(withdrawAnswer.status);
    expect([201, 409], trace).toContain(reauthorAnswer.status);

    const { rows, live: count } = await expectConsistent(thread);
    const oldRow = rows.find((row) => row.id === live.proposalId)!;
    expect(['withdrawn', 'superseded'], trace).toContain(oldRow.status);
    expect((await readCartRow(live.proposalCartId))?.status).toBe('abandoned');

    if (oldRow.status === 'superseded') {
      expect(withdrawAnswer.status, `the re-author won, the withdraw lost (${trace})`).toBe(409);
      expect(withdrawAnswer.body).toMatchObject({ code: 'proposal_not_live' });
      expect(reauthorAnswer.status, trace).toBe(201);
      expect(oldRow.superseded_by_proposal_id).toBe((reauthorAnswer.body.result as ProposalSnapshot).proposalId);
    } else {
      expect(withdrawAnswer.status, `the withdraw won (${trace})`).toBe(200);
      if (reauthorAnswer.status === 201) {
        const successorId = (reauthorAnswer.body.result as ProposalSnapshot).proposalId;
        expect(oldRow.superseded_by_proposal_id, 'a re-author after the withdraw links its successor onto the withdrawn row').toBe(successorId);
      } else {
        expect(reauthorAnswer.body, trace).toMatchObject({ code: 'proposal_already_superseded' });
        expect(oldRow.superseded_by_proposal_id).toBeNull();
      }
    }
    const published = rows.filter((row) => row.status === 'published');
    expect(published.length, 'at most one live successor').toBeLessThanOrEqual(1);
    expect(count).toBe(published.length);
    expect(rows.filter((row) => row.superseded_by_proposal_id !== null).length).toBeLessThanOrEqual(1);
  });
});
