import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures';
import { decodeJwtSubject, deleteMessageIfExists } from './helpers';

// A registered command id that no message/object type declares as an action,
// standing in for a composer-controlled confused-deputy attempt.
const UNDECLARED_COMMAND_ID = 'auth.users.delete';

type ComposeResponseBody = { id?: unknown };
type MessageDetailBody = {
  actionTaken?: unknown;
  actionData?: { actions?: Array<{ id?: unknown }> } | null;
};
type ActionResultBody = { ok?: unknown; error?: unknown; result?: { confirmed?: unknown } };

async function composeMessage(
  request: APIRequestContext,
  token: string,
  data: Record<string, unknown>,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/messages', { token, data });
  expect(response.status()).toBe(201);
  const body = (await response.json()) as ComposeResponseBody;
  expect(typeof body.id).toBe('string');
  return body.id as string;
}

/**
 * TC-MSG-016: Message Action CommandId Allowlist & Provenance Guard
 * Source: GitHub issues #3670 / #3488 / #13916
 *
 * Locks in the confused-deputy guard end-to-end: composer-supplied `commandId`
 * is refused at HTTP compose time (400), pre-existing stored rows carrying a
 * composer-supplied `commandId` are refused with 403 before any terminal claim
 * is reserved and omitted from detail actions, while a legitimately declared
 * `type_default` action (`messages.confirmations.confirm`) still executes.
 */
test.describe('TC-MSG-016: Message Action CommandId Allowlist Guard', () => {
  test('should refuse composer commandId at compose (400) and stored click time (403) while still running a declared type action', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin');
    const adminUserId = decodeJwtSubject(adminToken);
    const scope = getTokenScope(adminToken);
    const timestamp = Date.now();

    let storedMaliciousMessageId: string | null = null;
    let confirmationMessageId: string | null = null;

    try {
      // HTTP compose refuses any composer-supplied commandId (#13916).
      const composeRefusal = await apiRequest(request, 'POST', '/api/messages', {
        token: adminToken,
        data: {
          type: 'default',
          recipients: [{ userId: adminUserId, type: 'to' }],
          subject: `QA TC-MSG-016 malicious ${timestamp}`,
          body: 'Composer-controlled action carrying an undeclared command id',
          sendViaEmail: false,
          actionData: {
            actions: [
              {
                id: 'acknowledge',
                label: 'Acknowledge',
                commandId: UNDECLARED_COMMAND_ID,
                isTerminal: true,
              },
            ],
          },
        },
      });
      expect(composeRefusal.status()).toBe(400);

      // Seed a pre-existing stored message to verify click-time enforcement as well.
      storedMaliciousMessageId = randomUUID();
      await withClient(async (client) => {
        await client.query(
          `insert into messages (id, type, visibility, thread_id, sender_user_id, subject, body, body_format, priority, status, is_draft, sent_at, action_data, send_via_email, tenant_id, organization_id, created_at, updated_at)
           values ($1, 'default', 'internal', $1, $2, $3, 'Stored malicious action', 'text', 'normal', 'sent', false, now(), $4::jsonb, false, $5, $6, now(), now())`,
          [
            storedMaliciousMessageId,
            adminUserId,
            `QA TC-MSG-016 stored malicious ${timestamp}`,
            JSON.stringify({
              actions: [
                {
                  id: 'acknowledge',
                  label: 'Acknowledge',
                  commandId: UNDECLARED_COMMAND_ID,
                  isTerminal: true,
                },
              ],
            }),
            scope.tenantId,
            scope.organizationId,
          ],
        );
        await client.query(
          `insert into message_recipients (id, message_id, recipient_user_id, recipient_type, status, created_at)
           values ($1, $2, $3, 'to', 'unread', now())`,
          [randomUUID(), storedMaliciousMessageId, adminUserId],
        );
      });

      confirmationMessageId = await composeMessage(request, adminToken, {
        type: 'messages.confirmation',
        recipients: [{ userId: adminUserId, type: 'to' }],
        subject: `QA TC-MSG-016 confirmation ${timestamp}`,
        body: 'Confirmation message relying on the allowlisted default action',
        sendViaEmail: false,
      });

      // Guard (click time): the stored composer-supplied command id is refused with 403.
      const guardResponse = await apiRequest(
        request,
        'POST',
        `/api/messages/${storedMaliciousMessageId}/actions/acknowledge`,
        { token: adminToken, data: {} },
      );
      expect(guardResponse.status()).toBe(403);
      const guardBody = (await guardResponse.json()) as ActionResultBody;
      expect(guardBody.error).toBe('Action command is not allowed');

      // The guard runs before the terminal claim, so the message is unmutated
      // and the disallowed command action is omitted from detail output.
      const detailResponse = await apiRequest(
        request,
        'GET',
        `/api/messages/${storedMaliciousMessageId}`,
        { token: adminToken },
      );
      expect(detailResponse.status()).toBe(200);
      const detailBody = (await detailResponse.json()) as MessageDetailBody;
      expect(detailBody.actionTaken).toBeNull();
      expect(detailBody.actionData).toBeNull();

      // No regression: the allowlisted confirmation action still executes.
      const confirmResponse = await apiRequest(
        request,
        'POST',
        `/api/messages/${confirmationMessageId}/actions/confirmation`,
        { token: adminToken, data: { confirmed: true } },
      );
      expect(confirmResponse.status()).toBe(200);
      const confirmBody = (await confirmResponse.json()) as ActionResultBody;
      expect(confirmBody.ok).toBe(true);
      expect(confirmBody.result?.confirmed).toBe(true);
    } finally {
      if (storedMaliciousMessageId) {
        await withClient(async (client) => {
          await client.query('delete from message_recipients where message_id = $1', [storedMaliciousMessageId]);
          await client.query('delete from messages where id = $1', [storedMaliciousMessageId]);
        });
      }
      await deleteMessageIfExists(request, adminToken, confirmationMessageId);
    }
  });
});
