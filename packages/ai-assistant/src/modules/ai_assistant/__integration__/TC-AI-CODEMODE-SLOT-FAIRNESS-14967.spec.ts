import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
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
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures';
import { executeTool, FIXTURE_PASSWORD } from './helpers/mcpFixtures';

/**
 * TC-AI-CODEMODE-SLOT-FAIRNESS-14967 — Two busy tenants cannot exhaust all Code Mode slots for a third tenant.
 * Source: GitHub issue #14967.
 *
 * Surfaces under test:
 *   - POST /api/ai_assistant/tools/execute (`toolName: 'search'`)
 *
 * Exercises the real live-app Code Mode concurrency limiter across three freshly created tenants:
 *   - Two users in tenant 1 and two users in tenant 2 launch 8 concurrent long-running `search` scripts
 *     (2 per user, matching the 4-per-tenant / 2-per-user ceilings).
 *   - While those scripts are actively holding the non-reserved slots (6 of 8), a user in tenant 3
 *     runs `search` and must succeed immediately using the reserved idle-tenant headroom instead of
 *     being rejected with "Search is busy. Retry shortly.".
 *   - Overflow burst calls from the two busy tenants are refused with "Search is busy. Retry shortly.",
 *     and once all held calls finish, subsequent calls succeed cleanly.
 */

type ToolExecuteEnvelope = {
  success?: boolean;
  error?: string;
  result?: {
    success?: boolean;
    error?: string;
    result?: string;
  };
};

const SEARCH_FEATURES = ['ai_assistant.view'];
const HOLD_DURATION_MS = 4_000;

async function createTenantFixture(
  request: APIRequestContext,
  token: string,
  name: string,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/directory/tenants', {
    token,
    data: { name },
  });
  const body = await readJsonSafe<{ id?: string }>(response);
  expect(response.status(), 'POST /api/directory/tenants should return 201').toBe(201);
  return expectId(body?.id, 'Tenant creation response should include id');
}

async function runCodeModeSearch(
  request: APIRequestContext,
  token: string,
  code: string,
): Promise<{ status: number; body: ToolExecuteEnvelope | null }> {
  const response = await executeTool(request, token, 'search', { code });
  const body = await readJsonSafe<ToolExecuteEnvelope>(response);
  return { status: response.status(), body };
}

test.describe('TC-AI-CODEMODE-SLOT-FAIRNESS-14967: Code Mode multi-tenant slot fairness', () => {
  test('two busy tenants cannot starve a third tenant on Code Mode search', async ({ request }) => {
    test.slow();
    const superadminToken = await getAuthToken(request, 'superadmin');
    const stamp = randomUUID().slice(0, 8);

    const createdUsers: string[] = [];
    const createdRoles: string[] = [];
    const createdOrganizations: string[] = [];
    const createdTenants: string[] = [];
    let pendingHeldCalls: Promise<unknown> | null = null;

    const createTenantWithUsers = async (
      label: string,
      userCount: number,
    ): Promise<string[]> => {
      const tenantId = await createTenantFixture(
        request,
        superadminToken,
        `QA CodeMode 14967 ${label} ${stamp}`,
      );
      createdTenants.push(tenantId);

      const organizationId = await createOrganizationFixture(request, superadminToken, {
        name: `QA CodeMode 14967 Org ${label} ${stamp}`,
        tenantId,
      });
      createdOrganizations.push(organizationId);

      const roleId = await createRoleFixture(request, superadminToken, {
        name: `qa-codemode-14967-${label}-${stamp}`,
        tenantId,
      });
      createdRoles.push(roleId);
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: SEARCH_FEATURES,
        organizations: null,
      });

      const tokens: string[] = [];
      for (let userIndex = 1; userIndex <= userCount; userIndex += 1) {
        const email = `qa-codemode-14967-${label}-u${userIndex}-${stamp}@example.com`;
        const userId = await createUserFixture(request, superadminToken, {
          email,
          password: FIXTURE_PASSWORD,
          organizationId,
          roles: [roleId],
        });
        createdUsers.push(userId);
        const token = await getAuthToken(request, email, FIXTURE_PASSWORD);
        tokens.push(token);
      }

      return tokens;
    };

    try {
      const [t1User1Token, t1User2Token] = await createTenantWithUsers('t1', 2);
      const [t2User1Token, t2User2Token] = await createTenantWithUsers('t2', 2);
      const [t3User1Token] = await createTenantWithUsers('t3', 1);

      const fastCode = 'async () => Object.keys(spec.paths).length';
      const buildHoldCode = (slotIndex: number) =>
        `async () => { const deadline = Date.now() + ${HOLD_DURATION_MS}; while (Date.now() < deadline) {} return 'held-${slotIndex}'; }`;

      // Warm up the OpenAPI spec cache before measuring concurrent slot admission.
      const warmup = await runCodeModeSearch(request, t1User1Token, fastCode);
      expect(warmup.status, 'warmup search should return 200').toBe(200);
      expect(warmup.body?.success).toBe(true);
      expect(warmup.body?.result?.success).toBe(true);

      // Launch 8 concurrent held searches across 2 tenants x 2 users (4 attempts per tenant).
      const busyTokens = [
        t1User1Token,
        t1User1Token,
        t1User2Token,
        t1User2Token,
        t2User1Token,
        t2User1Token,
        t2User2Token,
        t2User2Token,
      ];
      let allHeldCompleted = false;
      const heldPromises = busyTokens.map((token, index) =>
        runCodeModeSearch(request, token, buildHoldCode(index)),
      );
      const allHeldDone = Promise.all(heldPromises).finally(() => {
        allHeldCompleted = true;
      });
      pendingHeldCalls = allHeldDone;

      // Wait briefly so admitted calls are actively holding slots inside isolated-vm.
      await new Promise((resolve) => setTimeout(resolve, 400));

      // A third idle tenant must succeed via the reserved idle-tenant headroom while held slots are active.
      const tenant3Result = await runCodeModeSearch(request, t3User1Token, fastCode);

      expect(tenant3Result.status, 'tenant 3 search should return HTTP 200').toBe(200);
      expect(tenant3Result.body?.success).toBe(true);
      expect(
        tenant3Result.body?.result?.success,
        `tenant 3 search must not be starved (got error: ${tenant3Result.body?.result?.error ?? 'none'})`,
      ).toBe(true);
      expect(
        allHeldCompleted,
        'tenant 3 search should complete using reserved headroom while held calls are still running',
      ).toBe(false);

      const heldResults = await allHeldDone;
      for (const entry of heldResults) {
        expect(entry.status).toBe(200);
        expect(entry.body?.success).toBe(true);
      }

      const busySucceeded = heldResults.filter((entry) => entry.body?.result?.success === true);
      const busyRejected = heldResults.filter(
        (entry) =>
          entry.body?.result?.success === false &&
          entry.body?.result?.error === 'Search is busy. Retry shortly.',
      );

      // Two tenants cannot hold all 8 global slots: at most 6 succeed concurrently and
      // at least 2 overflow burst requests fail with the busy message.
      expect(busySucceeded.length).toBeGreaterThan(0);
      expect(busySucceeded.length).toBeLessThanOrEqual(6);
      expect(busyRejected.length).toBeGreaterThanOrEqual(2);
      expect(busySucceeded.length + busyRejected.length).toBe(busyTokens.length);

      // Control: once held scripts finish, all slots are released and tenant 2 runs normally.
      const recovery = await runCodeModeSearch(request, t2User2Token, fastCode);
      expect(recovery.status).toBe(200);
      expect(recovery.body?.success).toBe(true);
      expect(recovery.body?.result?.success).toBe(true);
    } finally {
      if (pendingHeldCalls) {
        await pendingHeldCalls.catch(() => undefined);
      }
      for (const userId of createdUsers) {
        await deleteUserIfExists(request, superadminToken, userId);
      }
      for (const roleId of createdRoles) {
        await deleteRoleIfExists(request, superadminToken, roleId);
      }
      for (const organizationId of createdOrganizations) {
        await deleteOrganizationIfExists(request, superadminToken, organizationId);
      }
      for (const tenantId of createdTenants) {
        await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', tenantId);
      }
    }
  });
});
