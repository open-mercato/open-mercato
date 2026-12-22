import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { decodeJwtSubject, deleteMessageIfExists } from './helpers';

/**
 * TC-API-MSG-2061: hasActions inbox filter includes actionable attached objects,
 * defaultActions message types, and direct actionData (#2061).
 */
test.describe('TC-API-MSG-2061: messages hasActions filter', () => {
  test('matches actionable objects, defaultActions, and actionData while excluding non-actionable and cross-scope rows', async ({ request }) => {
    let adminToken: string | null = null;
    const createdMessageIds: string[] = [];
    const foreignMessageIds: string[] = [];
    const prefix = `QA TC-API-MSG-2061 ${Date.now()}`;
    const startedAt = new Date(Date.now() - 1000).toISOString();

    try {
      adminToken = await getAuthToken(request, 'admin');
      const adminUserId = decodeJwtSubject(adminToken);

      const createMessage = async (opts: {
        suffix: string;
        type?: string;
        actionData?: { actions: Array<{ id: string; label: string; href?: string; isTerminal?: boolean }> };
      }): Promise<string> => {
        const res = await apiRequest(request, 'POST', '/api/messages', {
          token: adminToken!,
          data: {
            type: opts.type ?? 'default',
            recipients: [{ userId: adminUserId, type: 'to' }],
            subject: `${prefix} ${opts.suffix}`,
            body: `Body for ${opts.suffix}`,
            sendViaEmail: false,
            ...(opts.actionData ? { actionData: opts.actionData } : {}),
          },
        });
        expect(res.status()).toBe(201);
        const body = (await res.json()) as { id: string };
        createdMessageIds.push(body.id);
        return body.id;
      };

      const actionableObjectMessageId = await createMessage({ suffix: 'actionable-object' });
      const defaultActionsMessageId = await createMessage({ suffix: 'default-actions', type: 'messages.confirmation' });
      const directActionDataMessageId = await createMessage({
        suffix: 'direct-action-data',
        actionData: {
          actions: [{ id: 'ack', label: 'Acknowledge', href: '/backend/messages', isTerminal: true }],
        },
      });
      const nonActionableObjectMessageId = await createMessage({ suffix: 'non-actionable-object' });
      const missingActionTypeMessageId = await createMessage({ suffix: 'missing-action-type' });
      const blankActionTypeMessageId = await createMessage({ suffix: 'blank-action-type' });
      const plainMessageId = await createMessage({ suffix: 'plain' });

      const crossTenantMessageId = randomUUID();
      const crossTenantId = randomUUID();
      const crossOrgMessageId = randomUUID();
      const crossOrgId = randomUUID();
      foreignMessageIds.push(crossTenantMessageId, crossOrgMessageId);

      const attachObject = async (messageId: string, actionRequired: boolean, actionType: string | null) => {
        await withClient(async (client) => {
          await client.query(
            `insert into message_objects (
               id, message_id, entity_module, entity_type, entity_id, action_required, action_type, created_at
             ) values ($1, $2, 'staff', 'leave_request', $3, $4, $5, now())`,
            [randomUUID(), messageId, randomUUID(), actionRequired, actionType],
          );
        });
      };

      await attachObject(actionableObjectMessageId, true, 'approve');
      await attachObject(nonActionableObjectMessageId, false, 'approve');
      await attachObject(missingActionTypeMessageId, true, null);
      await attachObject(blankActionTypeMessageId, true, '');

      await withClient(async (client) => {
        const scopeRow = await client.query<{ tenant_id: string }>(
          'select tenant_id from messages where id = $1',
          [actionableObjectMessageId],
        );
        const currentTenantId = scopeRow.rows[0]?.tenant_id;
        expect(currentTenantId).toBeTruthy();

        const foreignRows: Array<{ id: string; tenantId: string; organizationId: string | null; suffix: string }> = [
          { id: crossTenantMessageId, tenantId: crossTenantId, organizationId: null, suffix: 'cross-tenant' },
          { id: crossOrgMessageId, tenantId: currentTenantId, organizationId: crossOrgId, suffix: 'cross-org' },
        ];
        for (const row of foreignRows) {
          await client.query(
            `insert into messages (
               id, type, sender_user_id, subject, body, body_format, priority, status, is_draft,
               sent_at, tenant_id, organization_id, created_at, updated_at
             ) values ($1, 'default', $2, $3, 'Foreign body', 'text', 'normal', 'sent', false, now(), $4, $5, now(), now())`,
            [row.id, adminUserId, `${prefix} ${row.suffix}`, row.tenantId, row.organizationId],
          );
          await client.query(
            `insert into message_recipients (
               id, message_id, recipient_user_id, recipient_type, status, created_at
             ) values ($1, $2, $3, 'to', 'unread', now())`,
            [randomUUID(), row.id, adminUserId],
          );
          await client.query(
            `insert into message_objects (
               id, message_id, entity_module, entity_type, entity_id, action_required, action_type, created_at
             ) values ($1, $2, 'staff', 'leave_request', $3, true, 'approve', now())`,
            [randomUUID(), row.id, randomUUID()],
          );
        }
      });

      const listWithFilter = async (hasActions: 'true' | 'false') => {
        const res = await apiRequest(
          request,
          'GET',
          `/api/messages?folder=inbox&pageSize=100&since=${encodeURIComponent(startedAt)}&hasActions=${hasActions}`,
          { token: adminToken! },
        );
        expect(res.status()).toBe(200);
        const body = (await res.json()) as { items: Array<{ id: string; hasActions: boolean }> };
        const trackedIds = [...createdMessageIds, ...foreignMessageIds];
        return body.items.filter((item) => trackedIds.includes(item.id));
      };

      const trueItems = await listWithFilter('true');
      const trueIds = trueItems.map((item) => item.id).sort();
      expect(trueIds).toEqual(
        [actionableObjectMessageId, defaultActionsMessageId, directActionDataMessageId].sort(),
      );
      expect(trueIds).not.toContain(crossTenantMessageId);
      expect(trueIds).not.toContain(crossOrgMessageId);
      for (const item of trueItems) {
        expect(item.hasActions).toBe(true);
      }

      const falseItems = await listWithFilter('false');
      const falseIds = falseItems.map((item) => item.id).sort();
      expect(falseIds).toEqual(
        [nonActionableObjectMessageId, missingActionTypeMessageId, blankActionTypeMessageId, plainMessageId].sort(),
      );
      expect(falseIds).not.toContain(crossTenantMessageId);
      expect(falseIds).not.toContain(crossOrgMessageId);
      for (const item of falseItems) {
        expect(item.hasActions).toBe(false);
      }
    } finally {
      for (const id of createdMessageIds) {
        await deleteMessageIfExists(request, adminToken, id).catch(() => {});
      }
      await withClient(async (client) => {
        const allIds = [...createdMessageIds, ...foreignMessageIds];
        const rows = await client.query<{ id: string }>(
          'select id from messages where subject like $1',
          [`${prefix}%`],
        );
        for (const row of rows.rows) {
          if (!allIds.includes(row.id)) allIds.push(row.id);
        }
        if (allIds.length > 0) {
          await client.query('delete from message_objects where message_id = any($1::uuid[])', [allIds]);
          await client.query('delete from message_recipients where message_id = any($1::uuid[])', [allIds]);
          await client.query('delete from messages where id = any($1::uuid[])', [allIds]);
        }
      }).catch(() => {});
    }
  });
});
