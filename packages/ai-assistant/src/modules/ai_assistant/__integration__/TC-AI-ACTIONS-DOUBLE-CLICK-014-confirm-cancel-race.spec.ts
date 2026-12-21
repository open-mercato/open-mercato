import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  createProductFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures';
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  seedPendingActionInDb,
  deletePendingActionInDb,
  readPendingActionStateInDb,
  readCatalogProductTitleInDb,
  readProductApprovalSnapshot,
} from './helpers/aiAssistantFixtures';

export const integrationMeta = { dependsOnModules: ['catalog'] };

/**
 * TC-AI-ACTIONS-DOUBLE-CLICK-014 — double-clicking Confirm on a mutation
 * approval card must never send a stray cancel request or cancel the proposal
 * (#8860).
 *
 * Seeds a real pending `catalog.update_product` row via SQL, mounts it in the
 * AI playground (`?uiPart=mutation-preview-card&pendingActionId=<id>`), and
 * holds the real `POST .../confirm` request in flight with a deterministic gate
 * inside `page.route` before forwarding it with `route.continue()`.
 */

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000';
const PLAYGROUND = '/backend/config/ai-assistant/playground';
const AGENT_ID = 'catalog.merchandising_assistant';
const TOOL_NAME = 'catalog.update_product';

function actionPath(id: string, operation: 'confirm' | 'cancel'): string {
  return `/api/ai_assistant/ai/actions/${id}/${operation}`;
}

async function loginWithToken(page: Page, token: string, locale: 'en' | 'pl'): Promise<void> {
  const scope = getTokenScope(token);
  await page.context().addCookies([
    { name: 'auth_token', value: token, url: BASE_URL, sameSite: 'Lax' },
    { name: 'om_selected_tenant', value: scope.tenantId, url: BASE_URL, sameSite: 'Lax' },
    { name: 'om_selected_org', value: scope.organizationId, url: BASE_URL, sameSite: 'Lax' },
    { name: 'locale', value: locale, url: BASE_URL },
    { name: 'om_demo_notice_ack', value: 'ack', url: BASE_URL },
    { name: 'om_cookie_notice_ack', value: 'ack', url: BASE_URL },
    { name: 'om_feedback_suppress', value: '1', url: BASE_URL },
  ]);
  await page.route('**/api/ai_assistant/ai/agents', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        agents: [
          {
            id: AGENT_ID,
            moduleId: 'catalog',
            label: 'Merchandising assistant',
            description: 'Proposes catalog product changes.',
            executionMode: 'chat',
            mutationPolicy: 'confirm-required',
            allowedTools: [TOOL_NAME],
            requiredFeatures: ['catalog.products.view'],
            acceptedMediaTypes: [],
            hasOutputSchema: false,
          },
        ],
        total: 1,
      }),
    });
  });
}

async function openCard(page: Page, uiPart: string, pendingActionId: string): Promise<void> {
  await page.goto(`${PLAYGROUND}?uiPart=${uiPart}&pendingActionId=${pendingActionId}`, {
    waitUntil: 'domcontentloaded',
  });
  await expect(page.locator('[data-ai-playground]')).toBeVisible({ timeout: 60_000 });
}

test.describe('TC-AI-ACTIONS-DOUBLE-CLICK-014: Confirm double-click does not cancel proposal (#8860)', () => {
  for (const scenario of [
    {
      locale: 'en' as const,
      confirmLabel: 'Confirm',
      cancelLabel: 'Cancel',
      applyingHeading: 'Applying action...',
      appliedHeading: 'Action applied',
    },
    {
      locale: 'pl' as const,
      confirmLabel: 'Potwierdź',
      cancelLabel: 'Anuluj',
      applyingHeading: 'Wykonywanie akcji...',
      appliedHeading: 'Akcja zastosowana',
    },
  ]) {
    test(`double-clicking ${scenario.confirmLabel} (${scenario.locale}) sends one confirm and zero cancels`, async ({
      page,
      request,
    }, testInfo) => {
      test.slow();
      const token = await getAuthToken(request, 'admin');
      const { tenantId, organizationId, userId } = getTokenScope(token);
      const stamp = randomUUID().slice(0, 8);
      const originalTitle = `IT double click ${scenario.locale} ${stamp}`;
      const proposedTitle = `IT confirmed ${scenario.locale} ${stamp}`;
      const productId = await createProductFixture(request, token, {
        title: originalTitle,
        sku: `IT-DBL-${scenario.locale.toUpperCase()}-${stamp}`,
      });
      let pendingActionId: string | null = null;
      let releaseConfirm: (() => void) | null = null;

      try {
        const snapshot = await readProductApprovalSnapshot(productId, tenantId, organizationId);
        const row = await seedPendingActionInDb({
          tenantId,
          organizationId,
          createdByUserId: userId,
          agentId: AGENT_ID,
          toolName: TOOL_NAME,
          targetRecordId: productId,
          recordVersion: snapshot.recordVersion,
          normalizedInput: { productId, title: proposedTitle },
          fieldDiff: [{ field: 'title', before: originalTitle, after: proposedTitle }],
        });
        pendingActionId = row.id;

        const confirmRequests: string[] = [];
        const cancelRequests: string[] = [];
        let markConfirmStarted!: () => void;
        const confirmStarted = new Promise<void>((resolve) => {
          markConfirmStarted = resolve;
        });
        const confirmGate = new Promise<void>((resolve) => {
          releaseConfirm = resolve;
        });

        await loginWithToken(page, token, scenario.locale);
        await page.route(`**${actionPath(row.id, 'confirm')}`, async (route) => {
          if (route.request().method() !== 'POST') {
            await route.continue();
            return;
          }
          confirmRequests.push(route.request().url());
          if (confirmRequests.length === 1) {
            markConfirmStarted();
            await confirmGate;
          }
          await route.continue();
        });
        page.on('request', (req) => {
          if (
            req.method() === 'POST' &&
            new URL(req.url()).pathname === actionPath(row.id, 'cancel')
          ) {
            cancelRequests.push(req.url());
          }
        });

        await openCard(page, 'mutation-preview-card', row.id);
        const confirmButton = page.locator('[data-ai-mutation-preview-confirm]');
        await expect(confirmButton).toBeVisible({ timeout: 15_000 });
        await expect(confirmButton).toHaveText(scenario.confirmLabel);

        const confirmResponsePromise = page.waitForResponse(
          (res) =>
            res.request().method() === 'POST' &&
            new URL(res.url()).pathname === actionPath(row.id, 'confirm'),
        );

        await confirmButton.dblclick();
        await confirmStarted;

        const confirmationCard = page.locator('[data-ai-confirmation-card]');
        await expect(confirmationCard).toBeVisible({ timeout: 15_000 });
        await expect(confirmationCard).toContainText(scenario.applyingHeading);
        const cancelButton = page.locator('[data-ai-confirmation-cancel]');
        await expect(cancelButton).toBeVisible();
        await expect(cancelButton).toHaveText(scenario.cancelLabel);
        await expect(cancelButton).toBeDisabled();
        await page.screenshot({
          path: testInfo.outputPath(`confirming-cancel-disabled-${scenario.locale}.png`),
          fullPage: true,
        });

        // Simulate a slower second click (detail=1), a carried-over double-click (detail=2),
        // and pressing Escape while confirm is still in flight.
        await cancelButton.dispatchEvent('click', { detail: 1 });
        await cancelButton.dispatchEvent('click', { detail: 2 });
        await confirmationCard.focus();
        await page.keyboard.press('Escape');

        expect(confirmRequests).toHaveLength(1);
        expect(cancelRequests).toEqual([]);

        releaseConfirm?.();
        releaseConfirm = null;

        const confirmResponse = await confirmResponsePromise;
        expect(confirmResponse.status()).toBe(200);

        const resultCard = page.locator('[data-ai-mutation-result="success"]');
        await expect(resultCard).toBeVisible({ timeout: 15_000 });
        await expect(resultCard).toContainText(scenario.appliedHeading);
        await page.screenshot({
          path: testInfo.outputPath(`confirmed-result-${scenario.locale}.png`),
          fullPage: true,
        });

        expect(confirmRequests).toHaveLength(1);
        expect(cancelRequests).toEqual([]);
        expect((await readPendingActionStateInDb(row.id))?.status).toBe('confirmed');
        expect(await readCatalogProductTitleInDb(productId)).toBe(proposedTitle);
      } finally {
        releaseConfirm?.();
        if (pendingActionId) await deletePendingActionInDb(pendingActionId);
        await deleteCatalogProductIfExists(request, token, productId);
      }
    });
  }

  test('standalone confirmation card keeps deliberate single-click Cancel working', async ({
    page,
    request,
  }) => {
    const token = await getAuthToken(request, 'admin');
    const { tenantId, organizationId, userId } = getTokenScope(token);
    const stamp = randomUUID().slice(0, 8);
    const originalTitle = `IT standalone cancel ${stamp}`;
    const productId = await createProductFixture(request, token, {
      title: originalTitle,
      sku: `IT-SC-${stamp}`,
    });
    let pendingActionId: string | null = null;
    try {
      const snapshot = await readProductApprovalSnapshot(productId, tenantId, organizationId);
      const row = await seedPendingActionInDb({
        tenantId,
        organizationId,
        createdByUserId: userId,
        agentId: AGENT_ID,
        toolName: TOOL_NAME,
        targetRecordId: productId,
        recordVersion: snapshot.recordVersion,
        normalizedInput: { productId, title: `IT never applied ${stamp}` },
        fieldDiff: [{ field: 'title', before: originalTitle, after: `IT never applied ${stamp}` }],
      });
      pendingActionId = row.id;

      await loginWithToken(page, token, 'en');
      await openCard(page, 'confirmation-card', row.id);

      const cancelButton = page.locator('[data-ai-confirmation-cancel]');
      await expect(cancelButton).toBeVisible({ timeout: 15_000 });
      await expect(cancelButton).toBeEnabled();

      const cancelResponsePromise = page.waitForResponse(
        (res) =>
          res.request().method() === 'POST' &&
          new URL(res.url()).pathname === actionPath(row.id, 'cancel'),
      );
      await cancelButton.click();
      expect((await cancelResponsePromise).status()).toBe(200);
      await expect(page.locator('[data-ai-mutation-result="cancelled"]')).toBeVisible({
        timeout: 15_000,
      });
      expect((await readPendingActionStateInDb(row.id))?.status).toBe('cancelled');
      expect(await readCatalogProductTitleInDb(productId)).toBe(originalTitle);
    } finally {
      if (pendingActionId) await deletePendingActionInDb(pendingActionId);
      await deleteCatalogProductIfExists(request, token, productId);
    }
  });
});
