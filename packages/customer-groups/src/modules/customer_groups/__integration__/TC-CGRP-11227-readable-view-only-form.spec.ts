import { expect, test, type Page } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { acknowledgeGlobalNotices, setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth';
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
import { deleteCustomerGroupIfExists } from '@open-mercato/core/helpers/integration/customerGroupsFixtures';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  OPTIMISTIC_LOCK_CONFLICT_CODE,
  OPTIMISTIC_LOCK_CONFLICT_ERROR,
  OPTIMISTIC_LOCK_HEADER_NAME,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers';
import {
  cleanupSecondTenantActor,
  createSecondTenantActor,
  fixturePriority,
  uniqueStamp,
  type SecondTenantActor,
} from './helpers';

const GROUPS_PATH = '/api/customer_groups/customer-groups';

function decodeJwtPayload(token: string): { tenantId?: string; orgId?: string | null } {
  const parts = token.split('.');
  if (parts.length < 2) return {};
  const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  return JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as {
    tenantId?: string;
    orgId?: string | null;
  };
}

function buildLongDescription(finalMarker: string, unbrokenToken: string): string {
  const lines = Array.from({ length: 30 }, (_, index) => {
    const lineNo = index + 1;
    if (lineNo === 1) return 'Line 01: Zażółć gęślą jaźń — readable view-only description 🚀';
    if (lineNo === 2) return 'Line 02: Literal markup <script>window.__xss=1</script> stays escaped';
    if (lineNo === 15) return `Line 15: ${unbrokenToken}`;
    if (lineNo === 30) return `Line 30: ${finalMarker}`;
    return `Line ${String(lineNo).padStart(2, '0')}: Customer group commercial notes paragraph for view-only reading.`;
  });
  return lines.join('\n');
}

async function openAuthenticatedPage(page: Page, token: string, path: string): Promise<void> {
  await acknowledgeGlobalNotices(page);
  await setAuthSessionCookies(page, token, { locale: 'en' });
  await page.goto(path, { waitUntil: 'domcontentloaded' });
}

test.describe('TC-CGRP-11227: Readable view-only Customer Groups edit form', () => {
  test('viewer reads complete multiline description without horizontal overflow, cannot mutate, and manager edits with optimistic locking', async ({
    browser,
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin');
    const superadminToken = await getAuthToken(request, 'superadmin');
    const adminClaims = decodeJwtPayload(adminToken);
    const tenantId = expectId(adminClaims.tenantId, 'admin JWT must include tenantId');
    const homeOrgId = expectId(adminClaims.orgId, 'admin JWT must include orgId');
    const stamp = uniqueStamp();
    const code = `qa-cgrp-11227-${stamp}`;
    const finalMarker = `FINAL-MARKER-${stamp}`;
    const updatedMarker = `UPDATED-FINAL-MARKER-${stamp}`;
    const unbrokenToken = `UNBROKEN_${'A'.repeat(72)}_${stamp}`;
    const initialDescription = buildLongDescription(finalMarker, unbrokenToken);

    let groupId: string | null = null;
    let secondOrgId: string | null = null;
    let viewerRoleId: string | null = null;
    let viewerUserId: string | null = null;
    let managerRoleId: string | null = null;
    let managerUserId: string | null = null;
    let secondTenantActor: SecondTenantActor | null = null;

    const viewerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const managerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });

    try {
      secondOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA CGRP 11227 Org 2 ${stamp}`,
        tenantId,
      });

      viewerRoleId = await createRoleFixture(request, superadminToken, {
        name: `QA CGRP Viewer ${stamp}`,
        tenantId,
      });
      await setRoleAclFeatures(request, superadminToken, {
        roleId: viewerRoleId,
        features: ['customer_groups.groups.view'],
        organizations: [homeOrgId, secondOrgId],
      });
      const viewerEmail = `qa-cgrp-viewer-${stamp}@test.invalid`;
      const password = 'QaValid1!Pass';
      viewerUserId = await createUserFixture(request, superadminToken, {
        email: viewerEmail,
        password,
        organizationId: homeOrgId,
        roles: [viewerRoleId],
      });

      managerRoleId = await createRoleFixture(request, superadminToken, {
        name: `QA CGRP Manager ${stamp}`,
        tenantId,
      });
      await setRoleAclFeatures(request, superadminToken, {
        roleId: managerRoleId,
        features: ['customer_groups.groups.view', 'customer_groups.groups.manage'],
        organizations: [homeOrgId, secondOrgId],
      });
      const managerEmail = `qa-cgrp-manager-${stamp}@test.invalid`;
      managerUserId = await createUserFixture(request, superadminToken, {
        email: managerEmail,
        password,
        organizationId: homeOrgId,
        roles: [managerRoleId],
      });

      const viewerToken = await getAuthToken(request, viewerEmail, password);
      const managerToken = await getAuthToken(request, managerEmail, password);

      const createResponse = await apiRequest(request, 'POST', GROUPS_PATH, {
        token: managerToken,
        data: {
          code,
          name: `QA Readable Group ${stamp}`,
          description: initialDescription,
          kind: 'b2b',
          priority: fixturePriority(stamp, 1),
          isActive: true,
        },
      });
      expect(createResponse.status(), 'manager should create customer group').toBe(201);
      groupId = expectId(
        (await readJsonSafe<{ id?: string }>(createResponse))?.id,
        'created group id',
      );

      const initialGet = await apiRequest(request, 'GET', `${GROUPS_PATH}?id=${encodeURIComponent(groupId)}`, {
        token: managerToken,
      });
      expect(initialGet.status()).toBe(200);
      const initialRow = (await readJsonSafe<{ items?: Array<{ updatedAt?: string; updated_at?: string }> }>(initialGet))
        ?.items?.[0];
      const initialUpdatedAt = expectId(
        initialRow?.updatedAt ?? initialRow?.updated_at,
        'group must return updatedAt',
      );

      // 1. Viewer API checks: tenant-wide visibility across same-tenant orgs, direct write denied, cross-tenant isolated.
      const viewerOrg2Get = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${GROUPS_PATH}?id=${encodeURIComponent(groupId)}`,
        { token: viewerToken, selectedOrgId: secondOrgId },
      );
      expect(viewerOrg2Get.status(), 'same-tenant org switch keeps tenant-wide group visible').toBe(200);
      const viewerOrg2Body = await readJsonSafe<{ items?: Array<{ id?: string; description?: string }> }>(viewerOrg2Get);
      expect(viewerOrg2Body?.items?.[0]?.id).toBe(groupId);

      const viewerDirectPut = await apiRequest(request, 'PUT', GROUPS_PATH, {
        token: viewerToken,
        data: { id: groupId, code, name: 'Hijacked by viewer' },
      });
      expect(viewerDirectPut.status(), 'viewer PUT must be denied with 403').toBe(403);

      secondTenantActor = await createSecondTenantActor(request, superadminToken, stamp);
      const crossTenantGet = await apiRequest(request, 'GET', `${GROUPS_PATH}?id=${encodeURIComponent(groupId)}`, {
        token: secondTenantActor.token,
      });
      expect(crossTenantGet.status()).toBe(200);
      const crossTenantBody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(crossTenantGet);
      expect(crossTenantBody?.items ?? [], 'cross-tenant read must return zero rows').toHaveLength(0);

      const crossTenantPut = await apiRequest(request, 'PUT', GROUPS_PATH, {
        token: secondTenantActor.token,
        data: { id: groupId, name: 'Cross-tenant hijack' },
      });
      expect(crossTenantPut.status(), 'cross-tenant PUT must return 404').toBe(404);

      // 2. Viewer browser session: readable view-only form at 1440px, 320px, and 200% zoom.
      const viewerPage = await viewerContext.newPage();
      const viewerWriteRequests: string[] = [];
      viewerPage.on('request', (req) => {
        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method()) && req.url().includes('/api/customer_groups/')) {
          viewerWriteRequests.push(`${req.method()} ${req.url()}`);
        }
      });

      const editPath = `/backend/customer-groups/${groupId}/edit`;
      await openAuthenticatedPage(viewerPage, viewerToken, editPath);

      const notice = viewerPage.getByText('This group is view-only. You do not have permission to change it.');
      await expect(notice).toBeVisible({ timeout: 20_000 });

      const descriptionBlock = viewerPage.locator('[data-crud-field-id="description"] [data-crud-readable-value]');
      await expect(descriptionBlock).toBeVisible({ timeout: 15_000 });
      await expect(descriptionBlock).toContainText(finalMarker);
      await expect(descriptionBlock).toContainText(unbrokenToken);
      await expect(descriptionBlock).toContainText('<script>window.__xss=1</script>');

      // No writable text/textarea inputs for readable fields, no Save/Delete, no blurred overlay
      await expect(viewerPage.locator('[data-crud-field-id="description"] textarea')).toHaveCount(0);
      await expect(viewerPage.locator('[data-crud-field-id="code"] input')).toHaveCount(0);
      await expect(viewerPage.locator('[data-crud-field-id="name"] input')).toHaveCount(0);
      await expect(viewerPage.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0);
      await expect(viewerPage.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0);

      // Notice appears above the form body without overlap, text preserves newlines, and text is selectable
      const layoutMetrics = await viewerPage.evaluate(() => {
        const desc = document.querySelector('[data-crud-field-id="description"] [data-crud-readable-value]') as HTMLElement | null;
        const noticeEl = document.querySelector('[data-crud-readonly-display="readable"] > :first-child') as HTMLElement | null;
        if (!desc || !noticeEl) return null;
        const descRect = desc.getBoundingClientRect();
        const noticeRect = noticeEl.getBoundingClientRect();
        const style = window.getComputedStyle(desc);
        const range = document.createRange();
        range.selectNodeContents(desc);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        const selectedText = selection?.toString() ?? '';
        selection?.removeAllRanges();
        return {
          noticeAboveForm: noticeRect.bottom <= descRect.top,
          hasOpacityOverlay: Boolean(desc.closest('.opacity-70')),
          hasInertAncestor: Boolean(desc.closest('[inert]')),
          whiteSpace: style.whiteSpace,
          userSelect: style.userSelect,
          selectedLength: selectedText.length,
          selectedHasEndMarker: selectedText.includes('Line 30:'),
          xssExecuted: Boolean((window as unknown as { __xss?: unknown }).__xss),
          horizontalOverflow1440: document.documentElement.scrollWidth > window.innerWidth + 1,
        };
      });
      expect(layoutMetrics).not.toBeNull();
      expect(layoutMetrics!.noticeAboveForm).toBe(true);
      expect(layoutMetrics!.hasOpacityOverlay).toBe(false);
      expect(layoutMetrics!.hasInertAncestor).toBe(false);
      expect(layoutMetrics!.whiteSpace).toBe('pre-wrap');
      expect(layoutMetrics!.userSelect).not.toBe('none');
      expect(layoutMetrics!.selectedLength).toBeGreaterThan(200);
      expect(layoutMetrics!.selectedHasEndMarker).toBe(true);
      expect(layoutMetrics!.xssExecuted).toBe(false);
      expect(layoutMetrics!.horizontalOverflow1440).toBe(false);

      // Final line is reachable via normal page scroll
      await descriptionBlock.scrollIntoViewIfNeeded();
      await expect(descriptionBlock).toBeInViewport();

      // Keyboard / native submit attempts produce zero write requests
      await viewerPage.keyboard.press('Enter');
      await viewerPage.keyboard.press('Control+Enter');
      await viewerPage.evaluate(() => {
        const form = document.querySelector('form');
        form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      await viewerPage.waitForTimeout(300);
      expect(viewerWriteRequests).toEqual([]);

      // Narrow mobile viewport (320px) wraps long unbroken token without horizontal page overflow
      await viewerPage.setViewportSize({ width: 320, height: 700 });
      await viewerPage.waitForTimeout(150);
      const overflow320 = await viewerPage.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
      expect(overflow320, '320px viewport must not overflow horizontally').toBe(false);

      // 200% zoom equivalent (720px CSS viewport width at deviceScaleFactor/zoom)
      await viewerPage.setViewportSize({ width: 1440, height: 900 });
      await viewerPage.evaluate(() => {
        (document.documentElement.style as unknown as { zoom?: string }).zoom = '2';
      });
      await viewerPage.waitForTimeout(150);
      const overflow200 = await viewerPage.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
      expect(overflow200, '200% zoom must not overflow horizontally').toBe(false);
      await viewerPage.evaluate(() => {
        (document.documentElement.style as unknown as { zoom?: string }).zoom = '';
      });

      // 3. Independent manager browser session edits description and saves with its own updatedAt
      const managerPage = await managerContext.newPage();
      await openAuthenticatedPage(managerPage, managerToken, editPath);

      const managerDescInput = managerPage.locator('[data-crud-field-id="description"] textarea');
      await expect(managerDescInput).toBeVisible({ timeout: 20_000 });
      await expect(managerDescInput).toBeEnabled();
      await expect(managerPage.getByRole('button', { name: 'Save', exact: true }).first()).toBeVisible();

      const updatedDescription = buildLongDescription(updatedMarker, unbrokenToken);
      await managerDescInput.fill(updatedDescription);

      const saveResponsePromise = managerPage.waitForResponse(
        (res) => res.request().method() === 'PUT' && res.url().includes(GROUPS_PATH),
      );
      await managerPage.getByRole('button', { name: 'Save', exact: true }).first().click();
      const saveResponse = await saveResponsePromise;
      expect(saveResponse.status(), 'manager update should succeed').toBe(200);

      // 4. Stale manager write with pre-edit updatedAt still triggers 409 optimistic lock conflict
      const stalePut = await apiRequest(request, 'PUT', GROUPS_PATH, {
        token: managerToken,
        data: { id: groupId, code, name: `Stale ${stamp}` },
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: initialUpdatedAt },
      });
      expect(stalePut.status(), 'stale manager PUT must fail with 409').toBe(409);
      const staleBody = await readJsonSafe<Record<string, unknown>>(stalePut);
      expect(staleBody).toMatchObject({
        error: OPTIMISTIC_LOCK_CONFLICT_ERROR,
        code: OPTIMISTIC_LOCK_CONFLICT_CODE,
        expectedUpdatedAt: new Date(initialUpdatedAt).toISOString(),
      });

      // 5. Viewer reloads and sees the updated complete description, still without write access
      await viewerPage.reload({ waitUntil: 'domcontentloaded' });
      const reloadedDescription = viewerPage.locator('[data-crud-field-id="description"] [data-crud-readable-value]');
      await expect(reloadedDescription).toContainText(updatedMarker, { timeout: 20_000 });
      await expect(viewerPage.locator('[data-crud-field-id="description"] textarea')).toHaveCount(0);
      expect(viewerWriteRequests).toEqual([]);
    } finally {
      await viewerContext.close().catch(() => undefined);
      await managerContext.close().catch(() => undefined);
      await cleanupSecondTenantActor(request, superadminToken, secondTenantActor);
      await deleteCustomerGroupIfExists(request, adminToken, groupId);
      await deleteUserIfExists(request, superadminToken, viewerUserId);
      await deleteRoleIfExists(request, superadminToken, viewerRoleId);
      await deleteUserIfExists(request, superadminToken, managerUserId);
      await deleteRoleIfExists(request, superadminToken, managerRoleId);
      await deleteOrganizationIfExists(request, superadminToken, secondOrgId);
    }
  });
});
