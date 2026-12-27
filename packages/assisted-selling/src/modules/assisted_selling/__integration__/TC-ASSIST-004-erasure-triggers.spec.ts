import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures';
import {
  createCustomerUserFixture,
  deleteCustomerUserFixture,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue';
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

export const integrationMeta = {
  dependsOnModules: ['cart', 'ecommerce', 'customer_accounts'],
};

/**
 * TC-ASSIST-004: erasure triggers of selling conversations (spec §5.10, step AS6).
 * - Deleting a staff user clears the name on every rep participant row of that user in every
 *   organization of the tenant and keeps the actor id. A row with the same actor id in another
 *   tenant (a DB fixture: the id cannot exist there otherwise) keeps its name.
 * - Deleting a portal user erases the user's threads: the thread is soft-deleted and closed,
 *   messages and participants are gone, a proposal row stays with its rejection reason cleared,
 *   and a thread of another buyer in the same organization is untouched.
 * The subscribers are persistent, so the spec drains the `events` queue while it polls.
 */
const THREADS_PATH = '/api/assisted_selling/threads';
const SETTINGS_PATH = (storeId: string) => `/api/assisted_selling/settings/${storeId}`;
const POLL = { timeout: 60_000, intervals: [500, 1_000, 2_000] };

type Json = Record<string, unknown>;
type Actor = { roleId: string; userId: string; token: string };
type CallResult = { status: number; body: Json; text: string };

async function call(
  request: APIRequestContext,
  method: string,
  path: string,
  token: string,
  options: { data?: unknown; selectedOrgId?: string } = {},
): Promise<CallResult> {
  const response = options.selectedOrgId
    ? await apiRequestWithSelectedOrg(request, method, path, { token, selectedOrgId: options.selectedOrgId, data: options.data })
    : await apiRequest(request, method, path, { token, data: options.data, retryTransport: false });
  const text = await response.text();
  return { status: response.status(), body: (await readJsonSafe<Json>(response)) ?? {}, text };
}

async function createActor(
  request: APIRequestContext,
  superadminToken: string,
  input: { tenantId: string; organizationId: string; organizations: string[] | null; features: string[]; stamp: string; label: string; name?: string },
): Promise<Actor> {
  const roleId = await createRoleFixture(request, superadminToken, { name: `QA ASSIST ${input.label} ${input.stamp}`, tenantId: input.tenantId });
  await setRoleAclFeatures(request, superadminToken, { roleId, features: input.features, organizations: input.organizations });
  const email = `qa-assist-${input.label}-${input.stamp}@test.invalid`.toLowerCase();
  const password = 'QaValid1!Pass';
  const userId = await createUserFixture(request, superadminToken, {
    email,
    password,
    organizationId: input.organizationId,
    roles: [roleId],
    ...(input.name ? { name: input.name } : {}),
  });
  return { roleId, userId, token: await getAuthToken(request, email, password) };
}

async function setMode(request: APIRequestContext, token: string, storeId: string, mode: 'rep' | 'off') {
  const saved = await call(request, 'PUT', SETTINGS_PATH(storeId), token, { data: { mode } });
  expect(saved.status, `settings save should be 200 (${saved.text})`).toBe(200);
}

async function openThread(request: APIRequestContext, token: string, data: Json, selectedOrgId?: string): Promise<string> {
  const opened = await call(request, 'POST', THREADS_PATH, token, { data, selectedOrgId });
  expect(opened.status, opened.text).toBe(201);
  return (opened.body.result as Json).threadId as string;
}

async function listIds(request: APIRequestContext, token: string): Promise<string[]> {
  const listed = await call(request, 'GET', `${THREADS_PATH}?pageSize=100`, token);
  expect(listed.status, listed.text).toBe(200);
  return (listed.body.items as Json[]).map((row) => row.id as string);
}

type ParticipantRow = { id: string; thread_id: string; actor_id: string | null; display_name: string | null; organization_id: string };

async function repParticipants(actorId: string, tenantId: string): Promise<ParticipantRow[]> {
  return withClient(async (client) => {
    const { rows } = await client.query<ParticipantRow>(
      `select id, thread_id, actor_id, display_name, organization_id from assisted_selling_participants
        where actor_type = 'rep' and actor_id = $1 and tenant_id = $2 order by organization_id`,
      [actorId, tenantId],
    );
    return rows;
  });
}

async function insertForeignRepParticipant(threadId: string, actorId: string, displayName: string): Promise<string> {
  return withClient(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `insert into assisted_selling_participants
         (id, organization_id, tenant_id, thread_id, actor_type, actor_id, display_name, joined_at, presence_state, created_at, updated_at)
       select gen_random_uuid(), organization_id, tenant_id, id, 'rep', $2, $3, now(), 'absent', now(), now()
         from assisted_selling_threads where id = $1
       returning id`,
      [threadId, actorId, displayName],
    );
    return rows[0].id;
  });
}

async function participantName(participantId: string): Promise<string | null | undefined> {
  return withClient(async (client) => (await client.query<{ display_name: string | null }>(
    `select display_name from assisted_selling_participants where id = $1`,
    [participantId],
  )).rows[0]?.display_name);
}

async function threadState(threadId: string) {
  return withClient(async (client) => {
    const thread = await client.query<{ status: string; deleted_at: Date | null; closed_at: Date | null }>(
      `select status, deleted_at, closed_at from assisted_selling_threads where id = $1`,
      [threadId],
    );
    const participants = await client.query<{ count: string }>(`select count(*) from assisted_selling_participants where thread_id = $1`, [threadId]);
    const messages = await client.query<{ count: string }>(`select count(*) from assisted_selling_messages where thread_id = $1`, [threadId]);
    const proposals = await client.query<{ id: string; rejection_reason: string | null }>(
      `select id, rejection_reason from assisted_selling_proposals where thread_id = $1`,
      [threadId],
    );
    return {
      status: thread.rows[0]?.status ?? null,
      deleted: Boolean(thread.rows[0]?.deleted_at),
      closed: Boolean(thread.rows[0]?.closed_at),
      participants: Number(participants.rows[0]?.count ?? 0),
      messages: Number(messages.rows[0]?.count ?? 0),
      proposals: proposals.rows,
    };
  });
}

async function setThreadBuyer(threadId: string, customerUserId: string) {
  await withClient(async (client) => {
    await client.query(`update assisted_selling_threads set customer_user_id = $2 where id = $1`, [threadId, customerUserId]);
  });
}

type FailOnceTriggerHandle = {
  sequenceName: string;
  functionName: string;
  triggerName: string;
};

async function installFailOnceErasureTrigger(threadId: string, stamp: string): Promise<FailOnceTriggerHandle> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(threadId)) {
    throw new Error(`Invalid thread UUID for fail-once trigger: ${threadId}`);
  }
  const suffix = stamp.replace(/[^a-zA-Z0-9]/g, '_').toLowerCase().slice(0, 24);
  const sequenceName = `qa_as4_seq_${suffix}`;
  const functionName = `qa_as4_fn_${suffix}`;
  const triggerName = `qa_as4_trg_${suffix}`;
  await withClient(async (client) => {
    await client.query(`drop trigger if exists "${triggerName}" on assisted_selling_threads`);
    await client.query(`drop function if exists "${functionName}"()`);
    await client.query(`drop sequence if exists "${sequenceName}"`);
    await client.query(`create sequence "${sequenceName}" start 1`);
    await client.query(`
      create function "${functionName}"() returns trigger language plpgsql as $$
      declare
        attempt_num bigint;
      begin
        if NEW.id = TG_ARGV[0]::uuid then
          attempt_num := nextval('"${sequenceName}"');
          if attempt_num = 1 then
            raise exception 'simulated first persistent buyer-deletion cleanup failure for %', NEW.id;
          end if;
        end if;
        return NEW;
      end;
      $$;
    `);
    await client.query(
      `create trigger "${triggerName}" before update on assisted_selling_threads for each row execute function "${functionName}"('${threadId}')`,
    );
  });
  return { sequenceName, functionName, triggerName };
}

async function readFailOnceAttempts(handle: FailOnceTriggerHandle): Promise<{ isCalled: boolean; lastValue: number }> {
  return withClient(async (client) => {
    const { rows } = await client.query<{ is_called: boolean; last_value: string }>(
      `select is_called, last_value from "${handle.sequenceName}"`,
    );
    return {
      isCalled: Boolean(rows[0]?.is_called),
      lastValue: Number(rows[0]?.last_value ?? 0),
    };
  });
}

async function removeFailOnceErasureTrigger(handle: FailOnceTriggerHandle | null) {
  if (!handle) return;
  await withClient(async (client) => {
    await client.query(`drop trigger if exists "${handle.triggerName}" on assisted_selling_threads`);
    await client.query(`drop function if exists "${handle.functionName}"()`);
    await client.query(`drop sequence if exists "${handle.sequenceName}"`);
  });
}

async function markDeletionCleanupPending(userId: string, deletedBy: string) {
  await withClient(async (client) => {
    await client.query(
      `update customer_users
          set deletion_cleanup_pending_at = now(),
              deletion_cleanup_deleted_by = $2,
              deletion_cleanup_next_attempt_at = now(),
              deletion_cleanup_attempts = 1
        where id = $1`,
      [userId, deletedBy],
    );
  });
}

async function isDeletionCleanupPending(userId: string): Promise<boolean> {
  return withClient(async (client) => {
    const { rows } = await client.query<{ pending: boolean }>(
      `select (deletion_cleanup_pending_at is not null) as pending from customer_users where id = $1`,
      [userId],
    );
    return Boolean(rows[0]?.pending);
  });
}

async function insertRejectedProposal(input: { threadId: string; tenantId: string; organizationId: string; targetCartId: string; authorId: string }) {
  return withClient(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `insert into assisted_selling_proposals
         (id, organization_id, tenant_id, thread_id, proposal_cart_id, target_cart_id, authored_by_actor_type,
          authored_by_actor_id, status, published_at, expires_at, idempotency_key, request_digest,
          resolved_at, rejection_reason, created_at, updated_at)
       values (gen_random_uuid(), $1, $2, $3, gen_random_uuid(), $4, 'rep', $5, 'rejected', now(),
          now() + interval '1 day', gen_random_uuid()::text, 'qa-digest', now(), 'QA too expensive', now(), now())
       returning id`,
      [input.organizationId, input.tenantId, input.threadId, input.targetCartId, input.authorId],
    );
    return rows[0].id;
  });
}

async function deleteConversationRows(where: { tenantId?: string | null; cartIds?: string[] }) {
  await withClient(async (client) => {
    const threadIds = `select id from assisted_selling_threads where tenant_id = $1 or buyer_cart_id = any($2::uuid[])`;
    const params = [where.tenantId ?? null, where.cartIds ?? []];
    await client.query(`delete from assisted_selling_proposals where thread_id in (${threadIds})`, params);
    await client.query(`delete from assisted_selling_messages where thread_id in (${threadIds})`, params);
    await client.query(`delete from assisted_selling_participants where thread_id in (${threadIds})`, params);
    await client.query(`delete from assisted_selling_threads where tenant_id = $1 or buyer_cart_id = any($2::uuid[])`, params);
  });
}

async function deleteSettingsFixtures(storeIds: Array<string | null | undefined>) {
  const ids = storeIds.filter((id): id is string => typeof id === 'string');
  if (ids.length === 0) return;
  await withClient(async (client) => {
    await client.query(
      `with settings as (
         delete from assisted_selling_store_settings where store_id = any($1::uuid[]) returning id, tenant_id
       )
       delete from action_logs as logs using settings
       where logs.tenant_id = settings.tenant_id
         and logs.resource_kind = 'assisted_selling.store_settings'
         and logs.resource_id = settings.id::text`,
      [ids],
    );
  });
}

async function drainEvents() {
  await drainIntegrationQueue('events').catch(() => 0);
}

test('TC-ASSIST-004: staff and portal user deletion erase selling conversations', async ({ request }) => {
  test.setTimeout(300_000);
  const superadminToken = await getAuthToken(request, 'superadmin');
  const adminToken = await getAuthToken(request, 'admin');
  const employeeToken = await getAuthToken(request, 'employee');
  const stamp = uniqueStamp();
  let tenantActor: SecondTenantCartActor | null = null;
  let otherOrganizationId: string | null = null;
  let builderB: Actor | null = null;
  let rep: Actor | null = null;
  let repDeleted = false;
  let portalUserId: string | null = null;
  let retryPortalUserId: string | null = null;
  let failOnceTrigger: FailOnceTriggerHandle | null = null;
  let storeA: CartStorefrontFixture | null = null;
  let storeB: CartStorefrontFixture | null = null;
  let homeStore: CartStorefrontFixture | null = null;
  let homeThreadId: string | null = null;
  const cartIds: string[] = [];

  const newBasket = async (store: CartStorefrontFixture) => {
    const { cartId } = await createStorefrontCart(store.hostname);
    cartIds.push(cartId);
    return cartId;
  };

  try {
    tenantActor = await createSecondTenantCartActor(request, superadminToken, stamp);
    const { tenantId, organizationId } = tenantActor;
    otherOrganizationId = await createOrganizationFixture(request, superadminToken, { name: `QA ASSIST Erase Org B ${stamp}`, tenantId });
    builderB = await createActor(request, superadminToken, {
      tenantId, organizationId: otherOrganizationId, organizations: [otherOrganizationId], features: ['*'], stamp, label: 'erase-builder-b',
    });
    rep = await createActor(request, superadminToken, {
      tenantId, organizationId, organizations: null, features: ['assisted_selling.*', 'cart.*'], stamp, label: 'erase-rep', name: `QA Erase Rep ${stamp}`,
    });

    storeA = await createCartStorefrontFixture(request, tenantActor.token);
    storeB = await createCartStorefrontFixture(request, builderB.token);
    homeStore = await createCartStorefrontFixture(request, adminToken);
    await setMode(request, tenantActor.token, storeA.storeId, 'rep');
    await setMode(request, builderB.token, storeB.storeId, 'rep');
    await setMode(request, adminToken, homeStore.storeId, 'rep');

    const repThreadA = await openThread(request, rep.token, { cartId: await newBasket(storeA), message: 'QA rep opening A' });
    const repThreadB = await openThread(request, rep.token, { cartId: await newBasket(storeB), message: 'QA rep opening B' }, otherOrganizationId);
    const buyerBasket = await newBasket(storeA);
    const buyerThread = await openThread(request, rep.token, { cartId: buyerBasket, message: 'QA buyer thread message' });
    const otherBuyerThread = await openThread(request, rep.token, { cartId: await newBasket(storeA), message: 'QA other buyer message' });
    homeThreadId = await openThread(request, employeeToken, { cartId: await newBasket(homeStore), message: 'QA home tenant message' });

    await test.step('deleting a portal user erases that buyer\'s threads only', async () => {
      const portalUser = await createCustomerUserFixture(request, tenantActor!.token, {
        email: `qa-assist-erase-portal-${stamp}@test.invalid`.toLowerCase(),
      });
      portalUserId = portalUser.id;
      await setThreadBuyer(buyerThread, portalUser.id);
      const proposalId = await insertRejectedProposal({ threadId: buyerThread, tenantId, organizationId, targetCartId: buyerBasket, authorId: rep!.userId });
      expect(await listIds(request, tenantActor!.token)).toContain(buyerThread);

      const deleted = await call(request, 'DELETE', `/api/customer_accounts/admin/users/${portalUser.id}`, tenantActor!.token);
      expect(deleted.status, deleted.text).toBeLessThan(300);

      await expect.poll(async () => {
        await drainEvents();
        return (await threadState(buyerThread)).deleted;
      }, POLL).toBe(true);
      const erased = await threadState(buyerThread);
      expect(erased).toMatchObject({ status: 'closed', closed: true, participants: 0, messages: 0 });
      expect(erased.proposals).toEqual([{ id: proposalId, rejection_reason: null }]);
      expect(await listIds(request, tenantActor!.token)).not.toContain(buyerThread);

      const untouched = await threadState(otherBuyerThread);
      expect(untouched).toMatchObject({ status: 'open', deleted: false, participants: 1, messages: 1 });
    });

    await test.step('retried persistent delivery erases the buyer conversation after a first-attempt failure without touching another tenant', async () => {
      const retryPortalUser = await createCustomerUserFixture(request, tenantActor!.token, {
        email: `qa-assist-retry-portal-${stamp}@test.invalid`.toLowerCase(),
      });
      retryPortalUserId = retryPortalUser.id;
      const retryBuyerBasket = await newBasket(storeA!);
      const retryBuyerThread = await openThread(request, rep!.token, { cartId: retryBuyerBasket, message: 'QA buyer retry message' });
      const foreignBuyerThread = await openThread(request, employeeToken, { cartId: await newBasket(homeStore!), message: 'QA second tenant buyer message' });
      await setThreadBuyer(retryBuyerThread, retryPortalUser.id);
      await setThreadBuyer(foreignBuyerThread, retryPortalUser.id);
      const retryProposalId = await insertRejectedProposal({
        threadId: retryBuyerThread,
        tenantId,
        organizationId,
        targetCartId: retryBuyerBasket,
        authorId: rep!.userId,
      });

      failOnceTrigger = await installFailOnceErasureTrigger(retryBuyerThread, stamp);

      const deleted = await call(request, 'DELETE', `/api/customer_accounts/admin/users/${retryPortalUser.id}`, tenantActor!.token);
      expect(deleted.status, deleted.text).toBeLessThan(300);

      await expect.poll(async () => {
        await drainEvents();
        const attempts = await readFailOnceAttempts(failOnceTrigger!);
        const state = await threadState(retryBuyerThread);
        return { erased: state.deleted, attempts: attempts.isCalled ? attempts.lastValue : 0 };
      }, POLL).toEqual({ erased: true, attempts: 2 });

      const erased = await threadState(retryBuyerThread);
      expect(erased).toMatchObject({ status: 'closed', deleted: true, closed: true, participants: 0, messages: 0 });
      expect(erased.proposals).toEqual([{ id: retryProposalId, rejection_reason: null }]);
      expect(await listIds(request, tenantActor!.token)).not.toContain(retryBuyerThread);

      const secondTenantThread = await threadState(foreignBuyerThread);
      expect(secondTenantThread, 'a second tenant conversation with the same buyer id must remain untouched').toMatchObject({
        status: 'open',
        deleted: false,
        participants: 1,
        messages: 1,
      });
      expect(await listIds(request, employeeToken)).toContain(foreignBuyerThread);

      // Verify durable pending cleanup recovery via repeated DELETE and 404 once cleared.
      expect(await isDeletionCleanupPending(retryPortalUser.id)).toBe(false);
      await markDeletionCleanupPending(retryPortalUser.id, rep!.userId);
      const retryDelete = await call(request, 'DELETE', `/api/customer_accounts/admin/users/${retryPortalUser.id}`, tenantActor!.token);
      expect(retryDelete.status, retryDelete.text).toBe(200);
      expect(await isDeletionCleanupPending(retryPortalUser.id)).toBe(false);
      await drainEvents();
      expect((await readFailOnceAttempts(failOnceTrigger!)).lastValue).toBe(2);

      const repeatAfterCleared = await call(request, 'DELETE', `/api/customer_accounts/admin/users/${retryPortalUser.id}`, tenantActor!.token);
      expect(repeatAfterCleared.status, repeatAfterCleared.text).toBe(404);
    });

    await test.step('deleting a staff user clears the rep name in every organization and keeps the actor id', async () => {
      const foreignName = `QA Other Tenant Rep ${stamp}`;
      const foreignParticipantId = await insertForeignRepParticipant(homeThreadId!, rep!.userId, foreignName);
      const before = await repParticipants(rep!.userId, tenantId);
      expect(before.map((row) => row.thread_id).sort()).toEqual([repThreadA, repThreadB, otherBuyerThread].sort());
      expect(new Set(before.map((row) => row.organization_id))).toEqual(new Set([organizationId, otherOrganizationId]));
      for (const row of before) expect(row.display_name).toBeTruthy();

      await deleteUserIfExists(request, superadminToken, rep!.userId);
      repDeleted = true;

      await expect.poll(async () => {
        await drainEvents();
        return (await repParticipants(rep!.userId, tenantId)).filter((row) => row.display_name !== null).length;
      }, POLL).toBe(0);
      const after = await repParticipants(rep!.userId, tenantId);
      expect(after.map((row) => row.id).sort()).toEqual(before.map((row) => row.id).sort());
      for (const row of after) expect(row.actor_id).toBe(rep!.userId);
      for (const threadId of [repThreadA, repThreadB]) {
        expect(await threadState(threadId)).toMatchObject({ status: 'open', deleted: false, messages: 1 });
      }
      expect(await participantName(foreignParticipantId), 'a row with the same actor id in another tenant keeps its name').toBe(foreignName);
    });
  } finally {
    await removeFailOnceErasureTrigger(failOnceTrigger);
    await deleteConversationRows({ tenantId: tenantActor?.tenantId ?? null, cartIds });
    await deleteSettingsFixtures([storeA?.storeId, storeB?.storeId, homeStore?.storeId]);
    for (const cartId of [...cartIds].reverse()) await deleteCartRowIfExists(cartId);
    await deleteCustomerUserFixture(request, tenantActor?.token ?? null, retryPortalUserId);
    await deleteCustomerUserFixture(request, tenantActor?.token ?? null, portalUserId);
    await cleanupCartStorefrontFixture(request, adminToken, homeStore);
    await cleanupCartStorefrontFixture(request, builderB?.token ?? null, storeB);
    await cleanupCartStorefrontFixture(request, tenantActor?.token ?? null, storeA);
    for (const actor of [rep, builderB]) {
      if (!actor) continue;
      if (actor !== rep || !repDeleted) await deleteUserIfExists(request, superadminToken, actor.userId);
      await deleteRoleIfExists(request, superadminToken, actor.roleId);
    }
    await deleteOrganizationIfExists(request, superadminToken, otherOrganizationId);
    await cleanupSecondTenantCartActor(request, superadminToken, tenantActor);
  }
});
