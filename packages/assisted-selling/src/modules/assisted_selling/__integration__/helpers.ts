import { randomInt } from 'node:crypto';
import { expect, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  apiRequestWithSelectedOrg,
  createRoleFixture,
  createUserFixture,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { cartStorefrontRequest } from '@open-mercato/cart/modules/cart/__integration__/helpers';

/** Shared fixtures of the assisted-selling API suites (staff: TC-ASSIST-002, -006, -007; buyer: TC-ASSIST-008, -009). */
export const THREADS_PATH = '/api/assisted_selling/threads';
export const SETTINGS_PATH = (storeId: string) => `/api/assisted_selling/settings/${storeId}`;

export type Json = Record<string, unknown>;
export type Actor = { roleId: string; userId: string; token: string };
export type CallResult = { status: number; body: Json; text: string };

export async function call(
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

export async function createActor(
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

export async function setMode(request: APIRequestContext, token: string, storeId: string, mode: 'rep' | 'off') {
  const saved = await call(request, 'PUT', SETTINGS_PATH(storeId), token, { data: { mode } });
  expect(saved.status, `settings save should be 200 (${saved.text})`).toBe(200);
}

export async function openThread(request: APIRequestContext, token: string, data: Json, selectedOrgId?: string) {
  return call(request, 'POST', THREADS_PATH, token, { data, selectedOrgId });
}

export async function listIds(request: APIRequestContext, token: string, query = '', selectedOrgId?: string): Promise<string[]> {
  const listed = await call(request, 'GET', `${THREADS_PATH}?pageSize=100${query}`, token, { selectedOrgId });
  expect(listed.status, listed.text).toBe(200);
  return (listed.body.items as Json[]).map((row) => row.id as string);
}

export async function threadRowsForCart(cartId: string) {
  return withClient(async (client) => {
    const { rows } = await client.query<{ id: string; organization_id: string; store_id: string; status: string }>(
      `select id, organization_id, store_id, status from assisted_selling_threads where buyer_cart_id = $1`,
      [cartId],
    );
    return rows;
  });
}

export async function childRows(threadId: string) {
  return withClient(async (client) => {
    const participants = await client.query<{ actor_type: string; actor_id: string; organization_id: string }>(
      `select actor_type, actor_id, organization_id from assisted_selling_participants where thread_id = $1`,
      [threadId],
    );
    const messages = await client.query<{ body: string; participant_id: string | null }>(
      `select body, participant_id from assisted_selling_messages where thread_id = $1`,
      [threadId],
    );
    return { participants: participants.rows, messages: messages.rows };
  });
}

export async function assignedActorOf(threadId: string): Promise<string | null> {
  return withClient(async (client) => {
    const { rows } = await client.query<{ assigned_actor_id: string | null }>(
      `select assigned_actor_id from assisted_selling_threads where id = $1`,
      [threadId],
    );
    return rows[0]?.assigned_actor_id ?? null;
  });
}

export async function setCartColumns(cartId: string, columns: { kind?: string; proposedToCartId?: string; clearStore?: boolean }) {
  await withClient(async (client) => {
    if (columns.kind) await client.query(`update carts set kind = $2, proposed_to_cart_id = $3 where id = $1`, [cartId, columns.kind, columns.proposedToCartId ?? null]);
    if (columns.clearStore) await client.query(`update carts set store_id = null where id = $1`, [cartId]);
  });
}

export async function insertThreadFixture(input: {
  tenantId: string;
  organizationId: string;
  storeId: string;
  status: 'open' | 'closed';
  assignedActorId?: string | null;
  liveProposalCount?: number;
  minutesAgo: number;
}): Promise<string> {
  return withClient(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `insert into assisted_selling_threads
         (id, organization_id, tenant_id, store_id, buyer_cart_id, status, mode_snapshot, assigned_actor_id,
          live_proposal_count, last_activity_at, closed_at, created_at, updated_at)
       values (gen_random_uuid(), $1, $2, $3, gen_random_uuid(), $4, 'rep', $5, $6,
          now() - make_interval(mins => $7), case when $4 = 'closed' then now() else null end, now(), now())
       returning id`,
      [input.organizationId, input.tenantId, input.storeId, input.status, input.assignedActorId ?? null, input.liveProposalCount ?? 0, input.minutesAgo],
    );
    return rows[0].id;
  });
}

export async function deleteConversationRows(where: { tenantId?: string | null; cartIds?: string[] }) {
  await withClient(async (client) => {
    const threadIds = `select id from assisted_selling_threads where tenant_id = $1 or buyer_cart_id = any($2::uuid[])`;
    const params = [where.tenantId ?? null, where.cartIds ?? []];
    await client.query(`delete from assisted_selling_messages where thread_id in (${threadIds})`, params);
    await client.query(`delete from assisted_selling_proposals where thread_id in (${threadIds})`, params);
    await client.query(`delete from assisted_selling_participants where thread_id in (${threadIds})`, params);
    await client.query(`delete from assisted_selling_threads where tenant_id = $1 or buyer_cart_id = any($2::uuid[])`, params);
  });
}

export async function deleteSettingsFixtures(storeIds: Array<string | null | undefined>) {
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

/** Buyer routes of the storefront (TC-ASSIST-008, -009): bound to `X-Cart-Token` and the `Host` header. */
export const BUYER_THREAD_PATH = '/api/assisted_selling/storefront/thread';
export const BUYER_MESSAGES_PATH = '/api/assisted_selling/storefront/thread/messages';
export const BUYER_EVENTS_PATH = '/api/assisted_selling/storefront/thread/events';

export type BuyerCallResult = { status: number; body: Json; text: string; headers: Record<string, string> };

/** A fresh documentation-range client IP per call keeps per-IP buckets out of suites that share one runner IP. */
export function uniqueClientIp(): string {
  const seed = randomInt(0, 250 * 250);
  return `198.51.${Math.floor(seed / 250) + 1}.${(seed % 250) + 1}`;
}

export async function buyerCall(
  hostname: string,
  method: 'GET' | 'POST',
  path: string,
  options: { cartToken?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<BuyerCallResult> {
  const response = await cartStorefrontRequest(hostname, path, {
    method,
    cartToken: options.cartToken,
    headers: { 'x-forwarded-for': uniqueClientIp(), ...(options.headers ?? {}) },
    body: method === 'POST' ? (options.body ?? {}) : undefined,
  });
  const body = response.body && typeof response.body === 'object' ? (response.body as Json) : {};
  return { status: response.status, body, text: response.text, headers: response.headers };
}

export async function rawMessageBodiesOf(threadId: string): Promise<string[]> {
  return withClient(async (client) => {
    const { rows } = await client.query<{ body: string }>(`select body from assisted_selling_messages where thread_id = $1 order by sent_at, id`, [threadId]);
    return rows.map((row) => row.body);
  });
}

export async function insertProposalFixture(input: {
  tenantId: string;
  organizationId: string;
  threadId: string;
  targetCartId: string;
  authorId: string;
  updatedSecondsAgo: number;
}): Promise<string> {
  return withClient(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `insert into assisted_selling_proposals
         (id, organization_id, tenant_id, thread_id, proposal_cart_id, target_cart_id, authored_by_actor_type, authored_by_actor_id,
          status, published_at, expires_at, idempotency_key, request_digest, created_at, updated_at)
       values (gen_random_uuid(), $1, $2, $3, gen_random_uuid(), $4, 'rep', $5,
          'published', now(), now() + interval '7 days', gen_random_uuid()::text, 'qa-digest', now(), now() - make_interval(secs => $6))
       returning id`,
      [input.organizationId, input.tenantId, input.threadId, input.targetCartId, input.authorId, input.updatedSecondsAgo],
    );
    return rows[0].id;
  });
}

export async function moveProposalUpdatedAt(proposalId: string, secondsFromNow: number): Promise<void> {
  await withClient(async (client) => {
    await client.query(`update assisted_selling_proposals set updated_at = now() + make_interval(secs => $2) where id = $1`, [proposalId, secondsFromNow]);
  });
}

export async function buyerParticipantRows(threadId: string) {
  return withClient(async (client) => {
    const { rows } = await client.query<{ id: string; actor_id: string | null }>(
      `select id, actor_id from assisted_selling_participants where thread_id = $1 and actor_type = 'buyer' and deleted_at is null`,
      [threadId],
    );
    return rows;
  });
}
