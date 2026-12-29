import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, test, type APIRequestContext } from '@playwright/test'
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
import { CHANNEL_DISCORD_AI_PROPOSAL_SOURCE_ENTITY_TYPE } from '../lib/ai-proposal-contract'
import {
  CHANNEL_DISCORD_AI_PROPOSAL_APPROVE_ACTION_ID,
  CHANNEL_DISCORD_AI_PROPOSAL_DISMISS_ACTION_ID,
  CHANNEL_DISCORD_AI_PROPOSAL_MESSAGE_TYPE,
} from '../message-types'
import { stampSystemProposalFixture } from './helpers/proposals'

const msgEnTranslations = JSON.parse(
  readFileSync(new URL('../../../../../core/src/modules/messages/i18n/en.json', import.meta.url), 'utf8'),
) as Record<string, string>
const msgPlTranslations = JSON.parse(
  readFileSync(new URL('../../../../../core/src/modules/messages/i18n/pl.json', import.meta.url), 'utf8'),
) as Record<string, string>

type AuditActionItem = {
  id: string
  commandId: string
  executionState: string
  undoToken: string | null
}

async function createMessage(request: APIRequestContext, token: string, data: Record<string, unknown>): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/messages', {
    token,
    data: { visibility: 'internal', subject: 'TC-CHANNEL-DISCORD-016', body: 'Proposed reply', ...data },
  })
  expect(response.status()).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(response)
  expect(typeof body?.id).toBe('string')
  return body!.id!
}

/**
 * TC-CHANNEL-DISCORD-016: Irreversible proposal actions cannot be undone to re-arm sending
 * Source: https://github.com/open-mercato/open-mercato/issues/7347
 *
 * Verifies both halves of the fix for non-undoable Discord AI proposal actions
 * (`approve_send` and `dismiss`):
 *  1. New executions emit no `x-om-operation` header and record
 *     `messages.actions.record_terminal` with `undoToken: null`, so Audit logs
 *     never offer Undo.
 *  2. Already-issued legacy undo tokens are refused with a localized HTTP 409,
 *     leaving `execution_state = 'done'` and `action_taken` intact so a second
 *     approve returns 409 and never posts a duplicate reply.
 */
test('TC-CHANNEL-DISCORD-016: approved and dismissed proposals stay closed against audit undo', async ({ request }) => {
  const adminToken = await getAuthToken(request, 'admin')
  const scope = getTokenScope(adminToken)
  const stamp = randomUUID()
  let roleId: string | null = null
  let operatorId: string | null = null
  const messageIds: string[] = []

  try {
    roleId = await createRoleFixture(request, adminToken, {
      name: `qa_discord_7347_${stamp}`,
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
    const email = `qa-discord-7347-${stamp}@example.com`
    const password = `${randomUUID()}Aa1!`
    operatorId = await createUserFixture(request, adminToken, {
      email,
      password,
      organizationId: scope.organizationId,
      roles: [roleId],
      name: 'QA Discord 7347 Operator',
    })
    const operatorToken = await getAuthToken(request, email, password)

    const sourceId = await createMessage(request, adminToken, {
      type: 'channel.discord',
      recipients: [
        { userId: scope.userId, type: 'to' },
        { userId: operatorId, type: 'to' },
      ],
    })
    messageIds.push(sourceId)

    for (const actionId of [
      CHANNEL_DISCORD_AI_PROPOSAL_APPROVE_ACTION_ID,
      CHANNEL_DISCORD_AI_PROPOSAL_DISMISS_ACTION_ID,
    ] as const) {
      const proposalInput = {
        type: CHANNEL_DISCORD_AI_PROPOSAL_MESSAGE_TYPE,
        visibility: 'internal' as const,
        bodyFormat: 'markdown' as const,
        body: `Proposed reply ${actionId}`,
        sourceEntityType: CHANNEL_DISCORD_AI_PROPOSAL_SOURCE_ENTITY_TYPE,
        sourceEntityId: sourceId,
      }
      const proposalId = await createMessage(request, adminToken, {
        ...proposalInput,
        recipients: [{ userId: operatorId, type: 'to' }],
      })
      messageIds.push(proposalId)
      await stampSystemProposalFixture(adminToken, proposalId, proposalInput)

      const executeRes = await apiRequest(request, 'POST', `/api/messages/${proposalId}/actions/${actionId}`, {
        token: operatorToken,
        data: {},
      })
      expect(executeRes.status()).toBe(200)
      expect(executeRes.headers()['x-om-operation']).toBeUndefined()

      const executeBody = await readJsonSafe<{ ok?: boolean; result?: { sentMessageId?: string } }>(executeRes)
      expect(executeBody?.ok).toBe(true)
      if (executeBody?.result?.sentMessageId) {
        messageIds.push(executeBody.result.sentMessageId)
      }

      const undoableListRes = await apiRequest(
        request,
        'GET',
        `/api/audit_logs/audit-logs/actions?resourceId=${proposalId}&undoableOnly=true`,
        { token: operatorToken },
      )
      expect(undoableListRes.status()).toBe(200)
      const undoableItems = (await readJsonSafe<{ items?: AuditActionItem[] }>(undoableListRes))?.items ?? []
      expect(undoableItems.some((item) => item.commandId === 'messages.actions.record_terminal')).toBe(false)

      const allListRes = await apiRequest(
        request,
        'GET',
        `/api/audit_logs/audit-logs/actions?resourceId=${proposalId}`,
        { token: operatorToken },
      )
      expect(allListRes.status()).toBe(200)
      const allItems = (await readJsonSafe<{ items?: AuditActionItem[] }>(allListRes))?.items ?? []
      const terminalEntry = allItems.find((item) => item.commandId === 'messages.actions.record_terminal')
      expect(terminalEntry).toBeTruthy()
      expect(terminalEntry!.undoToken).toBeNull()
      expect(terminalEntry!.executionState).toBe('done')

      // Simulate an already-issued legacy undo token created before this fix.
      const legacyToken = `legacy-undo-7347-${randomUUID()}`
      await withClient(async (client) => {
        const updated = await client.query(
          'update action_logs set undo_token = $1 where id = $2 and tenant_id = $3',
          [legacyToken, terminalEntry!.id, scope.tenantId],
        )
        expect(updated.rowCount).toBe(1)
      })

      for (const [locale, dictionary] of [
        ['en', msgEnTranslations],
        ['pl', msgPlTranslations],
      ] as const) {
        const undoRes = await apiRequest(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
          token: operatorToken,
          data: { undoToken: legacyToken },
          headers: { 'Accept-Language': locale, Cookie: `locale=${locale}` },
        })
        expect(undoRes.status()).toBe(409)
        expect(await readJsonSafe(undoRes)).toEqual({
          error: dictionary['messages.errors.terminalActionNotUndoable'],
        })
      }

      const detailRes = await apiRequest(request, 'GET', `/api/messages/${proposalId}`, {
        token: operatorToken,
      })
      expect(detailRes.status()).toBe(200)
      expect(await readJsonSafe<Record<string, unknown>>(detailRes)).toMatchObject({ actionTaken: actionId })

      const secondApproveRes = await apiRequest(
        request,
        'POST',
        `/api/messages/${proposalId}/actions/${CHANNEL_DISCORD_AI_PROPOSAL_APPROVE_ACTION_ID}`,
        { token: operatorToken, data: {} },
      )
      expect(secondApproveRes.status()).toBe(409)
      expect(await readJsonSafe(secondApproveRes)).toEqual({
        error: 'Action already taken',
        actionTaken: actionId,
      })

      await withClient(async (client) => {
        const auditRow = await client.query<{ execution_state: string }>(
          'select execution_state from action_logs where id = $1 and tenant_id = $2',
          [terminalEntry!.id, scope.tenantId],
        )
        expect(auditRow.rows[0]?.execution_state).toBe('done')
      })
    }

    await withClient(async (client) => {
      const sent = await client.query<{ count: string }>(
        'select count(*)::text as count from messages where parent_message_id = $1 and tenant_id = $2',
        [sourceId, scope.tenantId],
      )
      expect(Number(sent.rows[0]?.count)).toBe(1)
    })
  } finally {
    try {
      await withClient(async (client) => {
        const fixtures = await client.query<{ id: string }>(
          'select id from messages where tenant_id = $1 and (id = any($2::uuid[]) or sender_user_id = $3)',
          [scope.tenantId, messageIds, operatorId],
        )
        const cleanupIds = fixtures.rows.map((row) => row.id)
        if (cleanupIds.length > 0) {
          await client.query(
            'delete from action_logs where tenant_id = $1 and resource_id = any($2::text[])',
            [scope.tenantId, cleanupIds],
          )
          await client.query('delete from message_recipients where message_id = any($1::uuid[])', [cleanupIds])
          await client.query(
            'delete from messages where id = any($1::uuid[]) and tenant_id = $2',
            [cleanupIds, scope.tenantId],
          )
        }
      })
    } finally {
      if (operatorId) await deleteUserIfExists(request, adminToken, operatorId)
      if (roleId) await deleteRoleIfExists(request, adminToken, roleId)
    }
  }
})
