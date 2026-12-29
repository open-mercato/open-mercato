import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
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
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures';
import { uniqueStamp } from './helpers';

export const integrationMeta = { dependsOnModules: ['customer_groups', 'customer_accounts', 'customers'] };

/**
 * TC-CGRP-038: the requester's approval e-mail after a decision (spec §10.2, §5.6a).
 *
 * No HTTP route requests an approval until the cart does (CA7), so approval rows are
 * inserted with `withClient` like TC-CGRP-034, and only the decided e-mails are proven end
 * to end here. The requested channels are covered by the PostgreSQL suite.
 *
 * - policy buyer, a portal decider approves → one e-mail to the requester with a portal
 *   link, one ledger row of kind `approved`;
 * - policy merchant, staff reject → one e-mail, one ledger row of kind `rejected`;
 * - a tenant `customer_groups.approval_emails_enabled = false` row → no e-mail, no row.
 */
const STAFF_APPROVALS_PATH = '/api/customer_groups/customer-groups/approvals';
const PORTAL_APPROVALS_PATH = '/api/customer_groups/portal/approvals';
const PORTAL_VIEW = 'customer_groups.portal.approvals.view';
const PORTAL_DECIDE = 'customer_groups.portal.approvals.decide';
const CAPTURE_TIMEOUT_MS = 30_000;
const SILENCE_WINDOW_MS = 8_000;
const MODULE_CONFIG_CACHE_TTL_MS = 61_000;

type Policy = 'buyer' | 'merchant';
type CapturedEmail = { to?: string; subject?: string; links?: string[]; text?: string; capturedAt?: string };

function capturePath(): string {
  return process.env.OM_TEST_EMAIL_CAPTURE_PATH?.trim() || join(process.cwd(), '.ai', 'qa', 'email-capture.jsonl');
}

async function capturedFor(email: string, since: string): Promise<CapturedEmail[]> {
  let lines: string[] = [];
  try {
    lines = (await readFile(capturePath(), 'utf8')).split('\n').filter(Boolean);
  } catch {
    return [];
  }
  return lines
    .map((line) => JSON.parse(line) as CapturedEmail)
    .filter((entry) => entry.to?.toLowerCase() === email.toLowerCase() && (entry.capturedAt ?? '') >= since);
}

async function seedPendingApproval(input: {
  tenantId: string;
  organizationId: string;
  customerId: string;
  requesterId: string;
  approvalPolicy: Policy;
}): Promise<string> {
  const buyerDecision = input.approvalPolicy === 'merchant' ? 'not_required' : 'pending';
  const merchantDecision = input.approvalPolicy === 'buyer' ? 'not_required' : 'pending';
  return withClient(async (client) => {
    const result = await client.query<{ id: string }>(
      `insert into customer_purchase_approvals
        (organization_id, tenant_id, customer_id, requested_by_actor_type, requested_by_actor_id,
         subject_type, subject_id, amount_gross_amount, amount_gross_currency_code, amount_gross_currency_decimal_places,
         approval_policy, status, buyer_decision, merchant_decision, expires_at, created_at, updated_at)
       values ($1, $2, $3, 'customer_user', $4, 'cart', $5, '450.25', 'USD', 2, $6, 'pending', $7, $8,
         now() + interval '14 days', now() - interval '2 hours', now() - interval '2 hours')
       returning id`,
      [input.organizationId, input.tenantId, input.customerId, input.requesterId, randomUUID(), input.approvalPolicy, buyerDecision, merchantDecision],
    );
    return result.rows[0].id;
  });
}

async function ledgerRows(approvalId: string): Promise<Array<{ kind: string; recipient_key: string }>> {
  return withClient(async (client) => {
    const result = await client.query<{ kind: string; recipient_key: string }>(
      'select kind, recipient_key from customer_purchase_approval_email_deliveries where approval_id = $1 order by kind',
      [approvalId],
    );
    return result.rows;
  });
}

async function deleteApprovalFixtures(ids: string[]): Promise<void> {
  if (!ids.length) return;
  await withClient(async (client) => {
    await client.query('delete from customer_purchase_approvals where id = any($1::uuid[])', [ids]);
  }).catch(() => undefined);
}

async function expectOneEmail(email: string, since: string): Promise<CapturedEmail> {
  await expect
    .poll(async () => (await capturedFor(email, since)).length, { timeout: CAPTURE_TIMEOUT_MS, message: `an approval e-mail to ${email}` })
    .toBeGreaterThan(0);
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  const captured = await capturedFor(email, since);
  expect(captured, 'exactly one e-mail per decision').toHaveLength(1);
  return captured[0];
}

test.describe('TC-CGRP-038: approval e-mails to the requester', () => {
  let adminToken: string;
  let tenantId: string;
  let organizationId: string;
  let companyId: string | null = null;
  const roles: CustomerRoleFixture[] = [];
  const users: CustomerUserFixture[] = [];
  const approvalIds: string[] = [];

  async function newPortalUser(request: APIRequestContext, roleId: string): Promise<CustomerUserFixture> {
    const user = await createCustomerUserFixture(request, adminToken, { password: customerTestPassword(), roleIds: [roleId], customerEntityId: companyId! });
    users.push(user);
    return user;
  }

  test.beforeAll(async ({ request }) => {
    adminToken = await getAuthToken(request, 'admin');
    ({ tenantId, organizationId } = getTokenContext(adminToken));
    const stamp = uniqueStamp();
    companyId = await createCustomerCompanyFixture(request, adminToken, `QA CGRP 038 Company ${stamp}`);
    roles.push(
      await createCustomerRoleFixture(request, adminToken, { name: `QA CGRP 038 Buyer ${stamp}`, features: [PORTAL_VIEW] }),
      await createCustomerRoleFixture(request, adminToken, { name: `QA CGRP 038 Decider ${stamp}`, features: [PORTAL_VIEW, PORTAL_DECIDE] }),
    );
  });

  test.afterAll(async ({ request }) => {
    const cleanupToken = await getAuthToken(request, 'admin');
    await deleteApprovalFixtures(approvalIds);
    for (const user of users) await deleteCustomerUserFixture(request, cleanupToken, user.id);
    for (const role of roles) await deleteCustomerRoleFixture(request, cleanupToken, role.id);
    await deleteCustomerCompanyFixture(request, cleanupToken, companyId);
  });

  test('a portal approval e-mails the requester once, with a portal link, and records one approved row', async ({ request }) => {
    test.slow();
    const requester = await newPortalUser(request, roles[0].id);
    const decider = await newPortalUser(request, roles[1].id);
    const approvalId = await seedPendingApproval({ tenantId, organizationId, customerId: companyId!, requesterId: requester.id, approvalPolicy: 'buyer' });
    approvalIds.push(approvalId);
    const since = new Date().toISOString();

    const session = await portalLogin(request, { email: decider.email, password: decider.password, tenantId });
    const decided = await request.fetch(`${PORTAL_APPROVALS_PATH}/${approvalId}/decide`, {
      method: 'POST',
      headers: { ...portalCookieHeaders(session), 'Content-Type': 'application/json' },
      data: { decision: 'approved' },
    });
    expect(decided.status()).toBe(200);

    const email = await expectOneEmail(requester.email, since);
    expect(email.links?.length, 'the e-mail links to the portal').toBeGreaterThan(0);
    expect(email.links?.every((link) => /^https?:\/\//.test(link))).toBe(true);
    expect(email.text).toContain('450.25 USD');
    await expect.poll(() => ledgerRows(approvalId), { timeout: CAPTURE_TIMEOUT_MS }).toEqual([{ kind: 'approved', recipient_key: requester.id }]);
  });

  test('a staff rejection e-mails the requester once and records one rejected row', async ({ request }) => {
    test.slow();
    const requester = await newPortalUser(request, roles[0].id);
    const approvalId = await seedPendingApproval({ tenantId, organizationId, customerId: companyId!, requesterId: requester.id, approvalPolicy: 'merchant' });
    approvalIds.push(approvalId);
    const since = new Date().toISOString();

    const decided = await apiRequest(request, 'POST', `${STAFF_APPROVALS_PATH}/${approvalId}/decide`, {
      token: adminToken,
      data: { decision: 'rejected', note: 'Over budget' },
    });
    expect(decided.status()).toBe(200);

    const email = await expectOneEmail(requester.email, since);
    expect(email.text).not.toContain('Over budget');
    await expect.poll(() => ledgerRows(approvalId), { timeout: CAPTURE_TIMEOUT_MS }).toEqual([{ kind: 'rejected', recipient_key: requester.id }]);
  });

  test('the tenant switch turns the e-mails off', async ({ request }) => {
    test.setTimeout(MODULE_CONFIG_CACHE_TTL_MS + 120_000);
    const requester = await newPortalUser(request, roles[0].id);
    const approvalId = await seedPendingApproval({ tenantId, organizationId, customerId: companyId!, requesterId: requester.id, approvalPolicy: 'merchant' });
    approvalIds.push(approvalId);
    let configId: string | null = null;
    try {
      configId = await withClient(async (client) => {
        await client.query(
          "delete from module_configs where module_id = 'customer_groups' and name = 'approval_emails_enabled' and tenant_id = $1",
          [tenantId],
        );
        const result = await client.query<{ id: string }>(
          `insert into module_configs (id, module_id, name, value_json, tenant_id, created_at, updated_at)
           values (gen_random_uuid(), 'customer_groups', 'approval_emails_enabled', 'false'::jsonb, $1, now(), now())
           returning id`,
          [tenantId],
        );
        return result.rows[0].id;
      });
      // The module config cache keeps a value for 60 seconds; wait it out so the switch is read.
      await new Promise((resolve) => setTimeout(resolve, MODULE_CONFIG_CACHE_TTL_MS));
      const since = new Date().toISOString();

      const decided = await apiRequest(request, 'POST', `${STAFF_APPROVALS_PATH}/${approvalId}/decide`, {
        token: adminToken,
        data: { decision: 'approved' },
      });
      expect(decided.status()).toBe(200);

      await new Promise((resolve) => setTimeout(resolve, SILENCE_WINDOW_MS));
      expect(await capturedFor(requester.email, since)).toEqual([]);
      expect(await ledgerRows(approvalId)).toEqual([]);
    } finally {
      if (configId) {
        await withClient(async (client) => {
          await client.query('delete from module_configs where id = $1', [configId]);
        }).catch(() => undefined);
      }
    }
  });
});
