import { expect, test } from '@playwright/test';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { deleteRoleIfExists, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import {
  cleanupCartStorefrontFixture,
  cleanupSecondTenantCartActor,
  createCartStorefrontFixture,
  createSecondTenantCartActor,
  uniqueStamp,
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
  setMode,
  type Actor,
  type Json,
} from './helpers';

export const integrationMeta = {
  dependsOnModules: ['cart', 'ecommerce'],
};

/**
 * TC-ASSIST-007: concurrent staff thread actions (spec §5.2 participant race, §6.10 assign lock,
 * step AS2b, #9359 messages half). The row lock serializes same-thread writes; the participant
 * unique index stays a backstop. Threads are DB fixtures in a fresh tenant whose store runs mode `rep`.
 */
const actionPath = (threadId: string, action: 'join' | 'assign' | 'messages') => `${THREADS_PATH}/${threadId}/${action}`;

const REP_FEATURES = ['assisted_selling.threads.view', 'assisted_selling.threads.participate', 'assisted_selling.messages.post', 'cart.proposals.view'];

async function threadUpdatedAt(threadId: string): Promise<string> {
  return withClient(async (client) => {
    const { rows } = await client.query<{ updated_at: Date }>(`select updated_at from assisted_selling_threads where id = $1`, [threadId]);
    return rows[0].updated_at.toISOString();
  });
}

test('TC-ASSIST-007: concurrent joins, posts and assigns on one thread', async ({ request }) => {
  test.setTimeout(240_000);
  const superadminToken = await getAuthToken(request, 'superadmin');
  const stamp = uniqueStamp();
  let tenantActor: SecondTenantCartActor | null = null;
  let repOne: Actor | null = null;
  let repTwo: Actor | null = null;
  let store: CartStorefrontFixture | null = null;

  try {
    tenantActor = await createSecondTenantCartActor(request, superadminToken, stamp);
    const { tenantId, organizationId } = tenantActor;
    repOne = await createActor(request, superadminToken, {
      tenantId, organizationId, organizations: [organizationId], features: REP_FEATURES, stamp, label: 'a7-rep-one', name: `QA Assist7 One ${stamp}`,
    });
    repTwo = await createActor(request, superadminToken, {
      tenantId, organizationId, organizations: [organizationId], features: REP_FEATURES, stamp, label: 'a7-rep-two', name: `QA Assist7 Two ${stamp}`,
    });
    store = await createCartStorefrontFixture(request, tenantActor.token);
    await setMode(request, tenantActor.token, store.storeId, 'rep');
    const scopeRow = { tenantId, organizationId, storeId: store.storeId, status: 'open' as const, minutesAgo: 5 };

    await test.step('five concurrent first joins by one rep leave one participant row', async () => {
      const threadId = await insertThreadFixture(scopeRow);
      const joins = await Promise.all(Array.from({ length: 5 }, () => call(request, 'POST', actionPath(threadId, 'join'), repOne!.token, { data: {} })));
      for (const join of joins) expect(join.status, join.text).toBe(200);
      const participantIds = new Set(joins.map((join) => (join.body.result as Json).participantId));
      expect(participantIds.size).toBe(1);
      expect(joins.filter((join) => (join.body.result as Json).alreadyJoined === false)).toHaveLength(1);
      expect((await childRows(threadId)).participants).toHaveLength(1);
    });

    await test.step('two concurrent first posts by a rep who has not joined: two messages, one participant', async () => {
      const threadId = await insertThreadFixture(scopeRow);
      const posts = await Promise.all(
        ['First of two', 'Second of two'].map((body) => call(request, 'POST', actionPath(threadId, 'messages'), repOne!.token, { data: { body } })),
      );
      for (const post of posts) expect(post.status, post.text).toBe(201);
      expect(posts.filter((post) => (post.body.result as Json).joined === true)).toHaveLength(1);
      const children = await childRows(threadId);
      expect(children.participants).toHaveLength(1);
      expect(children.messages).toHaveLength(2);
    });

    await test.step('two concurrent assigns with the same version: one 200, one 409', async () => {
      const threadId = await insertThreadFixture(scopeRow);
      const version = await threadUpdatedAt(threadId);
      const assigns = await Promise.all(
        [repOne!, repTwo!].map((actor) => call(request, 'POST', actionPath(threadId, 'assign'), actor.token, { data: { updatedAt: version } })),
      );
      expect(assigns.map((assign) => assign.status).sort()).toEqual([200, 409]);
      const winner = assigns.find((assign) => assign.status === 200)!;
      expect(await assignedActorOf(threadId)).toBe((winner.body.result as Json).assignedActorId);
    });

    await test.step('two reps joining an unassigned thread: the assignee is the one whose join set it', async () => {
      const threadId = await insertThreadFixture(scopeRow);
      const joins = await Promise.all([repOne!, repTwo!].map((actor) => call(request, 'POST', actionPath(threadId, 'join'), actor.token, { data: {} })));
      for (const join of joins) expect(join.status, join.text).toBe(200);
      const assignee = await assignedActorOf(threadId);
      expect([repOne!.userId, repTwo!.userId]).toContain(assignee);
      for (const join of joins) expect((join.body.result as Json).assignedActorId).toBe(assignee);
      expect((await childRows(threadId)).participants).toHaveLength(2);
    });
  } finally {
    await deleteConversationRows({ tenantId: tenantActor?.tenantId ?? null });
    await deleteSettingsFixtures([store?.storeId]);
    await cleanupCartStorefrontFixture(request, tenantActor?.token ?? null, store);
    for (const actor of [repTwo, repOne]) {
      if (!actor) continue;
      await deleteUserIfExists(request, superadminToken, actor.userId);
      await deleteRoleIfExists(request, superadminToken, actor.roleId);
    }
    await cleanupSecondTenantCartActor(request, superadminToken, tenantActor);
  }
});
