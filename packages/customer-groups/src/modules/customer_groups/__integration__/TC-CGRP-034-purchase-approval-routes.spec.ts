import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures';
import {
  createCustomerCompanyFixture,
  createCustomerRoleFixture,
  createCustomerUserFixture,
  customerTestPassword,
  deleteCustomerCompanyFixture,
  deleteCustomerRoleFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
  type CustomerRoleFixture,
  type CustomerUserFixture,
  type PortalSession,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures';
import {
  OPTIMISTIC_LOCK_CONFLICT_CODE,
  OPTIMISTIC_LOCK_HEADER_NAME,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers';
import { cleanupSecondTenantActor, createSecondTenantActor, uniqueStamp, type SecondTenantActor } from './helpers';

export const integrationMeta = { dependsOnModules: ['customer_groups', 'customer_accounts', 'customers'] };

/**
 * TC-CGRP-034: the staff and portal purchase-approval routes (spec §9, §13 Phase 4).
 *
 * No route creates an approval (cart commands do, in a later step), so every fixture row
 * is inserted with `withClient`, including the NOT NULL `created_at` / `updated_at`
 * (#8303). Staff decide fixtures use policy `merchant`, portal decide fixtures policy
 * `buyer`, so the slot the route decides is the pending one.
 *
 * - staff routes: feature-gated (`403`), tenant- and organization-scoped (`404`), the
 *   stale optimistic-lock header and the lost compare-and-set (`409`, naming the decider),
 *   self-decision (`403`), `amountGross` as MoneyInput, malformed `ids` (`400`);
 * - portal routes: no session (`401`), no feature (`403`), another company (`404` on read,
 *   decide and withdraw), the withdraw `404`/`403` split, derived expiry;
 * - portal SSE: a staff decide reaches the requester only, never a non-deciding colleague
 *   or another company's decider.
 */
const STAFF_APPROVALS_PATH = '/api/customer_groups/customer-groups/approvals';
const PORTAL_APPROVALS_PATH = '/api/customer_groups/portal/approvals';
const STREAM_PATH = '/api/customer_accounts/portal/events/stream';
const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000';
const STAFF_PASSWORD = 'QaValid1!Pass';
const VIEW = 'customer_groups.approvals.view';
const DECIDE = 'customer_groups.approvals.decide';
const PORTAL_VIEW = 'customer_groups.portal.approvals.view';
const PORTAL_DECIDE = 'customer_groups.portal.approvals.decide';

const staffDetailPath = (id: string) => `${STAFF_APPROVALS_PATH}/${encodeURIComponent(id)}`;
const staffDecidePath = (id: string) => `${staffDetailPath(id)}/decide`;
const portalDetailPath = (id: string) => `${PORTAL_APPROVALS_PATH}/${encodeURIComponent(id)}`;
const portalDecidePath = (id: string) => `${portalDetailPath(id)}/decide`;
const portalWithdrawPath = (id: string) => `${portalDetailPath(id)}/withdraw`;

type Policy = 'buyer' | 'merchant' | 'both';

type SeedApprovalInput = {
  tenantId: string;
  organizationId: string;
  customerId: string;
  requestedByActorType: 'customer_user' | 'staff_user';
  requestedByActorId: string;
  approvalPolicy: Policy;
  expired?: boolean;
};

type ApprovalItem = {
  id: string;
  status: string;
  updatedAt: string;
  amountGross: { amount: string; currencyCode: string };
  merchant: { decision: string; note: string | null };
};

async function seedPendingApproval(input: SeedApprovalInput): Promise<string> {
  const buyerDecision = input.approvalPolicy === 'merchant' ? 'not_required' : 'pending';
  const merchantDecision = input.approvalPolicy === 'buyer' ? 'not_required' : 'pending';
  return withClient(async (client) => {
    const result = await client.query<{ id: string }>(
      `insert into customer_purchase_approvals
        (organization_id, tenant_id, customer_id, requested_by_actor_type, requested_by_actor_id,
         subject_type, subject_id, amount_gross_amount, amount_gross_currency_code, amount_gross_currency_decimal_places,
         approval_policy, status, buyer_decision, merchant_decision, expires_at, created_at, updated_at)
       values ($1, $2, $3, $4, $5, 'cart', $6, '450.25', 'USD', 2, $7, 'pending', $8, $9,
         ${input.expired ? "now() - interval '1 hour'" : "now() + interval '14 days'"},
         now() - interval '2 hours', now() - interval '2 hours')
       returning id`,
      [
        input.organizationId,
        input.tenantId,
        input.customerId,
        input.requestedByActorType,
        input.requestedByActorId,
        randomUUID(),
        input.approvalPolicy,
        buyerDecision,
        merchantDecision,
      ],
    );
    return result.rows[0].id;
  });
}

async function readApprovalStatus(id: string): Promise<string | null> {
  return withClient(async (client) => {
    const result = await client.query<{ status: string }>('select status from customer_purchase_approvals where id = $1', [id]);
    return result.rows[0]?.status ?? null;
  });
}

async function deleteApprovalFixtures(ids: Array<string | null>): Promise<void> {
  const live = ids.filter((id): id is string => Boolean(id));
  if (!live.length) return;
  await withClient(async (client) => {
    await client.query('delete from customer_purchase_approvals where id = any($1::uuid[])', [live]);
  }).catch(() => undefined);
}

async function createStaffUser(
  request: APIRequestContext,
  adminToken: string,
  input: { label: string; stamp: string; tenantId: string; organizationId: string; features: string[] },
): Promise<{ roleId: string; userId: string; token: string }> {
  const roleId = await createRoleFixture(request, adminToken, { name: `QA CGRP 034 ${input.label} ${input.stamp}`, tenantId: input.tenantId });
  await setRoleAclFeatures(request, adminToken, { roleId, features: input.features, organizations: [input.organizationId] });
  const email = `qa-cgrp-034-${input.label.toLowerCase()}-${input.stamp}@test.invalid`;
  const userId = await createUserFixture(request, adminToken, {
    email,
    password: STAFF_PASSWORD,
    organizationId: input.organizationId,
    roles: [roleId],
  });
  return { roleId, userId, token: await getAuthToken(request, email, STAFF_PASSWORD) };
}

function portalGet(request: APIRequestContext, path: string, session?: PortalSession) {
  return request.fetch(path, { headers: session ? portalCookieHeaders(session) : {} });
}

function portalPost(request: APIRequestContext, path: string, session?: PortalSession, data?: unknown) {
  return request.fetch(path, {
    method: 'POST',
    headers: { ...(session ? portalCookieHeaders(session) : {}), 'Content-Type': 'application/json' },
    data: data ?? {},
  });
}

type PortalFrame = { id?: string; payload?: Record<string, unknown> };
type PortalStream = { events: PortalFrame[]; close: () => void };

async function openPortalStream(session: PortalSession): Promise<PortalStream> {
  const controller = new AbortController();
  const response = await fetch(`${BASE_URL}${STREAM_PATH}`, {
    headers: { ...portalCookieHeaders(session), Accept: 'text/event-stream' },
    signal: controller.signal,
  });
  expect(response.status, 'an active portal session can open the stream').toBe(200);
  const events: PortalFrame[] = [];
  let connected = false;
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const pump = async () => {
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        if (frame.startsWith(': connected')) connected = true;
        const data = frame
          .split('\n')
          .filter((line) => line.startsWith('data: '))
          .map((line) => line.slice(6))
          .join('\n');
        if (!data) continue;
        try {
          events.push(JSON.parse(data) as PortalFrame);
        } catch {
          continue;
        }
      }
    }
  };
  void pump().catch(() => undefined);
  await expect.poll(() => connected, { timeout: 15_000, message: 'stream flushes its connected comment' }).toBe(true);
  return { events, close: () => controller.abort() };
}

function approvalEventsFor(stream: PortalStream, approvalId: string): PortalFrame[] {
  return stream.events.filter((event) => event.id?.startsWith('customer_groups.approval.') && event.payload?.approvalId === approvalId);
}

test.describe('TC-CGRP-034: purchase approval staff and portal routes', () => {
  test('staff routes are feature-gated, tenant/organization-scoped, locked and money-shaped', async ({ request }) => {
    test.slow();
    const adminToken = await getAuthToken(request, 'admin');
    const superadminToken = await getAuthToken(request, 'superadmin');
    const { tenantId, organizationId: orgA } = getTokenContext(adminToken);
    const stamp = uniqueStamp();

    let companyId: string | null = null;
    const approvalIds: Array<string | null> = [];
    const staffUsers: Array<{ roleId: string; userId: string }> = [];
    let crossTenantActor: SecondTenantActor | null = null;
    let orgB: string | null = null;

    try {
      companyId = await createCustomerCompanyFixture(request, adminToken, `QA CGRP 034 Company ${stamp}`);
      const approvalId = await seedPendingApproval({
        tenantId,
        organizationId: orgA,
        customerId: companyId,
        requestedByActorType: 'customer_user',
        requestedByActorId: randomUUID(),
        approvalPolicy: 'merchant',
      });
      approvalIds.push(approvalId);

      const none = await createStaffUser(request, adminToken, { label: 'None', stamp, tenantId, organizationId: orgA, features: [] });
      const viewOnly = await createStaffUser(request, adminToken, { label: 'View', stamp, tenantId, organizationId: orgA, features: [VIEW] });
      const decider = await createStaffUser(request, adminToken, { label: 'Decide', stamp, tenantId, organizationId: orgA, features: [VIEW, DECIDE] });
      staffUsers.push(none, viewOnly, decider);

      expect((await apiRequest(request, 'GET', STAFF_APPROVALS_PATH, { token: none.token })).status(), 'list without view').toBe(403);
      expect((await apiRequest(request, 'GET', staffDetailPath(approvalId), { token: none.token })).status(), 'detail without view').toBe(403);
      expect(
        (await apiRequest(request, 'POST', staffDecidePath(approvalId), { token: viewOnly.token, data: { decision: 'approved' } })).status(),
        'decide without decide',
      ).toBe(403);

      const list = await apiRequest(request, 'GET', `${STAFF_APPROVALS_PATH}?customerId=${encodeURIComponent(companyId)}&status=pending`, {
        token: viewOnly.token,
      });
      expect(list.status()).toBe(200);
      const listed = (await readJsonSafe<{ items?: ApprovalItem[] }>(list))?.items ?? [];
      const listedItem = listed.find((item) => item.id === approvalId);
      expect(listedItem?.amountGross).toEqual({ amount: '450.25', currencyCode: 'USD' });

      const malformedIds = await apiRequest(request, 'GET', `${STAFF_APPROVALS_PATH}?ids=not-a-uuid`, { token: viewOnly.token });
      expect(malformedIds.status(), 'malformed ids').toBe(400);
      const byIds = await apiRequest(request, 'GET', `${STAFF_APPROVALS_PATH}?ids=${approvalId}`, { token: viewOnly.token });
      expect(((await readJsonSafe<{ items?: ApprovalItem[] }>(byIds))?.items ?? []).map((item) => item.id)).toEqual([approvalId]);

      const detail = await apiRequest(request, 'GET', staffDetailPath(approvalId), { token: viewOnly.token });
      expect(detail.status()).toBe(200);
      const current = (await readJsonSafe<{ item?: ApprovalItem }>(detail))?.item;
      expect(current?.status).toBe('pending');

      const stale = await apiRequest(request, 'POST', staffDecidePath(approvalId), {
        token: decider.token,
        data: { decision: 'approved' },
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: '2020-01-01T00:00:00.000Z' },
      });
      expect(stale.status(), 'stale optimistic-lock header').toBe(409);
      expect(await readJsonSafe<{ code?: string }>(stale)).toMatchObject({ code: OPTIMISTIC_LOCK_CONFLICT_CODE });
      expect(await readApprovalStatus(approvalId)).toBe('pending');

      const decided = await apiRequest(request, 'POST', staffDecidePath(approvalId), {
        token: decider.token,
        data: { decision: 'approved', note: 'Credit checked' },
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: current!.updatedAt },
      });
      expect(decided.status(), 'decide with a fresh header').toBe(200);
      const decidedItem = (await readJsonSafe<{ item?: ApprovalItem }>(decided))?.item;
      expect(decidedItem).toMatchObject({ status: 'approved', merchant: { decision: 'approved', note: 'Credit checked' } });

      const lost = await apiRequest(request, 'POST', staffDecidePath(approvalId), { token: decider.token, data: { decision: 'rejected' } });
      expect(lost.status(), 'decide on a decided row').toBe(409);
      expect(await readJsonSafe(lost)).toMatchObject({
        code: 'approval_not_pending',
        status: 'approved',
        merchant: { decision: 'approved', decidedBy: { actorType: 'staff_user', actorId: decider.userId } },
      });

      const ownRequest = await seedPendingApproval({
        tenantId,
        organizationId: orgA,
        customerId: companyId,
        requestedByActorType: 'staff_user',
        requestedByActorId: decider.userId,
        approvalPolicy: 'merchant',
      });
      approvalIds.push(ownRequest);
      const selfDecision = await apiRequest(request, 'POST', staffDecidePath(ownRequest), { token: decider.token, data: { decision: 'approved' } });
      expect(selfDecision.status(), 'staff self-decision').toBe(403);

      const expired = await seedPendingApproval({
        tenantId,
        organizationId: orgA,
        customerId: companyId,
        requestedByActorType: 'customer_user',
        requestedByActorId: randomUUID(),
        approvalPolicy: 'merchant',
        expired: true,
      });
      approvalIds.push(expired);
      const expiredDetail = await apiRequest(request, 'GET', staffDetailPath(expired), { token: viewOnly.token });
      expect((await readJsonSafe<{ item?: ApprovalItem }>(expiredDetail))?.item?.status, 'derived expiry').toBe('expired');
      const expiredList = await apiRequest(request, 'GET', `${STAFF_APPROVALS_PATH}?ids=${expired}&status=expired`, { token: viewOnly.token });
      expect(((await readJsonSafe<{ items?: ApprovalItem[] }>(expiredList))?.items ?? []).map((item) => item.id)).toEqual([expired]);
      const expiredDecide = await apiRequest(request, 'POST', staffDecidePath(expired), { token: decider.token, data: { decision: 'approved' } });
      expect(expiredDecide.status(), 'decide on a derived-expired row').toBe(409);

      crossTenantActor = await createSecondTenantActor(request, superadminToken, stamp, [VIEW, DECIDE]);
      const crossTenantList = await apiRequest(request, 'GET', `${STAFF_APPROVALS_PATH}?ids=${approvalId}`, { token: crossTenantActor.token });
      expect((await readJsonSafe<{ items?: ApprovalItem[] }>(crossTenantList))?.items ?? []).toEqual([]);
      expect((await apiRequest(request, 'GET', staffDetailPath(approvalId), { token: crossTenantActor.token })).status(), 'cross-tenant detail').toBe(404);
      expect(
        (await apiRequest(request, 'POST', staffDecidePath(ownRequest), { token: crossTenantActor.token, data: { decision: 'approved' } })).status(),
        'cross-tenant decide',
      ).toBe(404);

      orgB = await createOrganizationFixture(request, adminToken, { name: `QA CGRP 034 Org B ${stamp}`, tenantId });
      const orgBUser = await createStaffUser(request, adminToken, { label: 'OrgB', stamp, tenantId, organizationId: orgB, features: [VIEW, DECIDE] });
      staffUsers.push(orgBUser);
      expect((await apiRequest(request, 'GET', staffDetailPath(approvalId), { token: orgBUser.token })).status(), 'org-B detail').toBe(404);
      expect(
        (await apiRequest(request, 'POST', staffDecidePath(ownRequest), { token: orgBUser.token, data: { decision: 'approved' } })).status(),
        'org-B decide',
      ).toBe(404);
    } finally {
      for (const user of staffUsers) {
        await deleteUserIfExists(request, adminToken, user.userId);
        await deleteRoleIfExists(request, adminToken, user.roleId);
      }
      await deleteOrganizationIfExists(request, adminToken, orgB);
      await cleanupSecondTenantActor(request, superadminToken, crossTenantActor);
      await deleteApprovalFixtures(approvalIds);
      await deleteCustomerCompanyFixture(request, adminToken, companyId);
    }
  });

  test('portal routes scope to the caller\'s company, gate on features and split withdraw 404/403', async ({ request }) => {
    test.slow();
    const adminToken = await getAuthToken(request, 'admin');
    const { tenantId, organizationId: orgA } = getTokenContext(adminToken);
    const stamp = uniqueStamp();

    let companyA: string | null = null;
    let companyB: string | null = null;
    const roles: CustomerRoleFixture[] = [];
    const users: CustomerUserFixture[] = [];
    const approvalIds: Array<string | null> = [];

    try {
      companyA = await createCustomerCompanyFixture(request, adminToken, `QA CGRP 034 Company A ${stamp}`);
      companyB = await createCustomerCompanyFixture(request, adminToken, `QA CGRP 034 Company B ${stamp}`);
      const viewerRole = await createCustomerRoleFixture(request, adminToken, { name: `QA CGRP 034 Viewer ${stamp}`, features: [] });
      const buyerRole = await createCustomerRoleFixture(request, adminToken, { name: `QA CGRP 034 Buyer ${stamp}`, features: [PORTAL_VIEW] });
      const deciderRole = await createCustomerRoleFixture(request, adminToken, {
        name: `QA CGRP 034 Decider ${stamp}`,
        features: [PORTAL_VIEW, PORTAL_DECIDE],
      });
      roles.push(viewerRole, buyerRole, deciderRole);
      const newUser = async (roleId: string, customerEntityId: string) => {
        const user = await createCustomerUserFixture(request, adminToken, { password: customerTestPassword(), roleIds: [roleId], customerEntityId });
        users.push(user);
        return user;
      };
      const viewer = await newUser(viewerRole.id, companyA);
      const buyer = await newUser(buyerRole.id, companyA);
      const decider = await newUser(deciderRole.id, companyA);
      const deciderB = await newUser(deciderRole.id, companyB);

      const seed = async (requesterId: string, policy: Policy, customerId: string = companyA!, expired = false) => {
        const id = await seedPendingApproval({
          tenantId,
          organizationId: orgA,
          customerId,
          requestedByActorType: 'customer_user',
          requestedByActorId: requesterId,
          approvalPolicy: policy,
          expired,
        });
        approvalIds.push(id);
        return id;
      };
      const buyerOwn = await seed(buyer.id, 'buyer');
      const buyerToWithdraw = await seed(buyer.id, 'both');
      const colleagueRequest = await seed(randomUUID(), 'buyer');
      const deciderOwn = await seed(decider.id, 'buyer');
      const otherCompany = await seed(randomUUID(), 'both', companyB);
      const buyerExpired = await seed(buyer.id, 'buyer', companyA, true);

      for (const [label, response] of [
        ['list', await portalGet(request, PORTAL_APPROVALS_PATH)],
        ['detail', await portalGet(request, portalDetailPath(buyerOwn))],
        ['decide', await portalPost(request, portalDecidePath(buyerOwn), undefined, { decision: 'approved' })],
        ['withdraw', await portalPost(request, portalWithdrawPath(buyerOwn))],
      ] as const) {
        expect(response.status(), `${label} without a session`).toBe(401);
      }

      const viewerSession = await portalLogin(request, { email: viewer.email, password: viewer.password, tenantId });
      expect((await portalGet(request, PORTAL_APPROVALS_PATH, viewerSession)).status(), 'list without view').toBe(403);
      expect((await portalGet(request, portalDetailPath(buyerOwn), viewerSession)).status(), 'detail without view').toBe(403);
      expect((await portalPost(request, portalWithdrawPath(buyerOwn), viewerSession)).status(), 'withdraw without view').toBe(403);

      const buyerSession = await portalLogin(request, { email: buyer.email, password: buyer.password, tenantId });
      const buyerList = await portalGet(request, PORTAL_APPROVALS_PATH, buyerSession);
      expect(buyerList.status()).toBe(200);
      const buyerItems = (await readJsonSafe<{ items?: ApprovalItem[] }>(buyerList))?.items ?? [];
      const buyerIds = buyerItems.map((item) => item.id);
      expect(buyerIds).toEqual(expect.arrayContaining([buyerOwn, buyerToWithdraw, buyerExpired]));
      expect(buyerIds).not.toContain(colleagueRequest);
      expect(buyerIds).not.toContain(otherCompany);
      expect(buyerIds.indexOf(buyerExpired), 'a derived-expired row ranks after live pending rows').toBeGreaterThan(buyerIds.indexOf(buyerOwn));
      expect(buyerItems.find((item) => item.id === buyerOwn)?.amountGross).toEqual({ amount: '450.25', currencyCode: 'USD' });

      expect((await portalGet(request, portalDetailPath(buyerOwn), buyerSession)).status()).toBe(200);
      expect((await portalGet(request, portalDetailPath(colleagueRequest), buyerSession)).status(), 'colleague request').toBe(404);
      expect((await portalGet(request, portalDetailPath(otherCompany), buyerSession)).status(), 'other company').toBe(404);
      const expiredDetail = await portalGet(request, portalDetailPath(buyerExpired), buyerSession);
      expect((await readJsonSafe<{ item?: ApprovalItem }>(expiredDetail))?.item?.status, 'derived expiry').toBe('expired');
      expect((await portalPost(request, portalDecidePath(buyerOwn), buyerSession, { decision: 'approved' })).status(), 'decide without decide').toBe(403);

      expect((await portalPost(request, portalWithdrawPath(buyerToWithdraw), buyerSession)).status(), 'withdraw own').toBe(200);
      expect(await readApprovalStatus(buyerToWithdraw)).toBe('withdrawn');
      expect((await portalPost(request, portalWithdrawPath(colleagueRequest), buyerSession)).status(), 'withdraw invisible').toBe(404);
      const expiredWithdraw = await portalPost(request, portalWithdrawPath(buyerExpired), buyerSession);
      expect(expiredWithdraw.status(), 'withdraw a derived-expired row').toBe(409);
      expect(await readJsonSafe(expiredWithdraw)).toMatchObject({ code: 'approval_not_pending', status: 'expired' });

      const deciderSession = await portalLogin(request, { email: decider.email, password: decider.password, tenantId });
      const deciderIds = ((await readJsonSafe<{ items?: ApprovalItem[] }>(await portalGet(request, PORTAL_APPROVALS_PATH, deciderSession)))?.items ?? []).map(
        (item) => item.id,
      );
      expect(deciderIds).toContain(colleagueRequest);
      expect(deciderIds).not.toContain(otherCompany);
      expect((await portalPost(request, portalWithdrawPath(colleagueRequest), deciderSession)).status(), 'withdraw visible, not requester').toBe(403);
      expect((await portalPost(request, portalDecidePath(deciderOwn), deciderSession, { decision: 'approved' })).status(), 'portal self-decision').toBe(403);
      expect((await portalPost(request, portalDecidePath(buyerExpired), deciderSession, { decision: 'approved' })).status(), 'decide derived-expired').toBe(409);

      const colleagueDetail = (await readJsonSafe<{ item?: ApprovalItem }>(await portalGet(request, portalDetailPath(colleagueRequest), deciderSession)))?.item;
      const withoutHeader = await portalPost(request, portalDecidePath(colleagueRequest), deciderSession, { decision: 'approved' });
      expect(withoutHeader.status(), 'portal decide without a header').toBe(200);
      const staleHeader = await request.fetch(portalDecidePath(colleagueRequest), {
        method: 'POST',
        headers: { ...portalCookieHeaders(deciderSession), 'Content-Type': 'application/json', [OPTIMISTIC_LOCK_HEADER_NAME]: colleagueDetail!.updatedAt },
        data: { decision: 'rejected' },
      });
      expect(staleHeader.status(), 'portal stale header').toBe(409);
      expect(await readApprovalStatus(colleagueRequest)).toBe('approved');

      const deciderBSession = await portalLogin(request, { email: deciderB.email, password: deciderB.password, tenantId });
      expect((await portalGet(request, portalDetailPath(buyerOwn), deciderBSession)).status(), 'company B read').toBe(404);
      expect((await portalPost(request, portalDecidePath(buyerOwn), deciderBSession, { decision: 'approved' })).status(), 'company B decide').toBe(404);
      expect((await portalPost(request, portalWithdrawPath(buyerOwn), deciderBSession)).status(), 'company B withdraw').toBe(404);
      expect(await readApprovalStatus(buyerOwn)).toBe('pending');
    } finally {
      const cleanupToken = await getAuthToken(request, 'admin');
      for (const user of users) await deleteCustomerUserFixture(request, cleanupToken, user.id);
      for (const role of roles) await deleteCustomerRoleFixture(request, cleanupToken, role.id);
      await deleteApprovalFixtures(approvalIds);
      await deleteCustomerCompanyFixture(request, cleanupToken, companyB);
      await deleteCustomerCompanyFixture(request, cleanupToken, companyA);
    }
  });

  test('a staff decision reaches only the requester over the portal SSE bridge', async ({ request }) => {
    test.slow();
    const adminToken = await getAuthToken(request, 'admin');
    const { tenantId, organizationId } = getTokenContext(adminToken);
    const stamp = uniqueStamp();

    let companyA: string | null = null;
    let companyB: string | null = null;
    const roles: CustomerRoleFixture[] = [];
    const users: CustomerUserFixture[] = [];
    const streams: PortalStream[] = [];
    let approvalId: string | null = null;
    let staffDecider: { roleId: string; userId: string; token: string } | null = null;

    try {
      companyA = await createCustomerCompanyFixture(request, adminToken, `QA CGRP 034 SSE A ${stamp}`);
      companyB = await createCustomerCompanyFixture(request, adminToken, `QA CGRP 034 SSE B ${stamp}`);
      const buyerRole = await createCustomerRoleFixture(request, adminToken, { name: `QA CGRP 034 SSE Buyer ${stamp}`, features: [PORTAL_VIEW] });
      const deciderRole = await createCustomerRoleFixture(request, adminToken, {
        name: `QA CGRP 034 SSE Decider ${stamp}`,
        features: [PORTAL_VIEW, PORTAL_DECIDE],
      });
      roles.push(buyerRole, deciderRole);
      const newUser = async (roleId: string, customerEntityId: string) => {
        const user = await createCustomerUserFixture(request, adminToken, { password: customerTestPassword(), roleIds: [roleId], customerEntityId });
        users.push(user);
        return user;
      };
      const requester = await newUser(buyerRole.id, companyA);
      const colleague = await newUser(buyerRole.id, companyA);
      const deciderB = await newUser(deciderRole.id, companyB);
      staffDecider = await createStaffUser(request, adminToken, { label: 'SSE', stamp, tenantId, organizationId, features: [VIEW, DECIDE] });

      approvalId = await seedPendingApproval({
        tenantId,
        organizationId,
        customerId: companyA,
        requestedByActorType: 'customer_user',
        requestedByActorId: requester.id,
        approvalPolicy: 'merchant',
      });

      const [requesterStream, colleagueStream, deciderBStream] = await Promise.all(
        [requester, colleague, deciderB].map(async (user) =>
          openPortalStream(await portalLogin(request, { email: user.email, password: user.password, tenantId })),
        ),
      );
      streams.push(requesterStream, colleagueStream, deciderBStream);

      const decided = await apiRequest(request, 'POST', staffDecidePath(approvalId), {
        token: staffDecider.token,
        data: { decision: 'approved' },
      });
      expect(decided.status()).toBe(200);

      await expect
        .poll(() => approvalEventsFor(requesterStream, approvalId!).map((event) => event.id), {
          timeout: 20_000,
          message: 'the requester receives the approval event',
        })
        .toContain('customer_groups.approval.approved');
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      expect(approvalEventsFor(colleagueStream, approvalId), 'a non-deciding colleague receives nothing').toEqual([]);
      expect(approvalEventsFor(deciderBStream, approvalId), 'another company\'s decider receives nothing').toEqual([]);
    } finally {
      for (const stream of streams) stream.close();
      const cleanupToken = await getAuthToken(request, 'admin');
      if (staffDecider) {
        await deleteUserIfExists(request, cleanupToken, staffDecider.userId);
        await deleteRoleIfExists(request, cleanupToken, staffDecider.roleId);
      }
      for (const user of users) await deleteCustomerUserFixture(request, cleanupToken, user.id);
      for (const role of roles) await deleteCustomerRoleFixture(request, cleanupToken, role.id);
      await deleteApprovalFixtures([approvalId]);
      await deleteCustomerCompanyFixture(request, cleanupToken, companyB);
      await deleteCustomerCompanyFixture(request, cleanupToken, companyA);
    }
  });
});
