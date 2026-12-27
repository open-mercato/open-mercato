import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

type AuditActionRow = {
  id: string
  commandId: string
  undoToken: string | null
  executionState: string
}

/**
 * TC-API-MSG-7347: Reversible terminal message actions remain undoable
 * Source: https://github.com/open-mercato/open-mercato/issues/7347
 *
 * Ensures the fix that blocks undoing irreversible terminal actions preserves
 * audit-log undo for link actions and reversible command actions
 * (`messages.confirmations.confirm`).
 */
test.describe('TC-API-MSG-7347: reversible terminal actions keep audit undo', () => {
  test('allows undoing link and confirmation terminal actions from the audit log', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const scope = getTokenScope(adminToken)
    const stamp = randomUUID()
    let roleId: string | null = null
    let operatorId: string | null = null
    const messageIds: string[] = []

    try {
      roleId = await createRoleFixture(request, adminToken, {
        name: `qa_msg_7347_${stamp}`,
        tenantId: scope.tenantId,
      })
      await setRoleAclFeatures(request, adminToken, {
        roleId,
        features: [
          'messages.view',
          'messages.compose',
          'messages.actions',
          'audit_logs.view_self',
          'audit_logs.undo_self',
        ],
        organizations: [scope.organizationId],
      })
      const email = `qa-msg-7347-${stamp}@example.com`
      const password = `${randomUUID()}Aa1!`
      operatorId = await createUserFixture(request, adminToken, {
        email,
        password,
        organizationId: scope.organizationId,
        roles: [roleId],
        name: 'QA Messages 7347 Operator',
      })
      const operatorToken = await getAuthToken(request, email, password)

      // 1) Terminal link action stays undoable.
      const linkMsgRes = await apiRequest(request, 'POST', '/api/messages', {
        token: adminToken,
        data: {
          recipients: [{ userId: operatorId, type: 'to' }],
          subject: `TC-API-MSG-7347 link ${stamp}`,
          body: 'Link action undo regression',
          sendViaEmail: false,
          actionData: {
            actions: [
              { id: 'ack', label: 'Acknowledge', href: '/backend/messages', isTerminal: true },
            ],
          },
        },
      })
      expect(linkMsgRes.status()).toBe(201)
      const linkMsgId = (await readJsonSafe<{ id?: string }>(linkMsgRes))?.id
      expect(linkMsgId).toBeTruthy()
      messageIds.push(linkMsgId!)

      const linkExecRes = await apiRequest(request, 'POST', `/api/messages/${linkMsgId}/actions/ack`, {
        token: operatorToken,
        data: {},
      })
      expect(linkExecRes.status()).toBe(200)

      const linkUndoListRes = await apiRequest(
        request,
        'GET',
        `/api/audit_logs/audit-logs/actions?resourceId=${linkMsgId}&undoableOnly=true`,
        { token: operatorToken },
      )
      expect(linkUndoListRes.status()).toBe(200)
      const linkUndoItems = (await readJsonSafe<{ items?: AuditActionRow[] }>(linkUndoListRes))?.items ?? []
      const linkRecord = linkUndoItems.find((item) => item.commandId === 'messages.actions.record_terminal')
      expect(linkRecord?.undoToken).toBeTruthy()

      const linkUndoRes = await apiRequest(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
        token: operatorToken,
        data: { undoToken: linkRecord!.undoToken },
      })
      expect(linkUndoRes.status()).toBe(200)

      const linkDetailRes = await apiRequest(request, 'GET', `/api/messages/${linkMsgId}`, {
        token: operatorToken,
      })
      expect(linkDetailRes.status()).toBe(200)
      expect(await readJsonSafe<Record<string, unknown>>(linkDetailRes)).toMatchObject({ actionTaken: null })

      // 2) Reversible command action (`messages.confirmations.confirm`) stays undoable.
      const confirmMsgRes = await apiRequest(request, 'POST', '/api/messages', {
        token: adminToken,
        data: {
          type: 'messages.confirmation',
          recipients: [{ userId: operatorId, type: 'to' }],
          subject: `TC-API-MSG-7347 confirm ${stamp}`,
          body: 'Confirmation action undo regression',
          sendViaEmail: false,
        },
      })
      expect(confirmMsgRes.status()).toBe(201)
      const confirmMsgId = (await readJsonSafe<{ id?: string }>(confirmMsgRes))?.id
      expect(confirmMsgId).toBeTruthy()
      messageIds.push(confirmMsgId!)

      const confirmExecRes = await apiRequest(request, 'POST', `/api/messages/${confirmMsgId}/actions/confirmation`, {
        token: operatorToken,
        data: {},
      })
      expect(confirmExecRes.status()).toBe(200)

      const confirmUndoListRes = await apiRequest(
        request,
        'GET',
        `/api/audit_logs/audit-logs/actions?resourceId=${confirmMsgId}&undoableOnly=true`,
        { token: operatorToken },
      )
      expect(confirmUndoListRes.status()).toBe(200)
      const confirmUndoItems = (await readJsonSafe<{ items?: AuditActionRow[] }>(confirmUndoListRes))?.items ?? []
      const confirmRecord = confirmUndoItems.find((item) => item.commandId === 'messages.actions.record_terminal')
      expect(confirmRecord?.undoToken).toBeTruthy()

      const confirmUndoRes = await apiRequest(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
        token: operatorToken,
        data: { undoToken: confirmRecord!.undoToken },
      })
      expect(confirmUndoRes.status()).toBe(200)

      const confirmDetailRes = await apiRequest(request, 'GET', `/api/messages/${confirmMsgId}`, {
        token: operatorToken,
      })
      expect(confirmDetailRes.status()).toBe(200)
      expect(await readJsonSafe<Record<string, unknown>>(confirmDetailRes)).toMatchObject({ actionTaken: null })
    } finally {
      try {
        if (messageIds.length > 0) {
          await withClient(async (client) => {
            await client.query(
              'delete from action_logs where tenant_id = $1 and resource_id = any($2::text[])',
              [scope.tenantId, messageIds],
            )
            await client.query(
              'delete from message_confirmations where tenant_id = $1 and message_id = any($2::uuid[])',
              [scope.tenantId, messageIds],
            )
            await client.query(
              'delete from message_recipients where message_id = any($1::uuid[])',
              [messageIds],
            )
            await client.query(
              'delete from messages where tenant_id = $1 and id = any($2::uuid[])',
              [scope.tenantId, messageIds],
            )
          })
        }
      } finally {
        if (operatorId) await deleteUserIfExists(request, adminToken, operatorId)
        if (roleId) await deleteRoleIfExists(request, adminToken, roleId)
      }
    }
  })
})
