import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/modules/core/__integration__/helpers/authFixtures'
import {
  deleteAttachmentIfExists,
  uploadAttachmentFixture,
} from '@open-mercato/core/modules/core/__integration__/helpers/attachmentsFixtures'
import { readJsonSafe } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import {
  decodeJwtSubject,
  deleteMessageIfExists,
} from '@open-mercato/core/modules/messages/__integration__/helpers'

export const integrationMeta = {
  dependsOnModules: ['attachments', 'messages', 'auth'],
}

function getTokenScope(token: string): { tenantId: string; organizationId: string } {
  const parts = token.split('.')
  const payload = JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8')) as {
    tenantId?: string
    orgId?: string
  }
  if (!payload.tenantId || !payload.orgId) {
    throw new Error('JWT token missing tenantId or orgId')
  }
  return { tenantId: payload.tenantId, organizationId: payload.orgId }
}

/**
 * TC-MSG-ATTACH-ACCESS-001: Internal message attachments enforce message participant access
 *
 * Verifies that an attachment on an internal message:
 * - is downloadable (200, private/no-store) by the sender and active recipient;
 * - is denied to any same-organization non-participant (both narrow CRM-only roles and
 *   roles holding attachments.view/attachments.manage/messages.view/messages.compose);
 * - cannot be discovered via record/library endpoints, deleted, or hijacked via compose;
 * - allows a forwarded message's recipient to download the forwarded copy while still
 *   denying access to the original message's attachment.
 */
test.describe('TC-MSG-ATTACH-ACCESS-001: Internal message attachment access control', () => {
  test('restricts internal message attachments to participants across download, metadata, delete, link, and forward flows', async ({ request }) => {
    const stamp = `${Date.now()}-${randomUUID().slice(0, 6)}`
    const secretContent = `CONFIDENTIAL-MSG-PAYLOAD-${stamp}\n`
    const fileName = `internal-secret-${stamp}.txt`

    let adminToken: string | null = null
    let messageId: string | null = null
    let forwardMessageId: string | null = null
    let attachmentId: string | null = null
    let forwardAttachmentId: string | null = null
    let narrowRoleId: string | null = null
    let broadRoleId: string | null = null
    let narrowUserId: string | null = null
    let broadUserId: string | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')
      const employeeToken = await getAuthToken(request, 'employee')
      const employeeUserId = decodeJwtSubject(employeeToken)
      const scope = getTokenScope(adminToken)

      // 1. Create a narrow same-org non-participant (CRM view only, matching reported repro)
      const narrowRoleName = `qa_msg_att_narrow_${stamp}`
      narrowRoleId = await createRoleFixture(request, adminToken, { name: narrowRoleName, tenantId: scope.tenantId })
      await setRoleAclFeatures(request, adminToken, {
        roleId: narrowRoleId,
        features: ['customers.companies.view', 'customers.activities.view', 'customers.people.view'],
      })
      const narrowEmail = `qa-msg-att-narrow-${stamp}@example.com`
      const userPassword = 'QaValid1!Pass'
      narrowUserId = await createUserFixture(request, adminToken, {
        email: narrowEmail,
        password: userPassword,
        organizationId: scope.organizationId,
        roles: [narrowRoleName],
        name: 'QA Narrow Colleague',
      })
      const narrowToken = await getAuthToken(request, narrowEmail, userPassword)

      // 2. Create a broad same-org non-participant holding attachments.* + messages.*
      const broadRoleName = `qa_msg_att_broad_${stamp}`
      broadRoleId = await createRoleFixture(request, adminToken, { name: broadRoleName, tenantId: scope.tenantId })
      await setRoleAclFeatures(request, adminToken, {
        roleId: broadRoleId,
        features: [
          'attachments.view',
          'attachments.manage',
          'messages.view',
          'messages.compose',
          'messages.attach_files',
        ],
      })
      const broadEmail = `qa-msg-att-broad-${stamp}@example.com`
      broadUserId = await createUserFixture(request, adminToken, {
        email: broadEmail,
        password: userPassword,
        organizationId: scope.organizationId,
        roles: [broadRoleName],
        name: 'QA Broad Colleague',
      })
      const broadToken = await getAuthToken(request, broadEmail, userPassword)

      // 3. Admin uploads attachment to library and composes an internal message to Employee
      const uploaded = await uploadAttachmentFixture(request, adminToken, {
        entityId: 'attachments:library',
        recordId: randomUUID(),
        fileName,
        mimeType: 'text/plain',
        buffer: Buffer.from(secretContent, 'utf8'),
      })
      attachmentId = uploaded.id

      const composeRes = await apiRequest(request, 'POST', '/api/messages', {
        token: adminToken,
        data: {
          recipients: [{ userId: employeeUserId, type: 'to' }],
          subject: `Private attachment test ${stamp}`,
          body: 'Internal message with confidential attachment.',
          visibility: 'internal',
          attachmentIds: [attachmentId],
          sendViaEmail: false,
        },
      })
      expect(composeRes.status(), 'POST /api/messages should return 201').toBe(201)
      messageId = (await readJsonSafe<{ id?: string }>(composeRes))?.id ?? null
      expect(messageId).toBeTruthy()

      // 4. Sender (admin) and Recipient (employee) can download the attachment
      for (const [label, token] of [['sender', adminToken], ['recipient', employeeToken]] as const) {
        const res = await apiRequest(request, 'GET', `/api/attachments/file/${attachmentId}`, { token })
        expect(res.status(), `${label} must be able to read message attachment`).toBe(200)
        expect(res.headers()['cache-control']).toBe('private, no-store')
        expect((await res.body()).toString('utf8')).toBe(secretContent)
      }

      // 5. Same-org non-participant with narrow CRM role cannot download the attachment
      const narrowRes = await apiRequest(request, 'GET', `/api/attachments/file/${attachmentId}`, { token: narrowToken })
      expect([403, 404]).toContain(narrowRes.status())
      expect((await narrowRes.body()).toString('utf8')).not.toContain(secretContent)

      // 6. Same-org non-participant with attachments.* + messages.* is denied everywhere
      const broadFileRes = await apiRequest(request, 'GET', `/api/attachments/file/${attachmentId}`, { token: broadToken })
      expect(broadFileRes.status(), 'same-org non-participant must get 404 on file route').toBe(404)
      expect((await broadFileRes.body()).toString('utf8')).not.toContain(secretContent)

      const broadDownloadRes = await apiRequest(request, 'GET', `/api/attachments/file/${attachmentId}?download=1`, { token: broadToken })
      expect(broadDownloadRes.status(), 'same-org non-participant must get 404 on forced download').toBe(404)

      const recordListRes = await apiRequest(
        request,
        'GET',
        `/api/attachments?entityId=messages:message&recordId=${encodeURIComponent(messageId!)}`,
        { token: broadToken },
      )
      expect(recordListRes.status()).toBe(200)
      const recordListBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(recordListRes)
      expect((recordListBody?.items ?? []).some((item) => item.id === attachmentId)).toBe(false)

      const libraryListRes = await apiRequest(
        request,
        'GET',
        `/api/attachments/library?search=${encodeURIComponent(fileName)}`,
        { token: broadToken },
      )
      expect(libraryListRes.status()).toBe(200)
      const libraryListBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(libraryListRes)
      expect((libraryListBody?.items ?? []).some((item) => item.id === attachmentId)).toBe(false)

      const libraryDetailRes = await apiRequest(request, 'GET', `/api/attachments/library/${attachmentId}`, { token: broadToken })
      expect(libraryDetailRes.status()).toBe(404)

      const broadDeleteRes = await apiRequest(request, 'DELETE', `/api/attachments?id=${attachmentId}`, { token: broadToken })
      expect(broadDeleteRes.status()).toBe(404)

      // Non-participant cannot hijack the attachment by referencing its UUID in a new message
      const hijackRes = await apiRequest(request, 'POST', '/api/messages', {
        token: broadToken,
        data: {
          recipients: [{ userId: broadUserId, type: 'to' }],
          subject: `Hijack attempt ${stamp}`,
          body: 'Should be refused.',
          attachmentIds: [attachmentId],
          sendViaEmail: false,
        },
      })
      expect(hijackRes.status(), 'linking another user message attachment must be refused with 403').toBe(403)

      // 7. Recipient cannot delete sender's attachment via host DELETE route
      const recipientDeleteRes = await apiRequest(request, 'DELETE', `/api/attachments?id=${attachmentId}`, { token: employeeToken })
      expect([403, 404]).toContain(recipientDeleteRes.status())

      // 8. Forwarding the message to broadUser grants access only to the forwarded copy
      const forwardRes = await apiRequest(request, 'POST', `/api/messages/${messageId}/forward`, {
        token: employeeToken,
        data: {
          recipients: [{ userId: broadUserId, type: 'to' }],
          includeAttachments: true,
          sendViaEmail: false,
        },
      })
      expect(forwardRes.status(), 'POST /api/messages/:id/forward should return 201').toBe(201)
      forwardMessageId = (await readJsonSafe<{ id?: string }>(forwardRes))?.id ?? null
      expect(forwardMessageId).toBeTruthy()

      const forwardListRes = await apiRequest(
        request,
        'GET',
        `/api/attachments?entityId=messages:message&recordId=${encodeURIComponent(forwardMessageId!)}`,
        { token: broadToken },
      )
      expect(forwardListRes.status()).toBe(200)
      const forwardListBody = await readJsonSafe<{ items?: Array<{ id: string; fileName: string }> }>(forwardListRes)
      const forwardCopy = (forwardListBody?.items ?? []).find((item) => item.fileName === fileName)
      expect(forwardCopy, 'forwarded recipient must see the forwarded attachment').toBeTruthy()
      forwardAttachmentId = forwardCopy!.id

      const forwardDownloadRes = await apiRequest(request, 'GET', `/api/attachments/file/${forwardAttachmentId}`, { token: broadToken })
      expect(forwardDownloadRes.status(), 'forwarded recipient must download the forwarded copy').toBe(200)
      expect((await forwardDownloadRes.body()).toString('utf8')).toBe(secretContent)

      // Original message attachment remains denied to broadUser
      const stillDeniedRes = await apiRequest(request, 'GET', `/api/attachments/file/${attachmentId}`, { token: broadToken })
      expect(stillDeniedRes.status()).toBe(404)
    } finally {
      await deleteAttachmentIfExists(request, adminToken, forwardAttachmentId)
      await deleteAttachmentIfExists(request, adminToken, attachmentId)
      await deleteMessageIfExists(request, adminToken, forwardMessageId)
      await deleteMessageIfExists(request, adminToken, messageId)
      await deleteUserIfExists(request, adminToken, narrowUserId)
      await deleteUserIfExists(request, adminToken, broadUserId)
      await deleteRoleIfExists(request, adminToken, narrowRoleId)
      await deleteRoleIfExists(request, adminToken, broadRoleId)
    }
  })
})
