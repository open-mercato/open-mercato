import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { expectOperation, skipIfUndoTestsDisabled, undoByToken, undoOk } from '@open-mercato/core/helpers/integration/undoHarness';
import {
  CODES_PATH,
  CODES_USE_PATH,
  codeDetailQueryPath,
  createCodeFixture,
  deleteCodeIfExists,
  uniqueStamp,
} from './helpers';
import { readCodeRow } from './helpers/db';

export const integrationMeta = { dependsOnModules: ['promotions', 'audit_logs'] };

/**
 * TC-PROM-8873: promotion code create/update undo guards against stale state and
 * cascading redemption history loss (#8873, PR-8399 F-2 and F-3).
 */
test.describe('TC-PROM-8873: promotion code undo stale and usage guards', () => {
  test.beforeAll(() => {
    skipIfUndoTestsDisabled();
  });

  test('refuses create undo after redemption so promotion_code_usages is preserved', async ({ request }) => {
    const token = await getAuthToken(request, 'admin');
    const stamp = uniqueStamp();
    const codeString = `QA-PROM-8873U-${stamp}`.toUpperCase();
    let codeId: string | null = null;
    let disposableId: string | null = null;

    try {
      const createRes = await apiRequest(request, 'POST', CODES_PATH, {
        token,
        data: { name: `QA PROM 8873 Used ${stamp}`, type: 'static', code: codeString, usage: 'single', active: true },
      });
      expect(createRes.status(), 'POST /api/promotions/codes should return 201').toBe(201);
      const createdBody = await readJsonSafe<{ id?: string }>(createRes);
      codeId = createdBody?.id ?? null;
      expect(codeId).toBeTruthy();
      const createOp = expectOperation(createRes, 'promotions code create');

      const useRes = await apiRequest(request, 'POST', CODES_USE_PATH, {
        token,
        data: { codeId, codeString, cartId: randomUUID(), customerId: null, type: 'static' },
      });
      expect(useRes.status(), 'POST /api/promotions/codes/use should return 200').toBe(200);

      const undoRes = await undoByToken(request, token, createOp.undoToken);
      expect(undoRes.status(), 'create undo on a redeemed code must be refused with 409').toBe(409);
      const undoBody = await readJsonSafe<{ code?: string }>(undoRes);
      expect(undoBody?.code).toBe('promotions.codes.errors.undoHasUsage');

      const codeRow = await readCodeRow(codeId!);
      expect(codeRow, 'redeemed code row must remain intact').not.toBeNull();
      const usageCount = await withClient(async (client) => {
        const res = await client.query<{ count: string }>(
          'select count(*)::text as count from promotion_code_usages where code_id = $1',
          [codeId],
        );
        return Number(res.rows[0]?.count ?? '0');
      });
      expect(usageCount, 'redemption history row must not be wiped').toBe(1);

      // Negative control: an unredeemed code create can still be undone.
      const disposableRes = await apiRequest(request, 'POST', CODES_PATH, {
        token,
        data: {
          name: `QA PROM 8873 Clean ${stamp}`,
          type: 'static',
          code: `QA-PROM-8873C-${stamp}`.toUpperCase(),
          usage: 'single',
          active: true,
        },
      });
      expect(disposableRes.status()).toBe(201);
      disposableId = (await readJsonSafe<{ id?: string }>(disposableRes))?.id ?? null;
      const disposableOp = expectOperation(disposableRes, 'disposable promotions code create');
      await undoOk(request, token, disposableOp.undoToken, 'undo unredeemed promotions code create');
      expect(await readCodeRow(disposableId!)).toBeNull();
      disposableId = null;
    } finally {
      await deleteCodeIfExists(request, token, disposableId);
      await deleteCodeIfExists(request, token, codeId);
    }
  });

  test('refuses update undo after a later deactivation and per-customer limit change', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin');
    const superadminToken = await getAuthToken(request, 'superadmin');
    const stamp = uniqueStamp();
    const originalName = `QA PROM 8873 ${stamp}`;
    const renamedName = `${originalName} renamed`;
    const codeString = `QA-PROM-8873S-${stamp}`.toUpperCase();
    let codeId: string | null = null;

    try {
      const fixture = await createCodeFixture(request, adminToken, {
        name: originalName,
        type: 'static',
        code: codeString,
        usage: 'unlimited',
        usagePerCustomer: null,
        active: true,
      });
      codeId = fixture.id;

      const renameRes = await apiRequest(request, 'PUT', CODES_PATH, {
        token: adminToken,
        data: { id: codeId, name: renamedName },
      });
      expect(renameRes.status(), 'first PUT should succeed').toBe(200);
      const renameOp = expectOperation(renameRes, 'promotions code rename');

      const deactivateRes = await apiRequest(request, 'PUT', CODES_PATH, {
        token: superadminToken,
        data: { id: codeId, active: false, usagePerCustomer: 1 },
      });
      expect(deactivateRes.status(), 'second PUT deactivating code should succeed').toBe(200);

      const undoRes = await undoByToken(request, adminToken, renameOp.undoToken);
      expect(undoRes.status(), 'stale rename undo must be refused with 409').toBe(409);
      const undoBody = await readJsonSafe<{ code?: string }>(undoRes);
      expect(undoBody?.code).toBe('promotions.codes.errors.undoStale');

      const detailRes = await apiRequest(request, 'GET', codeDetailQueryPath(codeId), { token: adminToken });
      expect(detailRes.status()).toBe(200);
      const detail = await readJsonSafe<{
        items?: Array<{ id: string; name: string; active: boolean; usage_per_customer?: number | null; usagePerCustomer?: number | null }>;
      }>(detailRes);
      const item = detail?.items?.find((entry) => entry.id === codeId);
      expect(item?.name).toBe(renamedName);
      expect(item?.active, 'later deactivation must remain in force').toBe(false);
      expect(item?.usagePerCustomer ?? item?.usage_per_customer ?? null, 'later per-customer limit must remain in force').toBe(1);

      const redeemRes = await apiRequest(request, 'POST', CODES_USE_PATH, {
        token: adminToken,
        data: { codeId, codeString, cartId: randomUUID(), customerId: null, type: 'static' },
      });
      expect(redeemRes.status(), 'deactivated code must remain unredeemable').toBe(422);
    } finally {
      await deleteCodeIfExists(request, adminToken, codeId);
    }
  });
});
