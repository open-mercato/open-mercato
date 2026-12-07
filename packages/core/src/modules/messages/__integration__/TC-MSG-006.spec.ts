import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { acknowledgeGlobalNotices, login } from '@open-mercato/core/helpers/integration/auth';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { composeInternalMessage, deleteMessageIfExists } from './helpers';

/**
 * TC-MSG-006: Execute Message Action And Lock State
 * Source: .ai/qa/scenarios/TC-MSG-006-execute-message-action-and-lock-state.md
 */
test.describe('TC-MSG-006: Execute Message Action And Lock State', () => {
  test('hides message actions from a view-only recipient and refuses direct execution', async ({ page, request }) => {
    test.setTimeout(120_000);
    const adminToken = await getAuthToken(request, 'admin');
    const { organizationId, tenantId } = getTokenContext(adminToken);
    const suffix = randomUUID();
    const roleName = `qa_message_viewer_${suffix}`;
    const email = `qa-message-viewer-${suffix}@example.test`;
    const password = `Qa1!${suffix}`;
    const subject = `Read-only message ${suffix}`;
    const body = 'This message can be read by the recipient.';
    const action = { id: 'open-inbox', label: 'Open QA inbox', href: '/backend/messages' };
    let roleId: string | null = null;
    let userId: string | null = null;
    let messageId: string | null = null;

    try {
      roleId = await createRoleFixture(request, adminToken, { name: roleName, tenantId });
      await setRoleAclFeatures(request, adminToken, { roleId, features: ['messages.view'] });
      userId = await createUserFixture(request, adminToken, {
        email,
        password,
        organizationId,
        roles: [roleName],
      });
      const composed = await apiRequest(request, 'POST', '/api/messages', {
        token: adminToken,
        data: {
          recipients: [{ userId, type: 'to' }],
          subject,
          body,
          sendViaEmail: false,
          actionData: { actions: [action] },
        },
      });
      expect(composed.status()).toBe(201);
      messageId = expectId((await readJsonSafe<{ id?: string }>(composed))?.id, 'created message id');
      const detailPath = `/api/messages/${messageId}`;

      const viewerToken = await getAuthToken(page.request, email, password);
      const detail = await apiRequest(page.request, 'GET', detailPath, { token: viewerToken });
      expect(detail.status()).toBe(200);
      expect(await readJsonSafe(detail)).toMatchObject({
        actionData: { actions: [expect.objectContaining({ id: action.id, label: action.label })] },
      });

      await acknowledgeGlobalNotices(page);
      const [chromeResponse] = await Promise.all([
        page.waitForResponse((response) => new URL(response.url()).pathname === '/api/auth/admin/nav'),
        page.goto(`/backend/messages/${messageId}`, { waitUntil: 'domcontentloaded' }),
      ]);
      expect(chromeResponse.ok()).toBe(true);
      await expect(page.getByRole('heading', { name: subject, exact: true })).toBeVisible();
      await expect(page.getByText(body, { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: action.label, exact: true })).toHaveCount(0);

      const executed = await apiRequest(page.request, 'POST', `${detailPath}/actions/${action.id}`, {
        token: viewerToken,
        data: {},
      });
      expect(executed.status()).toBe(403);
    } finally {
      await deleteMessageIfExists(request, adminToken, messageId);
      await deleteUserIfExists(request, adminToken, userId);
      await deleteRoleIfExists(request, adminToken, roleId);
    }
  });

  test('should execute action and disable action buttons after terminal state', async ({ page, request }) => {
    test.slow();
    test.setTimeout(120_000);

    let messageId: string | null = null;
    let adminToken: string | null = null;

    try {
      const fixture = await composeInternalMessage(request, {
        subject: `QA TC-MSG-006 ${Date.now()}`,
        recipientRole: 'admin',
        actionData: {
          actions: [
            { id: 'approve', label: 'Approve', href: '/backend/messages', isTerminal: true },
            { id: 'reject', label: 'Reject', href: '/backend/messages', isTerminal: true },
          ],
        },
      });
      messageId = fixture.messageId;
      adminToken = fixture.senderToken;

      await login(page, 'admin');
      await page.goto(`/backend/messages/${fixture.messageId}`, { waitUntil: 'domcontentloaded' });

      await expect(page.getByRole('heading', { name: 'Actions' })).toBeVisible();
      const actionResponsePromise = page.waitForResponse((response) => {
        return response.request().method() === 'POST'
          && new URL(response.url()).pathname === `/api/messages/${fixture.messageId}/actions/approve`;
      });
      const actionNavigationPromise = page
        .waitForURL(/\/backend\/messages(?:\?.*)?$/, { waitUntil: 'domcontentloaded' })
        .catch(() => undefined);

      await page.getByRole('button', { name: 'Approve' }).click();
      const actionResponse = await actionResponsePromise;
      expect(actionResponse.status(), 'approve action request succeeds').toBe(200);
      await actionNavigationPromise;

      await page.goto(`/backend/messages/${fixture.messageId}`, { waitUntil: 'domcontentloaded' });

      const actionTaken = page.getByText(/Action taken:/i).first();
      try {
        await expect(actionTaken).toBeVisible({ timeout: 10_000 });
      } catch {
        await expect(page.getByRole('button', { name: 'Approve' })).toBeDisabled();
        await expect(page.getByRole('button', { name: 'Reject' })).toBeDisabled();
      }
    } finally {
      await deleteMessageIfExists(request, adminToken, messageId);
    }
  });
});
