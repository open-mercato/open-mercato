import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { deleteMessageIfExists } from './helpers'

export const integrationMeta = { dependsOnModules: ['attachments'] }

const EMPLOYEE_FEATURES = [
  'messages.view',
  'messages.compose',
  'messages.attach_files',
  'messages.actions',
  'attachments.view',
  'attachments.manage',
]

type MessageListResponse = {
  items?: Array<{ id?: string; subject?: string; isDraft?: boolean }>
}

/**
 * TC-API-MSG-13912: Draft messages stay hidden from named recipients until sent.
 * Regression test for #13912.
 */
test.describe('TC-API-MSG-13912: draft recipient visibility isolation', () => {
  let rootToken = ''
  let adminToken = ''
  let authorToken = ''
  let recipientToken = ''
  let outsiderToken = ''
  let authorUserId = ''
  let recipientUserId = ''
  let outsiderUserId = ''
  let roleId: string | null = null
  let scope: ReturnType<typeof getTokenScope>
  const createdMessages = new Map<string, string>()
  const uploadedAttachments: string[] = []

  async function uploadStagingAttachment(request: APIRequestContext, token: string): Promise<string> {
    const baseUrl = process.env.BASE_URL || 'http://localhost:3000'
    const response = await request.post(`${baseUrl}/api/attachments`, {
      headers: { Authorization: `Bearer ${token}` },
      multipart: {
        entityId: 'attachments:library',
        recordId: `messages-composer:${randomUUID()}`,
        file: {
          name: 'draft-secret-13912.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('confidential draft attachment #13912', 'utf8'),
        },
      },
    })
    expect(response.status(), await response.text()).toBe(200)
    const body = await readJsonSafe<{ item?: { id?: string } }>(response)
    const attachmentId = expectId(body?.item?.id, 'staging attachment upload returns id')
    uploadedAttachments.push(attachmentId)
    return attachmentId
  }

  async function listIds(request: APIRequestContext, token: string, folder: string): Promise<string[]> {
    const response = await apiRequest(request, 'GET', `/api/messages?folder=${folder}&pageSize=100`, { token })
    expect(response.status(), await response.text()).toBe(200)
    const body = await readJsonSafe<MessageListResponse>(response)
    return (body?.items ?? [])
      .map((item) => item.id)
      .filter((id): id is string => typeof id === 'string')
  }

  test.beforeAll(async ({ request }) => {
    adminToken = await getAuthToken(request, 'admin')
    rootToken = await getAuthToken(request, 'superadmin')
    scope = getTokenScope(adminToken)

    roleId = await createRoleFixture(request, rootToken, {
      name: `msg13912_${randomUUID().slice(0, 8)}`,
      tenantId: scope.tenantId,
    })
    await setRoleAclFeatures(request, rootToken, {
      roleId,
      features: EMPLOYEE_FEATURES,
      organizations: [scope.organizationId],
    })

    const password = 'Msg13912!FixturePass'
    const suffix = randomUUID().slice(0, 8)
    const authorEmail = `msg13912-author-${suffix}@test.invalid`
    const recipientEmail = `msg13912-recipient-${suffix}@test.invalid`
    const outsiderEmail = `msg13912-outsider-${suffix}@test.invalid`

    authorUserId = await createUserFixture(request, rootToken, {
      email: authorEmail,
      password,
      organizationId: scope.organizationId,
      roles: [roleId],
    })
    recipientUserId = await createUserFixture(request, rootToken, {
      email: recipientEmail,
      password,
      organizationId: scope.organizationId,
      roles: [roleId],
    })
    outsiderUserId = await createUserFixture(request, rootToken, {
      email: outsiderEmail,
      password,
      organizationId: scope.organizationId,
      roles: [roleId],
    })

    authorToken = await getAuthToken(request, authorEmail, password)
    recipientToken = await getAuthToken(request, recipientEmail, password)
    outsiderToken = await getAuthToken(request, outsiderEmail, password)
  })

  test.afterAll(async ({ request }) => {
    if (uploadedAttachments.length > 0 || createdMessages.size > 0) {
      const cleanupIds = await withClient(async (client) => {
        const rows = await client.query<{ id: string }>(
          'select id from attachments where tenant_id = $1 and organization_id = $2 and (id = any($3::uuid[]) or record_id = any($4::text[]))',
          [scope.tenantId, scope.organizationId, uploadedAttachments, [...createdMessages.keys()]],
        )
        const ids = rows.rows.map((row) => row.id)
        if (ids.length > 0) {
          await client.query(
            "update attachments set entity_id = 'attachments:library', record_id = $2 where id = any($1::uuid[])",
            [ids, `msg13912-cleanup:${randomUUID()}`],
          )
        }
        return ids
      })
      for (const id of cleanupIds) {
        await apiRequest(request, 'DELETE', `/api/attachments/library/${id}`, { token: adminToken }).catch(() => {})
      }
    }
    for (const [messageId, token] of createdMessages) {
      await deleteMessageIfExists(request, token, messageId)
    }
    await deleteUserIfExists(request, rootToken, authorUserId)
    await deleteUserIfExists(request, rootToken, recipientUserId)
    await deleteUserIfExists(request, rootToken, outsiderUserId)
    await deleteRoleIfExists(request, rootToken, roleId)
  })

  test('hides unsent draft from named recipient across list, detail, attachments and actions, then reveals after sending', async ({ request }) => {
    const attachmentId = await uploadStagingAttachment(request, authorToken)
    const secretSubject = `Secret draft #13912 ${randomUUID().slice(0, 8)}`
    const secretBody = `Confidential unsent body ${randomUUID()}`

    // 1. Author A saves a draft naming B as recipient, with an attachment
    const createResponse = await apiRequest(request, 'POST', '/api/messages', {
      token: authorToken,
      data: {
        type: 'default',
        isDraft: true,
        recipients: [{ userId: recipientUserId, type: 'to' }],
        subject: secretSubject,
        body: secretBody,
        attachmentIds: [attachmentId],
        sendViaEmail: false,
      },
    })
    expect(createResponse.status(), await createResponse.text()).toBe(201)
    const draftId = expectId((await readJsonSafe<{ id?: string }>(createResponse))?.id, 'draft creation returns id')
    createdMessages.set(draftId, authorToken)

    // 2. Author A sees their own draft in drafts & all, can read detail, attachments, and confirmation
    expect(await listIds(request, authorToken, 'drafts')).toContain(draftId)
    expect(await listIds(request, authorToken, 'all')).toContain(draftId)

    const authorDetail = await apiRequest(request, 'GET', `/api/messages/${draftId}`, { token: authorToken })
    expect(authorDetail.status(), await authorDetail.text()).toBe(200)
    await expect(authorDetail.json()).resolves.toMatchObject({
      id: draftId,
      isDraft: true,
      subject: secretSubject,
      body: secretBody,
    })

    const authorAttachments = await apiRequest(request, 'GET', `/api/messages/${draftId}/attachments`, { token: authorToken })
    expect(authorAttachments.status(), await authorAttachments.text()).toBe(200)
    const authorAttachmentPayload = await readJsonSafe<{ attachments?: Array<{ id?: string }> }>(authorAttachments)
    const draftAttachmentId = expectId(authorAttachmentPayload?.attachments?.[0]?.id, 'draft attachment id')

    const authorConfirmation = await apiRequest(request, 'GET', `/api/messages/${draftId}/confirmation`, { token: authorToken })
    expect(authorConfirmation.status(), await authorConfirmation.text()).toBe(200)

    // 3. Named recipient B cannot see or interact with the unsent draft on any path
    expect(await listIds(request, recipientToken, 'all')).not.toContain(draftId)
    expect(await listIds(request, recipientToken, 'inbox')).not.toContain(draftId)
    expect(await listIds(request, recipientToken, 'drafts')).not.toContain(draftId)

    const recipientDeniedRoutes: Array<[string, string, Record<string, unknown>?]> = [
      ['GET', `/api/messages/${draftId}`],
      ['GET', `/api/messages/${draftId}/attachments`],
      ['GET', `/api/messages/${draftId}/forward-preview`],
      ['GET', `/api/messages/${draftId}/confirmation`],
      ['PUT', `/api/messages/${draftId}/read`],
      ['DELETE', `/api/messages/${draftId}/read`],
      ['PUT', `/api/messages/${draftId}/archive`],
      ['DELETE', `/api/messages/${draftId}/archive`],
      ['DELETE', `/api/messages/${draftId}`],
      ['PUT', `/api/messages/${draftId}/conversation/read`],
      ['PUT', `/api/messages/${draftId}/conversation/archive`],
      ['DELETE', `/api/messages/${draftId}/conversation`],
      ['POST', '/api/messages', {
        type: 'default',
        isDraft: true,
        subject: 'Steal draft attachment',
        body: 'Attempt',
        attachmentIds: [draftAttachmentId],
        sendViaEmail: false,
      }],
      ['POST', '/api/messages', {
        type: 'default',
        isDraft: true,
        subject: 'Thread onto unsent draft',
        body: 'Attempt',
        parentMessageId: draftId,
        sendViaEmail: false,
      }],
    ]
    for (const [method, path, data] of recipientDeniedRoutes) {
      const response = await apiRequest(request, method, path, { token: recipientToken, data })
      expect(response.status(), `${method} ${path} should deny recipient on unsent draft`).toBe(403)
    }

    const recipientFileDownload = await apiRequest(request, 'GET', `/api/attachments/file/${draftAttachmentId}`, {
      token: recipientToken,
    })
    expect([403, 404]).toContain(recipientFileDownload.status())

    // 4. Non-recipient colleague C is also denied
    expect(await listIds(request, outsiderToken, 'all')).not.toContain(draftId)
    expect(await listIds(request, outsiderToken, 'inbox')).not.toContain(draftId)
    const outsiderDraftDetail = await apiRequest(request, 'GET', `/api/messages/${draftId}`, { token: outsiderToken })
    expect(outsiderDraftDetail.status()).toBe(403)

    // 5. Author A sends the draft
    const sendResponse = await apiRequest(request, 'PATCH', `/api/messages/${draftId}`, {
      token: authorToken,
      data: { isDraft: false },
    })
    expect(sendResponse.status(), await sendResponse.text()).toBe(200)

    // 6. Named recipient B can now list, read, view/download attachments, forward-preview, and read confirmation
    expect(await listIds(request, recipientToken, 'all')).toContain(draftId)
    expect(await listIds(request, recipientToken, 'inbox')).toContain(draftId)

    const recipientDetail = await apiRequest(request, 'GET', `/api/messages/${draftId}`, { token: recipientToken })
    expect(recipientDetail.status(), await recipientDetail.text()).toBe(200)
    await expect(recipientDetail.json()).resolves.toMatchObject({
      id: draftId,
      isDraft: false,
      subject: secretSubject,
      body: secretBody,
    })

    const recipientAttachments = await apiRequest(request, 'GET', `/api/messages/${draftId}/attachments`, { token: recipientToken })
    expect(recipientAttachments.status(), await recipientAttachments.text()).toBe(200)
    const recipientAttachmentPayload = await readJsonSafe<{ attachments?: Array<{ id?: string }> }>(recipientAttachments)
    expect(recipientAttachmentPayload?.attachments?.map((item) => item.id)).toContain(draftAttachmentId)

    const recipientDownloadAfterSend = await apiRequest(request, 'GET', `/api/attachments/file/${draftAttachmentId}`, {
      token: recipientToken,
    })
    expect(recipientDownloadAfterSend.status()).toBe(200)
    expect(await recipientDownloadAfterSend.text()).toBe('confidential draft attachment #13912')

    const recipientForwardPreview = await apiRequest(request, 'GET', `/api/messages/${draftId}/forward-preview`, { token: recipientToken })
    expect(recipientForwardPreview.status(), await recipientForwardPreview.text()).toBe(200)

    const recipientConfirmation = await apiRequest(request, 'GET', `/api/messages/${draftId}/confirmation`, { token: recipientToken })
    expect(recipientConfirmation.status(), await recipientConfirmation.text()).toBe(200)

    // 7. Non-recipient colleague C remains denied after the message is sent
    const outsiderSentDetail = await apiRequest(request, 'GET', `/api/messages/${draftId}`, { token: outsiderToken })
    expect(outsiderSentDetail.status()).toBe(403)
    const outsiderSentAttachments = await apiRequest(request, 'GET', `/api/messages/${draftId}/attachments`, { token: outsiderToken })
    expect(outsiderSentAttachments.status()).toBe(403)
  })
})
