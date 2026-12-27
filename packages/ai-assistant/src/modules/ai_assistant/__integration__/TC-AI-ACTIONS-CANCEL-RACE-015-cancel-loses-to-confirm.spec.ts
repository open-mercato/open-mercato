import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  createProductFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures';
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import {
  seedPendingActionInDb,
  deletePendingActionInDb,
  readPendingActionStateInDb,
  readCatalogProductTitleInDb,
  readProductApprovalSnapshot,
} from './helpers/aiAssistantFixtures';
import { openPlaygroundApproval } from './helpers/playgroundApproval';
import { readJsonSafe as readJsonText } from '@open-mercato/shared/lib/http/readJsonSafe';

export const integrationMeta = { dependsOnModules: ['catalog'] };

/**
 * TC-AI-ACTIONS-CANCEL-RACE-015 — Cancel losing a row-lock race to Confirm
 * returns 409 `invalid_status` (never 500 `cancel_internal_error`), and Confirm
 * losing a row-lock race to TTL expiry surfaces the server's localized
 * already-resolved message on the approval card UI (#8875).
 */

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000';
const AGENT_ID = 'catalog.merchandising_assistant';
const TOOL_NAME = 'catalog.update_product';
const ACTIONS_PATH = '/api/ai_assistant/ai/actions';

function resolveDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const appRoot = process.env.OM_TEST_APP_ROOT?.trim()
    ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
    : path.resolve(process.cwd(), 'apps/mercato');
  for (const candidate of [
    path.resolve(appRoot, '.env'),
    path.resolve(process.cwd(), 'apps/mercato/.env'),
    path.resolve(process.cwd(), '.env'),
  ]) {
    try {
      const match = readFileSync(candidate, 'utf-8').match(/^DATABASE_URL=(.+)$/m);
      if (match?.[1]) return match[1].trim();
    } catch {
      continue;
    }
  }
  throw new Error('[internal] DATABASE_URL is not configured for cancel-race integration spec');
}

async function lockPendingActionRow(id: string): Promise<{
  backendPid: number;
  commitAndFlip: (status?: 'expired' | 'cancelled' | 'confirmed') => Promise<void>;
  release: () => Promise<void>;
}> {
  const client = new Client({ connectionString: resolveDatabaseUrl() });
  await client.connect();
  let closed = false;
  const pidResult = await client.query<{ pid: number }>('select pg_backend_pid() as pid');
  const backendPid = pidResult.rows[0].pid;
  await client.query('begin');
  const locked = await client.query('select id from ai_pending_actions where id = $1 for update', [id]);
  if (locked.rowCount !== 1) {
    await client.query('rollback');
    await client.end();
    throw new Error(`[internal] Failed to lock pending action ${id}`);
  }
  return {
    backendPid,
    async commitAndFlip(status) {
      if (closed) return;
      closed = true;
      try {
        if (status) {
          await client.query(
            'update ai_pending_actions set status = $2, resolved_at = now() where id = $1',
            [id, status],
          );
        }
        await client.query('commit');
      } finally {
        await client.end();
      }
    },
    async release() {
      if (closed) return;
      closed = true;
      try {
        await client.query('rollback');
      } finally {
        await client.end();
      }
    },
  };
}

async function waitForBlockedQueries(
  lockerPid: number,
  minCount: number,
  actionId: string,
): Promise<void> {
  const client = new Client({ connectionString: resolveDatabaseUrl() });
  await client.connect();
  try {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      // PostgreSQL FOR UPDATE queues waiter #1 on the holder's transactionid lock
      // and waiter #2 on waiter #1's tuple lock, so walk pg_blocking_pids recursively.
      const result = await client.query<{ count: string }>(
        `with recursive blocked(pid) as (
           select pid
             from pg_stat_activity
            where wait_event_type = 'Lock'
              and $1 = any(pg_blocking_pids(pid))
           union
           select a.pid
             from pg_stat_activity a
             join blocked b on b.pid = any(pg_blocking_pids(a.pid))
            where a.wait_event_type = 'Lock'
         )
         select count(*)::text as count from blocked`,
        [lockerPid],
      );
      if (Number(result.rows[0]?.count ?? 0) >= minCount) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`[internal] Timed out waiting for ${minCount} lock waiters on pending action ${actionId}`);
  } finally {
    await client.end();
  }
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

test.describe('TC-AI-ACTIONS-CANCEL-RACE-015: approval card race outcomes (#8875)', () => {
  test('cancel that loses a row-lock race to confirm answers 409 invalid_status without leaking state-machine internals', async ({
    request,
  }) => {
    const token = await getAuthToken(request, 'admin');
    const { tenantId, organizationId, userId } = getTokenScope(token);
    const stamp = randomUUID().slice(0, 8);
    const originalTitle = `IT cancel race before ${stamp}`;
    const proposedTitle = `IT cancel race after ${stamp}`;
    const productId = await createProductFixture(request, token, {
      title: originalTitle,
      sku: `IT-CR-${stamp}`,
    });
    let pendingActionId: string | null = null;
    let locker: Awaited<ReturnType<typeof lockPendingActionRow>> | null = null;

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

      locker = await lockPendingActionRow(row.id);

      const confirmPromise = apiRequest(request, 'POST', `${ACTIONS_PATH}/${row.id}/confirm`, {
        token,
        data: {},
      });
      await waitForBlockedQueries(locker.backendPid, 1, row.id);

      const cancelPromise = apiRequest(request, 'POST', `${ACTIONS_PATH}/${row.id}/cancel`, {
        token,
        data: {},
      });
      await waitForBlockedQueries(locker.backendPid, 2, row.id);

      await locker.release();
      locker = null;

      const [confirmResponse, cancelResponse] = await Promise.all([confirmPromise, cancelPromise]);
      const confirmBody = await readJsonSafe<{ ok?: boolean; pendingAction?: { status: string } }>(confirmResponse);
      const cancelBody = await readJsonSafe<{ code?: string; error?: string; pendingAction?: { status: string } }>(cancelResponse);

      expect(confirmResponse.status()).toBe(200);
      expect(confirmBody).toMatchObject({ ok: true, pendingAction: { status: 'confirmed' } });
      expect(cancelResponse.status()).toBe(409);
      expect(cancelBody?.code).toBe('invalid_status');
      expect(cancelBody?.error).not.toContain('Illegal AiPendingAction');
      expect(['confirmed', 'executing']).toContain(cancelBody?.pendingAction?.status);
      expect((await readPendingActionStateInDb(row.id))?.status).toBe('confirmed');
      expect(await readCatalogProductTitleInDb(productId)).toBe(proposedTitle);
    } finally {
      await locker?.release();
      if (pendingActionId) await deletePendingActionInDb(pendingActionId);
      await deleteCatalogProductIfExists(request, token, productId);
    }
  });

  test('confirm that loses a row-lock race to expiry displays the localized already-resolved message (pl)', async ({
    page,
    request,
  }, testInfo) => {
    test.slow();
    const token = await getAuthToken(request, 'admin');
    const { tenantId, organizationId, userId } = getTokenScope(token);
    const stamp = randomUUID().slice(0, 8);
    const originalTitle = `IT expired claim before ${stamp}`;
    const proposedTitle = `IT expired claim after ${stamp}`;
    const productId = await createProductFixture(request, token, {
      title: originalTitle,
      sku: `IT-EXP-${stamp}`,
    });
    let pendingActionId: string | null = null;
    let locker: Awaited<ReturnType<typeof lockPendingActionRow>> | null = null;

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

      await loginWithToken(page, token, 'pl');
      await openPlaygroundApproval(page, { id: row.id, agentId: AGENT_ID, toolName: TOOL_NAME });
      const confirmButton = page.locator('[data-ai-mutation-preview-confirm]');
      await expect(confirmButton).toBeVisible({ timeout: 15_000 });

      locker = await lockPendingActionRow(row.id);

      const confirmResponsePromise = page.waitForResponse(
        (res) =>
          res.request().method() === 'POST' &&
          new URL(res.url()).pathname === `${ACTIONS_PATH}/${row.id}/confirm`,
      );
      await confirmButton.click();
      await waitForBlockedQueries(locker.backendPid, 1, row.id);
      await locker.commitAndFlip('expired');
      locker = null;

      const confirmResponse = await confirmResponsePromise;
      expect(confirmResponse.status()).toBe(200);
<<<<<<< HEAD
      const confirmBody = JSON.parse(await confirmResponse.text()) as {
        ok?: boolean;
        pendingAction?: { status: string };
        mutationResult?: { error?: { code?: string; message?: string } };
      };
=======
      const confirmBody = await readJsonText<{
        ok?: boolean;
        pendingAction?: { status: string };
        mutationResult?: { error?: { code?: string; message?: string } };
      }>(await confirmResponse.text());
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
      expect(confirmBody?.ok).toBe(false);
      expect(confirmBody?.pendingAction?.status).toBe('expired');
      expect(confirmBody?.mutationResult?.error?.code).toBe('invalid_status');
      const expectedMessage = 'Ta akcja została już potwierdzona, anulowana lub wykonana.';
      expect(confirmBody?.mutationResult?.error?.message).toBe(expectedMessage);

      const resolvedCard = page.locator('[data-ai-mutation-result="already-resolved"]');
      await expect(resolvedCard).toBeVisible({ timeout: 15_000 });
      await expect(resolvedCard).toContainText('Akcja została już rozstrzygnięta');
      await expect(resolvedCard).toContainText(expectedMessage);
      await expect(page.locator('[data-ai-mutation-result-fix]')).toHaveCount(0);
      await expect(page.locator('[data-ai-mutation-result="failure"]')).toHaveCount(0);
      await page.screenshot({
        path: testInfo.outputPath('lost-claim-expired-pl.png'),
        fullPage: true,
      });

      expect((await readPendingActionStateInDb(row.id))?.status).toBe('expired');
      expect(await readCatalogProductTitleInDb(productId)).toBe(originalTitle);
    } finally {
      await locker?.release();
      if (pendingActionId) await deletePendingActionInDb(pendingActionId);
      await deleteCatalogProductIfExists(request, token, productId);
    }
  });
});
