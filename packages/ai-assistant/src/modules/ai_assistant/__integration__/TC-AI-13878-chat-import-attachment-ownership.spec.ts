import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import type { PrivacyHandler } from '@open-mercato/shared/modules/privacy'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteAttachmentIfExists,
  uploadAttachmentFixture,
} from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { readAttachmentRowInDb } from '@open-mercato/core/helpers/integration/attachmentAccessFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'

export const integrationMeta = { dependsOnModules: ['ai_assistant', 'attachments', 'catalog'] }

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

/**
 * TC-AI-13878:
 * Verifies #13878 end-to-end:
 * 1. Control: an employee in Org A cannot delete an Org B attachment directly.
 * 2. Chat import refuses foreign-org attachmentIds with 403 attachment_access_denied.
 * 3. Chat route refuses foreign-org attachmentIds with 403 attachment_access_denied.
 * 4. Defense-in-depth: even if a backdated conversation message in DB references a
 *    foreign-org attachmentId alongside the employee's own ai-chat-draft upload,
 *    running ai_assistant retention pruneExpired deletes only the employee's own
 *    upload while preserving both the named foreign-org file and an unnamed control.
 * 5. Control: importing a chat referencing the employee's own ai-chat-draft upload succeeds.
 */
test('TC-AI-13878: chat import, chat route, and retention refuse/preserve foreign attachments', async ({ request }) => {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const { tenantId, organizationId: orgAId } = getTokenContext(superadminToken)
  const suffix = randomUUID().slice(0, 8)
  const employeeEmail = `qa-ai-13878-${suffix}@acme.test`
  const employeePassword = `Secret13878!${suffix}`

  let orgBId: string | null = null
  let roleId: string | null = null
  let userId: string | null = null
  let foreignVictimAttId: string | null = null
  let foreignControlAttId: string | null = null
  let ownDraftAttId: string | null = null
  let ownImportAttId: string | null = null
  let runtimeContainer: { dispose?: () => Promise<void> } | null = null
  const seededConversationIds: string[] = []

  try {
    orgBId = await createOrganizationFixture(request, superadminToken, {
      name: `QA Org B 13878 ${suffix}`,
    })
    roleId = await createRoleFixture(request, superadminToken, {
      name: `qa-13878-emp-${suffix}`,
      tenantId,
    })
    await setRoleAclFeatures(request, superadminToken, {
      roleId,
      features: ['ai_assistant.view', 'attachments.view', 'attachments.manage'],
      organizations: [orgAId],
    })
    userId = await createUserFixture(request, superadminToken, {
      email: employeeEmail,
      password: employeePassword,
      organizationId: orgAId,
      roles: [roleId],
      name: `QA Employee 13878 ${suffix}`,
    })
    const employeeToken = await getAuthToken(request, employeeEmail, employeePassword)

    // Upload victim + control attachments in Org B as superadmin
    const victimUpload = await uploadAttachmentFixture(request, superadminToken, {
      entityId: 'attachments:library',
      recordId: randomUUID(),
      fileName: `victim-13878-${suffix}.png`,
      mimeType: 'image/png',
      buffer: TINY_PNG,
      selectedOrgId: orgBId,
    })
    foreignVictimAttId = victimUpload.id

    const controlUpload = await uploadAttachmentFixture(request, superadminToken, {
      entityId: 'attachments:library',
      recordId: randomUUID(),
      fileName: `control-13878-${suffix}.png`,
      mimeType: 'image/png',
      buffer: TINY_PNG,
      selectedOrgId: orgBId,
    })
    foreignControlAttId = controlUpload.id

    // Control 1: Employee cannot delete Org B's file directly
    const directDelete = await apiRequest(
      request,
      'DELETE',
      `/api/attachments?id=${encodeURIComponent(foreignVictimAttId)}`,
      { token: employeeToken },
    )
    expect([403, 404]).toContain(directDelete.status())
    expect(await readAttachmentRowInDb(foreignVictimAttId)).not.toBeNull()

    // 1. Chat import refuses foreign-org attachmentId
    const blockedImportConvId = `conv-13878-blocked-${suffix}`
    const importBlocked = await apiRequest(request, 'POST', '/api/ai_assistant/ai/conversations/import', {
      token: employeeToken,
      data: {
        conversation: {
          conversationId: blockedImportConvId,
          agentId: 'catalog.catalog_assistant',
          title: 'Forged attachment import',
        },
        messages: [
          {
            clientMessageId: `msg-blocked-${suffix}`,
            role: 'user',
            content: 'Referencing foreign attachment',
            attachmentIds: [foreignVictimAttId],
          },
        ],
      },
    })
    const importBlockedBody = await readJsonSafe<{ code?: string }>(importBlocked)
    expect(importBlocked.status()).toBe(403)
    expect(importBlockedBody?.code).toBe('attachment_access_denied')

    // 2. Chat route refuses foreign-org attachmentId
    const chatBlocked = await apiRequest(
      request,
      'POST',
      '/api/ai_assistant/ai/chat?agent=catalog.catalog_assistant',
      {
        token: employeeToken,
        data: {
          messages: [{ role: 'user', content: 'Check this foreign file' }],
          attachmentIds: [foreignVictimAttId],
        },
      },
    )
    const chatBlockedBody = await readJsonSafe<{ code?: string }>(chatBlocked)
    expect(chatBlocked.status()).toBe(403)
    expect(chatBlockedBody?.code).toBe('attachment_access_denied')

    // 3. Control: Employee's own ai-chat-draft upload CAN be imported
    const ownImportUpload = await uploadAttachmentFixture(request, employeeToken, {
      entityId: 'ai-chat-draft',
      recordId: randomUUID(),
      fileName: `own-import-13878-${suffix}.png`,
      mimeType: 'image/png',
      buffer: TINY_PNG,
    })
    ownImportAttId = ownImportUpload.id

    const ownConvId = `conv-13878-own-${suffix}`
    seededConversationIds.push(ownConvId)
    const importAllowed = await apiRequest(request, 'POST', '/api/ai_assistant/ai/conversations/import', {
      token: employeeToken,
      data: {
        conversation: {
          conversationId: ownConvId,
          agentId: 'catalog.catalog_assistant',
          title: 'Legitimate import',
        },
        messages: [
          {
            clientMessageId: `msg-own-${suffix}`,
            role: 'user',
            content: 'Referencing my own upload',
            attachmentIds: [ownImportAttId],
          },
        ],
      },
    })
    expect(importAllowed.status()).toBe(200)

    // 4. Defense-in-depth: pre-existing backdated chat referencing foreignVictimAttId + ownDraftAttId
    const ownPruneUpload = await uploadAttachmentFixture(request, employeeToken, {
      entityId: 'ai-chat-draft',
      recordId: randomUUID(),
      fileName: `own-prune-13878-${suffix}.png`,
      mimeType: 'image/png',
      buffer: TINY_PNG,
    })
    ownDraftAttId = ownPruneUpload.id

    const backdatedConvId = `conv-13878-backdated-${suffix}`
    seededConversationIds.push(backdatedConvId)
    const veryOld = new Date('2020-01-01T00:00:00.000Z')
    await withClient(async (client) => {
      await client.query(
        `insert into ai_chat_conversations
          (id, tenant_id, organization_id, conversation_id, agent_id, owner_user_id, status, visibility, last_message_at, created_at, updated_at)
         values ($1, $2, $3, $4, 'catalog.catalog_assistant', $5, 'open', 'private', $6, $6, $6)`,
        [randomUUID(), tenantId, orgAId, backdatedConvId, userId, veryOld],
      )
      await client.query(
        `insert into ai_chat_messages
          (id, tenant_id, organization_id, conversation_id, role, content, attachment_ids, created_by_user_id, created_at, updated_at)
         values ($1, $2, $3, $4, 'user', 'Pre-existing poisoned chat', $5::jsonb, $6, $7, $7)`,
        [
          randomUUID(),
          tenantId,
          orgAId,
          backdatedConvId,
          JSON.stringify([foreignVictimAttId, ownDraftAttId]),
          userId,
          veryOld,
        ],
      )
    })

    // Run real ai_assistant privacy pruneExpired against the live DB (tenant-wide scope, matching retention apply)
    const { installNextSubpathResolveHook } = await importFromAppRuntime<
      typeof import('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')
    >('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')
    installNextSubpathResolveHook()
    const { bootstrapFromAppRoot } = await importFromAppRuntime<
      typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    >('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    const { createRequestContainer } = await importFromAppRuntime<
      typeof import('@open-mercato/shared/lib/di/container')
    >('@open-mercato/shared/lib/di/container')

    await bootstrapFromAppRoot(resolveAppRoot())
    const container = await createRequestContainer()
    runtimeContainer = container
    const privacyHandler = container.resolve<PrivacyHandler>('aiAssistantPrivacyHandler')

    let totalPruned = 0
    for (let batch = 0; batch < 10; batch += 1) {
      const pruneResult = await privacyHandler.pruneExpired!(
        { tenantId },
        new Date('2021-01-01T00:00:00.000Z'),
        { dryRun: false, limit: 50 },
      )
      totalPruned += pruneResult.deleted
      if (pruneResult.done) break
    }
    expect(totalPruned).toBeGreaterThanOrEqual(2)

    // Foreign victim file and unnamed control file MUST still exist; employee's own expired upload IS deleted
    expect(await readAttachmentRowInDb(foreignVictimAttId)).not.toBeNull()
    expect(await readAttachmentRowInDb(foreignControlAttId)).not.toBeNull()
    expect(await readAttachmentRowInDb(ownDraftAttId)).toBeNull()
    ownDraftAttId = null
  } finally {
    await runtimeContainer?.dispose?.().catch(() => undefined)
    if (seededConversationIds.length > 0) {
      await withClient(async (client) => {
        await client.query(
          'delete from ai_chat_messages where tenant_id = $1 and conversation_id = any($2::text[])',
          [tenantId, seededConversationIds],
        )
        await client.query(
          'delete from ai_chat_conversation_participants where tenant_id = $1 and conversation_id = any($2::text[])',
          [tenantId, seededConversationIds],
        )
        await client.query(
          'delete from ai_chat_conversations where tenant_id = $1 and conversation_id = any($2::text[])',
          [tenantId, seededConversationIds],
        )
      }).catch(() => undefined)
    }
    await deleteAttachmentIfExists(request, superadminToken, ownDraftAttId)
    await deleteAttachmentIfExists(request, superadminToken, ownImportAttId)
    await deleteAttachmentIfExists(request, superadminToken, foreignVictimAttId, orgBId)
    await deleteAttachmentIfExists(request, superadminToken, foreignControlAttId, orgBId)
    await deleteUserIfExists(request, superadminToken, userId)
    await deleteRoleIfExists(request, superadminToken, roleId)
    await deleteOrganizationIfExists(request, superadminToken, orgBId)
  }
})
