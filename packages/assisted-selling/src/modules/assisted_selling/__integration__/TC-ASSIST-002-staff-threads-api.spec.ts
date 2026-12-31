import { expect, test } from '@playwright/test';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  createOrganizationFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import {
  cleanupCartStorefrontFixture,
  cleanupSecondTenantCartActor,
  createCartStorefrontFixture,
  createSecondTenantCartActor,
  createStorefrontCart,
  deleteCartRowIfExists,
  forceCartResolved,
  uniqueStamp,
  type CartStorefrontFixture,
  type SecondTenantCartActor,
} from '@open-mercato/cart/modules/cart/__integration__/helpers';

import {
  THREADS_PATH,
  call,
  createActor,
  setMode,
  openThread,
  listIds,
  threadRowsForCart,
  childRows,
  assignedActorOf,
  setCartColumns,
  insertThreadFixture,
  deleteConversationRows,
  deleteSettingsFixtures,
  type Json,
  type Actor,
} from './helpers';

export const integrationMeta = {
  dependsOnModules: ['cart', 'ecommerce'],
};

/**
 * TC-ASSIST-002: staff open and list of selling conversations (spec §10.1 rows `GET /threads`
 * and `POST /threads`, step AS2a). The main fixtures live in a fresh tenant so the list is
 * deterministic; the seeded `employee` of the default tenant covers the employee role, the
 * cross-tenant boundary and the encrypted message body. A staff open assigns the opener (RL-67), so
 * the unassigned and foreign-assignee rows are DB fixtures, as are live-proposal rows (AS3 writes them).
 */
test('TC-ASSIST-002: staff open and list of selling conversations', async ({ request }) => {
  test.setTimeout(300_000);
  const superadminToken = await getAuthToken(request, 'superadmin');
  const adminToken = await getAuthToken(request, 'admin');
  const employeeToken = await getAuthToken(request, 'employee');
  const stamp = uniqueStamp();
  let tenantActor: SecondTenantCartActor | null = null;
  let otherOrganizationId: string | null = null;
  let builderB: Actor | null = null;
  let wildcard: Actor | null = null;
  let viewOnly: Actor | null = null;
  let storeA: CartStorefrontFixture | null = null;
  let storeB: CartStorefrontFixture | null = null;
  let homeStore: CartStorefrontFixture | null = null;
  const cartIds: string[] = [];

  const newBasket = async (store: CartStorefrontFixture) => {
    const { cartId } = await createStorefrontCart(store.hostname);
    cartIds.push(cartId);
    return cartId;
  };

  try {
    tenantActor = await createSecondTenantCartActor(request, superadminToken, stamp);
    const { tenantId, organizationId } = tenantActor;
    otherOrganizationId = await createOrganizationFixture(request, superadminToken, { name: `QA ASSIST Org B ${stamp}`, tenantId });
    builderB = await createActor(request, superadminToken, {
      tenantId, organizationId: otherOrganizationId, organizations: [otherOrganizationId], features: ['*'], stamp, label: 'builder-b',
    });
    wildcard = await createActor(request, superadminToken, {
      tenantId, organizationId, organizations: null, features: ['assisted_selling.*', 'cart.*'], stamp, label: 'wildcard', name: `QA Assist Rep ${stamp}`,
    });
    viewOnly = await createActor(request, superadminToken, {
      tenantId, organizationId, organizations: [organizationId], features: ['assisted_selling.threads.view'], stamp, label: 'view-only',
    });

    storeA = await createCartStorefrontFixture(request, tenantActor.token);
    storeB = await createCartStorefrontFixture(request, builderB.token);
    homeStore = await createCartStorefrontFixture(request, adminToken);
    await setMode(request, tenantActor.token, storeA.storeId, 'rep');
    await setMode(request, builderB.token, storeB.storeId, 'rep');
    await setMode(request, adminToken, homeStore.storeId, 'rep');

    const withMessage = await newBasket(storeA);
    const withoutMessage = await newBasket(storeA);
    const otherOrgBasket = await newBasket(storeB);
    const racedBasket = await newBasket(storeA);
    const homeBasket = await newBasket(homeStore);
    let firstThreadId = '';
    let otherOrgThreadId = '';
    let racedThreadId = '';
    let homeThreadId = '';

    await test.step('POST opens a thread with and without an opening message', async () => {
      const opened = await openThread(request, wildcard!.token, { cartId: withMessage, message: '  Four more units get the tier price  ' });
      expect(opened.status, opened.text).toBe(201);
      const result = opened.body.result as Json;
      expect(result).toMatchObject({ organizationId, storeId: storeA!.storeId, buyerCartId: withMessage, status: 'open', modeSnapshot: 'rep' });
      expect(result.messageId).toEqual(expect.any(String));
      firstThreadId = result.threadId as string;
      expect(await threadRowsForCart(withMessage)).toEqual([{ id: firstThreadId, organization_id: organizationId, store_id: storeA!.storeId, status: 'open' }]);
      const children = await childRows(firstThreadId);
      expect(children.participants).toEqual([{ actor_type: 'rep', actor_id: wildcard!.userId, organization_id: organizationId }]);
      expect(children.messages).toHaveLength(1);
      expect(await assignedActorOf(firstThreadId), 'a staff open assigns the opener (RL-67)').toBe(wildcard!.userId);

      const silent = await openThread(request, wildcard!.token, { cartId: withoutMessage });
      expect(silent.status, silent.text).toBe(201);
      expect((silent.body.result as Json).messageId).toBeNull();
      const silentChildren = await childRows((silent.body.result as Json).threadId as string);
      expect(silentChildren.participants).toHaveLength(1);
      expect(silentChildren.messages).toEqual([]);
    });

    await test.step('the thread takes the basket organization, and another organization\'s basket is 404', async () => {
      const opened = await openThread(request, wildcard!.token, { cartId: otherOrgBasket }, otherOrganizationId!);
      expect(opened.status, opened.text).toBe(201);
      otherOrgThreadId = (opened.body.result as Json).threadId as string;
      expect((opened.body.result as Json).organizationId).toBe(otherOrganizationId);
      expect((await threadRowsForCart(otherOrgBasket))[0].organization_id).toBe(otherOrganizationId);
      expect((await childRows(otherOrgThreadId)).participants[0].organization_id).toBe(otherOrganizationId);

      const outside = await openThread(request, tenantActor!.token, { cartId: otherOrgBasket });
      expect(outside.status, 'an organization-restricted caller cannot open on another organization\'s basket').toBe(404);
    });

    await test.step('refusals: proposal cart, non-active basket, no store, mode off, already open', async () => {
      const proposal = await newBasket(storeA!);
      await setCartColumns(proposal, { kind: 'proposal', proposedToCartId: withoutMessage });
      expect((await openThread(request, wildcard!.token, { cartId: proposal })).status).toBe(404);

      const abandoned = await newBasket(storeA!);
      await forceCartResolved(abandoned, 'abandoned', new Date().toISOString());
      const notActive = await openThread(request, wildcard!.token, { cartId: abandoned });
      expect(notActive.status).toBe(409);
      expect(notActive.body).toMatchObject({ code: 'cart_not_active', status: 'abandoned' });

      const storeless = await newBasket(storeA!);
      await setCartColumns(storeless, { clearStore: true });
      const noStore = await openThread(request, wildcard!.token, { cartId: storeless });
      expect(noStore.status).toBe(400);
      expect(noStore.body).toMatchObject({ code: 'store_required' });

      const modeOffBasket = await newBasket(storeA!);
      await setMode(request, tenantActor!.token, storeA!.storeId, 'off');
      try {
        const unavailable = await openThread(request, wildcard!.token, { cartId: modeOffBasket });
        expect(unavailable.status).toBe(409);
        expect(unavailable.body).toMatchObject({ code: 'assisted_selling_unavailable' });
      } finally {
        await setMode(request, tenantActor!.token, storeA!.storeId, 'rep');
      }
      expect(await threadRowsForCart(modeOffBasket)).toEqual([]);

      const again = await openThread(request, wildcard!.token, { cartId: withMessage });
      expect(again.status).toBe(409);
      expect(again.body).toMatchObject({ code: 'thread_already_open', threadId: firstThreadId });

      for (const body of [{}, { cartId: 'not-a-uuid' }, { cartId: withoutMessage, organizationId }, { cartId: withoutMessage, message: 'x'.repeat(2001) }]) {
        expect((await openThread(request, wildcard!.token, body)).status, `POST ${JSON.stringify(body).slice(0, 80)} must be 400`).toBe(400);
      }
    });

    await test.step('five parallel opens on one basket leave exactly one thread', async () => {
      const attempts = await Promise.all(
        Array.from({ length: 5 }, () => openThread(request, wildcard!.token, { cartId: racedBasket })),
      );
      expect(attempts.map((attempt) => attempt.status).sort()).toEqual([201, 409, 409, 409, 409]);
      racedThreadId = (attempts.find((attempt) => attempt.status === 201)!.body.result as Json).threadId as string;
      for (const attempt of attempts.filter((entry) => entry.status === 409)) {
        expect(attempt.body).toMatchObject({ code: 'thread_already_open', threadId: racedThreadId });
      }
      expect((await threadRowsForCart(racedBasket)).map((row) => row.id)).toEqual([racedThreadId]);
      expect((await childRows(racedThreadId)).participants).toHaveLength(1);
    });

    await test.step('POST access: missing feature 403, no token 401, another tenant 404', async () => {
      const fresh = await newBasket(storeA!);
      expect((await openThread(request, viewOnly!.token, { cartId: fresh })).status).toBe(403);
      expect((await openThread(request, '', { cartId: fresh })).status).toBe(401);
      expect((await openThread(request, adminToken, { cartId: fresh })).status, 'another tenant must not see the basket').toBe(404);
      expect(await threadRowsForCart(fresh)).toEqual([]);
    });

    await test.step('the employee opens and lists in its own tenant; the message body is stored encrypted', async () => {
      const plaintext = `QA assist opening message ${stamp}`;
      const opened = await openThread(request, employeeToken, { cartId: homeBasket, message: plaintext });
      expect(opened.status, opened.text).toBe(201);
      homeThreadId = (opened.body.result as Json).threadId as string;
      const rawBody = (await childRows(homeThreadId)).messages[0]?.body;
      expect(rawBody).toBeTruthy();
      expect(rawBody).not.toBe(plaintext);
      expect(rawBody).not.toContain(plaintext);

      const employeeIds = await listIds(request, employeeToken);
      expect(employeeIds).toContain(homeThreadId);
      for (const id of [firstThreadId, otherOrgThreadId, racedThreadId]) expect(employeeIds).not.toContain(id);
      expect(await listIds(request, tenantActor!.token)).not.toContain(homeThreadId);
    });

    await test.step('GET filters, ordering, names and organization scoping', async () => {
      const otherStoreId = storeB!.storeId;
      const closedId = await insertThreadFixture({ tenantId, organizationId, storeId: storeA!.storeId, status: 'closed', minutesAgo: 30 });
      const assignedLiveId = await insertThreadFixture({
        tenantId, organizationId, storeId: storeA!.storeId, status: 'open', assignedActorId: wildcard!.userId, liveProposalCount: 1, minutesAgo: 20,
      });
      const otherStoreAssignedId = await insertThreadFixture({
        tenantId, organizationId, storeId: otherStoreId, status: 'open', assignedActorId: viewOnly!.userId, minutesAgo: 10,
      });

      const all = await call(request, 'GET', `${THREADS_PATH}?pageSize=100`, wildcard!.token);
      expect(all.status).toBe(200);
      const items = all.body.items as Json[];
      const activity = items.map((row) => Date.parse(row.lastActivityAt as string));
      expect(activity).toEqual([...activity].sort((left, right) => right - left));
      for (const row of items) expect(row.updatedAt).toEqual(expect.any(String));
      const assignedRow = items.find((row) => row.id === assignedLiveId);
      expect(assignedRow).toMatchObject({ assignedActorId: wildcard!.userId, assignedActorName: `QA Assist Rep ${stamp}`, liveProposalCount: 1 });
      expect(JSON.stringify(all.body)).not.toContain('@test.invalid');

      const closed = await call(request, 'GET', `${THREADS_PATH}?status=closed&pageSize=100`, wildcard!.token);
      expect((closed.body.items as Json[]).map((row) => row.id)).toEqual([closedId]);
      const mine = await listIds(request, wildcard!.token, '&assignedActorId=me');
      expect(mine).toEqual(expect.arrayContaining([assignedLiveId, firstThreadId, racedThreadId]));
      expect(mine).not.toContain(closedId);
      expect(mine).not.toContain(otherStoreAssignedId);
      expect(await listIds(request, wildcard!.token, `&assignedActorId=${viewOnly!.userId}`)).toEqual([otherStoreAssignedId]);
      const unassigned = await listIds(request, wildcard!.token, '&assignedActorId=unassigned');
      expect(unassigned).toContain(closedId);
      for (const id of [firstThreadId, racedThreadId, assignedLiveId]) expect(unassigned).not.toContain(id);
      expect(unassigned).not.toContain(otherStoreAssignedId);
      expect(await listIds(request, wildcard!.token, '&hasLiveProposals=true')).toEqual([assignedLiveId]);
      expect(await listIds(request, wildcard!.token, '&hasLiveProposals=false')).toEqual(expect.arrayContaining([assignedLiveId, firstThreadId]));
      expect(await listIds(request, wildcard!.token, `&storeId=${otherStoreId}&status=open`)).toEqual(expect.arrayContaining([otherStoreAssignedId]));
      expect(await listIds(request, wildcard!.token, `&storeId=${storeA!.storeId}`)).not.toContain(otherStoreAssignedId);

      const restricted = await listIds(request, tenantActor!.token);
      expect(restricted).toEqual(expect.arrayContaining([firstThreadId, racedThreadId, closedId]));
      expect(restricted).not.toContain(otherOrgThreadId);
      const otherOrg = await listIds(request, builderB!.token);
      expect(otherOrg).toContain(otherOrgThreadId);
      expect(otherOrg).not.toContain(firstThreadId);
      expect(await listIds(request, viewOnly!.token)).toContain(firstThreadId);

      const adminIds = await listIds(request, adminToken);
      for (const id of [firstThreadId, otherOrgThreadId, racedThreadId, closedId, assignedLiveId]) expect(adminIds).not.toContain(id);

      expect((await call(request, 'GET', `${THREADS_PATH}?pageSize=101`, wildcard!.token)).status).toBe(400);
      expect((await call(request, 'GET', `${THREADS_PATH}?assignedActorId=someone`, wildcard!.token)).status).toBe(400);
      expect((await call(request, 'GET', THREADS_PATH, '')).status).toBe(401);
    });
  } finally {
    await deleteConversationRows({ tenantId: tenantActor?.tenantId ?? null, cartIds });
    await deleteSettingsFixtures([storeA?.storeId, storeB?.storeId, homeStore?.storeId]);
    await withClient(async (client) => {
      await client.query(`update carts set kind = 'basket', proposed_to_cart_id = null where id = any($1::uuid[]) and kind = 'proposal'`, [cartIds]);
    }).catch(() => undefined);
    for (const cartId of [...cartIds].reverse()) await deleteCartRowIfExists(cartId);
    await cleanupCartStorefrontFixture(request, adminToken, homeStore);
    await cleanupCartStorefrontFixture(request, builderB?.token ?? null, storeB);
    await cleanupCartStorefrontFixture(request, tenantActor?.token ?? null, storeA);
    for (const actor of [viewOnly, wildcard, builderB]) {
      if (!actor) continue;
      await deleteUserIfExists(request, superadminToken, actor.userId);
      await deleteRoleIfExists(request, superadminToken, actor.roleId);
    }
    await deleteOrganizationIfExists(request, superadminToken, otherOrganizationId);
    await cleanupSecondTenantCartActor(request, superadminToken, tenantActor);
  }
});
