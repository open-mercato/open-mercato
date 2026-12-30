import { expect, test } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api';
import { decodeJwtSubject, deleteMessageIfExists } from './helpers';

/**
 * TC-API-MSG-012: CC and BCC Recipients
 * Verifies that messages composed with 'cc' and 'bcc' recipient types are
 * delivered to the respective inboxes with correct recipient type stored.
 * BCC recipients are invisible to the 'to' recipient in the recipients list.
 */
test.describe('TC-API-MSG-012: CC and BCC Recipients', () => {
  test('should deliver message to to/cc/bcc recipients with correct type stored', async ({ request }) => {
    let messageId: string | null = null;
    let adminToken: string | null = null;

    try {
      adminToken = await getAuthToken(request, 'admin');
      const employeeToken = await getAuthToken(request, 'employee');
      const superadminToken = await getAuthToken(request, 'superadmin');

      const employeeUserId = decodeJwtSubject(employeeToken);
      const superadminUserId = decodeJwtSubject(superadminToken);
      const adminUserId = decodeJwtSubject(adminToken);

      const timestamp = Date.now();
      const subject = `QA TC-API-MSG-012 ${timestamp}`;

      // Compose with to (employee), cc (superadmin), bcc (admin themselves — edge case: sender as bcc is unusual, use a 3rd role)
      // Use employee as 'to', superadmin as 'cc'
      const composeResponse = await apiRequest(request, 'POST', '/api/messages', {
        token: adminToken,
        data: {
          recipients: [
            { userId: employeeUserId, type: 'to' },
            { userId: superadminUserId, type: 'cc' },
          ],
          subject,
          body: 'CC recipient test body',
          sendViaEmail: false,
        },
      });
      expect(composeResponse.status()).toBe(201);
      const composeBody = (await composeResponse.json()) as { id?: unknown };
      expect(typeof composeBody.id).toBe('string');
      messageId = composeBody.id as string;

      // Employee ('to') must receive the message in inbox
      const employeeInboxResponse = await apiRequest(
        request,
        'GET',
        `/api/messages?folder=inbox&search=${encodeURIComponent(subject)}&pageSize=20`,
        { token: employeeToken },
      );
      expect(employeeInboxResponse.ok()).toBeTruthy();
      const employeeInboxBody = (await employeeInboxResponse.json()) as {
        items?: Array<{ id?: unknown }>;
      };
      const employeeItem = employeeInboxBody.items?.find((item) => item.id === messageId);
      expect(employeeItem).toBeTruthy();

      // Superadmin ('cc') must also receive the message in inbox
      const superadminInboxResponse = await apiRequest(
        request,
        'GET',
        `/api/messages?folder=inbox&search=${encodeURIComponent(subject)}&pageSize=20`,
        { token: superadminToken },
      );
      expect(superadminInboxResponse.ok()).toBeTruthy();
      const superadminInboxBody = (await superadminInboxResponse.json()) as {
        items?: Array<{ id?: unknown }>;
      };
      const superadminItem = superadminInboxBody.items?.find((item) => item.id === messageId);
      expect(superadminItem).toBeTruthy();

      // Verify recipient types in message detail (fetched by admin/sender)
      const detailResponse = await apiRequest(request, 'GET', `/api/messages/${messageId}`, {
        token: adminToken,
      });
      expect(detailResponse.status()).toBe(200);
      const detailBody = (await detailResponse.json()) as {
        recipients?: Array<{ userId?: unknown; type?: unknown }>;
        senderUserId?: unknown;
      };
      expect(detailBody.senderUserId).toBe(adminUserId);

      const employeeRecipient = detailBody.recipients?.find((r) => r.userId === employeeUserId);
      expect(employeeRecipient).toBeTruthy();
      expect(employeeRecipient?.type).toBe('to');

      const superadminRecipient = detailBody.recipients?.find((r) => r.userId === superadminUserId);
      expect(superadminRecipient).toBeTruthy();
      expect(superadminRecipient?.type).toBe('cc');
    } finally {
      await deleteMessageIfExists(request, adminToken, messageId);
    }
  });

  test('hides BCC recipients from to recipients in detail, list counts, forward preview, forward, and reply-all (#13961)', async ({ request }) => {
    let messageId: string | null = null;
    let forwardedMessageId: string | null = null;
    let replyMessageId: string | null = null;
    let adminToken: string | null = null;
    let employeeToken: string | null = null;

    try {
      adminToken = await getAuthToken(request, 'admin');
      employeeToken = await getAuthToken(request, 'employee');
      const superadminToken = await getAuthToken(request, 'superadmin');

      const employeeUserId = decodeJwtSubject(employeeToken);
      const superadminUserId = decodeJwtSubject(superadminToken);

      const superadminJwt = JSON.parse(
        Buffer.from(superadminToken.split('.')[1], 'base64url').toString('utf8'),
      ) as { email?: string };
      const superadminEmail = superadminJwt.email ?? 'superadmin@acme.com';
      expect(superadminEmail).toBeTruthy();

      const timestamp = Date.now();
      const subject = `QA TC-API-MSG-012 BCC ${timestamp}`;

      const composeResponse = await apiRequest(request, 'POST', '/api/messages', {
        token: adminToken,
        data: {
          recipients: [
            { userId: employeeUserId, type: 'to' },
            { userId: superadminUserId, type: 'bcc' },
          ],
          subject,
          body: 'Secret BCC integration body',
          sendViaEmail: false,
        },
      });
      expect(composeResponse.status()).toBe(201);
      const composeBody = (await composeResponse.json()) as { id?: unknown };
      expect(typeof composeBody.id).toBe('string');
      messageId = composeBody.id as string;

      // 1. BCC recipient (superadmin) receives the message in inbox
      const bccInboxResponse = await apiRequest(
        request,
        'GET',
        `/api/messages?folder=inbox&search=${encodeURIComponent(subject)}&pageSize=20`,
        { token: superadminToken },
      );
      expect(bccInboxResponse.ok()).toBeTruthy();
      const bccInboxBody = (await bccInboxResponse.json()) as {
        items?: Array<{ id?: unknown; recipientCount?: number }>;
      };
      const bccInboxItem = bccInboxBody.items?.find((item) => item.id === messageId);
      expect(bccInboxItem).toBeTruthy();
      expect(bccInboxItem?.recipientCount).toBe(2);

      // 1b. Sender (admin) still sees full recipientCount including BCC in sent folder
      const senderSentResponse = await apiRequest(
        request,
        'GET',
        `/api/messages?folder=sent&search=${encodeURIComponent(subject)}&pageSize=20`,
        { token: adminToken },
      );
      expect(senderSentResponse.ok()).toBeTruthy();
      const senderSentBody = (await senderSentResponse.json()) as {
        items?: Array<{ id?: unknown; recipientCount?: number }>;
      };
      const senderSentItem = senderSentBody.items?.find((item) => item.id === messageId);
      expect(senderSentItem).toBeTruthy();
      expect(senderSentItem?.recipientCount).toBe(2);

      // 2. 'to' recipient (employee) does not learn of BCC via recipientCount
      const toInboxResponse = await apiRequest(
        request,
        'GET',
        `/api/messages?folder=inbox&search=${encodeURIComponent(subject)}&pageSize=20`,
        { token: employeeToken },
      );
      expect(toInboxResponse.ok()).toBeTruthy();
      const toInboxBody = (await toInboxResponse.json()) as {
        items?: Array<{ id?: unknown; recipientCount?: number }>;
      };
      const toInboxItem = toInboxBody.items?.find((item) => item.id === messageId);
      expect(toInboxItem).toBeTruthy();
      expect(toInboxItem?.recipientCount).toBe(1);

      // 3. 'to' recipient (employee) does not see BCC recipient in GET /api/messages/{id}
      const employeeDetailResponse = await apiRequest(request, 'GET', `/api/messages/${messageId}?skipMarkRead=1`, {
        token: employeeToken,
      });
      expect(employeeDetailResponse.status()).toBe(200);
      const employeeDetailBody = (await employeeDetailResponse.json()) as {
        recipients?: Array<{ userId?: unknown; type?: unknown }>;
      };
      expect(employeeDetailBody.recipients?.some((r) => r.userId === employeeUserId && r.type === 'to')).toBe(true);
      expect(employeeDetailBody.recipients?.some((r) => r.userId === superadminUserId)).toBe(false);
      expect(employeeDetailBody.recipients?.some((r) => r.type === 'bcc')).toBe(false);

      // 4. Sender (admin) still sees both 'to' and 'bcc' recipients
      const senderDetailResponse = await apiRequest(request, 'GET', `/api/messages/${messageId}?skipMarkRead=1`, {
        token: adminToken,
      });
      expect(senderDetailResponse.status()).toBe(200);
      const senderDetailBody = (await senderDetailResponse.json()) as {
        recipients?: Array<{ userId?: unknown; type?: unknown }>;
      };
      expect(senderDetailBody.recipients?.some((r) => r.userId === employeeUserId && r.type === 'to')).toBe(true);
      expect(senderDetailBody.recipients?.some((r) => r.userId === superadminUserId && r.type === 'bcc')).toBe(true);

      // 5. BCC recipient (superadmin) sees 'to' and their own 'bcc' entry
      const bccDetailResponse = await apiRequest(request, 'GET', `/api/messages/${messageId}?skipMarkRead=1`, {
        token: superadminToken,
      });
      expect(bccDetailResponse.status()).toBe(200);
      const bccDetailBody = (await bccDetailResponse.json()) as {
        recipients?: Array<{ userId?: unknown; type?: unknown }>;
      };
      expect(bccDetailBody.recipients?.some((r) => r.userId === employeeUserId && r.type === 'to')).toBe(true);
      expect(bccDetailBody.recipients?.some((r) => r.userId === superadminUserId && r.type === 'bcc')).toBe(true);

      // 6. Forward preview never prints BCC recipient for 'to' recipient, sender, or BCC recipient
      for (const viewerToken of [employeeToken, adminToken, superadminToken]) {
        const previewResponse = await apiRequest(request, 'GET', `/api/messages/${messageId}/forward-preview`, {
          token: viewerToken,
        });
        expect(previewResponse.status()).toBe(200);
        const previewBody = (await previewResponse.json()) as { body?: string };
        expect(typeof previewBody.body).toBe('string');
        expect(previewBody.body).not.toContain(superadminUserId);
        if (superadminEmail) {
          expect(previewBody.body).not.toContain(superadminEmail);
        }
      }

      // 7. Forwarding the message excludes BCC recipient from the forwarded body
      const forwardResponse = await apiRequest(request, 'POST', `/api/messages/${messageId}/forward`, {
        token: employeeToken,
        data: {
          recipients: [{ userId: employeeUserId, type: 'to' }],
          sendViaEmail: false,
        },
      });
      expect(forwardResponse.status()).toBe(201);
      const forwardBody = (await forwardResponse.json()) as { id?: unknown };
      forwardedMessageId = typeof forwardBody.id === 'string' ? forwardBody.id : null;
      expect(forwardedMessageId).toBeTruthy();

      const forwardedDetailResponse = await apiRequest(
        request,
        'GET',
        `/api/messages/${forwardedMessageId}?skipMarkRead=1`,
        { token: employeeToken },
      );
      expect(forwardedDetailResponse.status()).toBe(200);
      const forwardedDetailBody = (await forwardedDetailResponse.json()) as { body?: string };
      expect(forwardedDetailBody.body).not.toContain(superadminUserId);
      if (superadminEmail) {
        expect(forwardedDetailBody.body).not.toContain(superadminEmail);
      }

      // 8. Reply All by 'to' recipient does not include the BCC recipient
      const replyAllResponse = await apiRequest(request, 'POST', `/api/messages/${messageId}/reply`, {
        token: employeeToken,
        data: {
          body: 'Replying to all visible participants',
          replyAll: true,
          sendViaEmail: false,
        },
      });
      expect(replyAllResponse.status()).toBe(201);
      const replyAllBody = (await replyAllResponse.json()) as { id?: unknown };
      replyMessageId = typeof replyAllBody.id === 'string' ? replyAllBody.id : null;
      expect(replyMessageId).toBeTruthy();

      const replyDetailResponse = await apiRequest(
        request,
        'GET',
        `/api/messages/${replyMessageId}?skipMarkRead=1`,
        { token: employeeToken },
      );
      expect(replyDetailResponse.status()).toBe(200);
      const replyDetailBody = (await replyDetailResponse.json()) as {
        recipients?: Array<{ userId?: unknown }>;
      };
      expect(replyDetailBody.recipients?.some((r) => r.userId === superadminUserId)).toBe(false);
    } finally {
      await deleteMessageIfExists(request, employeeToken, replyMessageId);
      await deleteMessageIfExists(request, employeeToken, forwardedMessageId);
      await deleteMessageIfExists(request, adminToken, messageId);
    }
  });
});
