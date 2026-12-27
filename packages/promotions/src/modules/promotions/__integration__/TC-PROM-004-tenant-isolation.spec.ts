import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { getAuthToken, apiRequest } from '@open-mercato/core/helpers/integration/api';
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures';
import {
  PROMOTIONS_PATH,
  cleanupSecondTenantActor,
  createCodeFixture,
  createPromotionFixture,
  createSecondTenantActor,
  deleteCodeIfExists,
  deletePromotionIfExists,
  promotionDetailPath,
  promotionTreePath,
  uniqueStamp,
  type SecondTenantActor,
} from './helpers';

/**
 * Cross-tenant isolation sanity: a promotion created under tenant A is
 * invisible on tenant B's list, 404s on tenant B's detail GET, and cannot be
 * edited by tenant B. Per §API Contracts' intro paragraph ("every referenced
 * promotionId...is checked for tenant/organization ownership before use — a
 * mismatch answers identically to 'not found', no cross-tenant existence
 * oracle"), ALL of these must read as 404, not 403 — a status-code
 * difference between "truly missing id" and "exists under another tenant"
 * is itself the forbidden oracle.
 * Source: .ai/specs/SPEC-055-2026-02-23-promotions-module.md §API Contracts
 * intro paragraph + §Implementation Plan Phase 1 step 17.
 */
test.describe('TC-PROM-004: cross-tenant isolation', () => {
  test('a promotion created under tenant A is not visible or editable from tenant B', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin');
    const superadminToken = await getAuthToken(request, 'superadmin');
    const stamp = uniqueStamp();

    let promotionId: string | null = null;
    let actor: SecondTenantActor | null = null;

    try {
      const fixture = await createPromotionFixture(request, adminToken, { name: `QA PROM 004 ${stamp}`, order: 1 });
      promotionId = fixture.id;

      actor = await createSecondTenantActor(request, superadminToken, stamp);

      // GET list: tenant B must not see tenant A's promotion.
      const listResponse = await apiRequest(request, 'GET', `${PROMOTIONS_PATH}?pageSize=100`, { token: actor.token });
      expect(listResponse.status()).toBe(200);
      const listBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(listResponse);
      expect(
        (listBody?.items ?? []).some((item) => item.id === promotionId),
        'tenant B list must not include the tenant-A promotion',
      ).toBe(false);

      const other = await apiRequest(request, 'GET', `${PROMOTIONS_PATH}/summaries?ids=${promotionId},${randomUUID()}`, {
        token: actor.token,
      });
      expect(other.status()).toBe(200);
      expect(await readJsonSafe(other)).toEqual({ items: [] });

      // GET detail: tenant B must get 404, not a cross-tenant leak.
      const detailResponse = await apiRequest(request, 'GET', promotionDetailPath(promotionId), { token: actor.token });
      expect(detailResponse.status(), 'tenant B detail GET of a tenant-A promotion must 404').toBe(404);

      // PUT: tenant B must not be able to update the tenant-A promotion, and
      // the response must be 404 (not 403) to avoid a cross-tenant existence oracle.
      const updateResponse = await apiRequest(request, 'PUT', PROMOTIONS_PATH, {
        token: actor.token,
        data: { id: promotionId, name: 'cross-tenant rename attempt' },
      });
      expect(updateResponse.status(), 'tenant B update of a tenant-A promotion must 404, not 403').toBe(404);

      // DELETE: same 404-not-403 requirement.
      const deleteResponse = await apiRequest(
        request,
        'DELETE',
        `${PROMOTIONS_PATH}?id=${encodeURIComponent(promotionId)}`,
        { token: actor.token },
      );
      expect(deleteResponse.status(), 'tenant B delete of a tenant-A promotion must 404, not 403').toBe(404);

      // The tenant-A promotion survives untouched under tenant A's own token.
      const survivorResponse = await apiRequest(request, 'GET', promotionDetailPath(promotionId), { token: adminToken });
      expect(survivorResponse.status()).toBe(200);
      const survivorBody = await readJsonSafe<{ name?: string }>(survivorResponse);
      expect(survivorBody?.name, 'tenant-A promotion must be unaffected by tenant-B attempts').toBe(`QA PROM 004 ${stamp}`);
    } finally {
      await deletePromotionIfExists(request, adminToken, promotionId);
      await cleanupSecondTenantActor(request, superadminToken, actor);
    }
  });

  test('summaries require promotion view and reveal code details only to code managers', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin');
    const stamp = uniqueStamp();
    const codeName = `QA Code ACL ${stamp}`;
    const coupon = `QA-PROM-ACL-${stamp}`.toUpperCase();
    let promotionId: string | null = null;
    let codeId: string | null = null;
    let viewer: Awaited<ReturnType<typeof createMinimalRoleUser>> | undefined;
    let nonViewer: Awaited<ReturnType<typeof createMinimalRoleUser>> | undefined;

    try {
      const fixture = await createPromotionFixture(request, adminToken, { name: `QA Promo ACL ${stamp}` });
      promotionId = fixture.id;
      const code = await createCodeFixture(request, adminToken, {
        name: codeName,
        type: 'static',
        code: coupon,
        usage: 'unlimited',
        active: true,
      });
      codeId = code.id;
      const linked = await apiRequest(request, 'PUT', promotionTreePath(fixture.id), {
        token: adminToken,
        data: {
          updatedAt: fixture.updatedAt,
          root: {
            id: fixture.rootGroupId,
            operator: 'and',
            rules: [{ ruleType: 'code', config: { codeId } }],
            benefits: [],
            children: [],
          },
        },
      });
      expect(linked.status()).toBe(200);

      viewer = await createMinimalRoleUser(request, { label: 'promotion-summary-viewer', features: ['promotions.view'] });
      nonViewer = await createMinimalRoleUser(request, { label: 'promotion-code-manager', features: ['promotions.codes.manage'] });
      const endpoint = `${PROMOTIONS_PATH}/summaries?ids=${fixture.id},${fixture.id},${randomUUID()}`;
      const manage = await apiRequest(request, 'GET', endpoint, { token: adminToken });
      expect(manage.status()).toBe(200);
      expect(manage.headers()['cache-control']).toBe('private, no-store');
      const totals = { id: fixture.id, useCount: 0, ruleCount: 1, benefitCount: 0, codeCount: 1 };
      expect(await readJsonSafe(manage)).toEqual({
        items: [{ ...totals, codes: [{ id: code.id, name: codeName, useCount: 0 }] }],
      });

      const view = await apiRequest(request, 'GET', endpoint, { token: viewer.token });
      expect(view.status()).toBe(200);
      expect(await readJsonSafe(view)).toEqual({ items: [totals] });
      const denied = await apiRequest(request, 'GET', endpoint, { token: nonViewer.token });
      expect(denied.status()).toBe(403);

      for (const ids of ['invalid', Array(101).fill(fixture.id).join(',')]) {
        const invalid = await apiRequest(request, 'GET', `${PROMOTIONS_PATH}/summaries?ids=${ids}`, { token: adminToken });
        expect(invalid.status()).toBe(400);
      }
    } finally {
      await viewer?.cleanup();
      await nonViewer?.cleanup();
      await deletePromotionIfExists(request, adminToken, promotionId);
      await deleteCodeIfExists(request, adminToken, codeId);
    }
  });
});
