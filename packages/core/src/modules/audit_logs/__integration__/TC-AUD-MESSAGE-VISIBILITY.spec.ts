import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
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
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { exportActionLogs, listActionLogs } from './helpers/auditLogsApi'

export const integrationMeta = { dependsOnModules: ['messages'] }

test('keeps message content private in audit history and exports', async ({ request }) => {
  const setupToken = await getAuthToken(request, 'superadmin')
  const { tenantId, organizationId } = getTokenScope(setupToken)
  const seed = randomUUID()
  const password = `IntegrationTest123!-${seed}`
  const userIds: string[] = []
  const messages: { id: string; token: string }[] = []
  let roleId: string | null = null
  let otherRoleId: string | null = null
  let otherOrganizationId: string | null = null

  try {
    roleId = await createRoleFixture(request, setupToken, { tenantId, name: `message-audit-${seed}` })
    await setRoleAclFeatures(request, setupToken, {
      roleId,
      features: ['messages.*', 'audit_logs.view_self', 'audit_logs.view_tenant'],
      organizations: [organizationId],
    })
    const actors = []
    for (const actor of ['sender', 'recipient', 'auditor']) {
      const email = `message-audit-${actor}-${seed}@example.com`
      const id = await createUserFixture(request, setupToken, { email, password, organizationId, roles: [roleId] })
      userIds.push(id)
      actors.push({ id, token: await getAuthToken(request, email, password) })
    }
    const [sender, recipient, auditor] = actors
    const recipients = [{ userId: recipient.id, type: 'to' }]
    const subject = `Sent subject ${seed}`
    const body = `Sent text ${seed}`
    const sent = await apiRequest(request, 'POST', '/api/messages', { token: sender.token, data: { subject, body, recipients } })
    expect(sent.status()).toBe(201)
    const sentId = expectId((await readJsonSafe<{ id: string }>(sent))?.id, 'Composed message ID')
    messages.push({ id: sentId, token: sender.token })

    const replyBody = `Reply text ${seed}`
    const reply = await apiRequest(request, 'POST', `/api/messages/${sentId}/reply`, {
      token: recipient.token,
      data: { body: replyBody, replyAll: true },
    })
    expect(reply.status()).toBe(201)
    const replyId = expectId((await readJsonSafe<{ id: string }>(reply))?.id, 'Reply ID')
    messages.push({ id: replyId, token: recipient.token })

    const draftBody = `Draft text ${seed}`
    const updatedBody = `Updated draft text ${seed}`
    const draft = await apiRequest(request, 'POST', '/api/messages', {
      token: sender.token,
      data: { subject: `Draft subject ${seed}`, body: draftBody, recipients, isDraft: true },
    })
    expect(draft.status()).toBe(201)
    const draftId = expectId((await readJsonSafe<{ id: string }>(draft))?.id, 'Draft ID')
    messages.push({ id: draftId, token: sender.token })
    const edit = await apiRequest(request, 'PATCH', `/api/messages/${draftId}`, {
      token: sender.token,
      data: { body: updatedBody },
    })
    expect(edit.status()).toBe(200)

    const deniedDetail = await apiRequest(request, 'GET', `/api/messages/${sentId}`, { token: auditor.token })
    expect(deniedDetail.status()).toBe(403)

    const sentHistory = { resourceKind: 'messages.message', resourceId: sentId, includeRelated: 'true' }
    const auditorSent = await listActionLogs(request, auditor.token, sentHistory)
    expect(auditorSent.status).toBe(200)
    expect(auditorSent.body?.canViewTenant).toBe(true)
    expect(auditorSent.body?.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ resourceId: sentId, snapshotAfter: null, changes: null }),
      expect.objectContaining({ resourceId: replyId, snapshotAfter: null, changes: null }),
    ]))

    // Non-participant admin (superadmin) must also be redacted
    const adminSent = await listActionLogs(request, setupToken, sentHistory)
    expect(adminSent.status).toBe(200)
    expect(adminSent.body?.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ resourceId: sentId, snapshotAfter: null, changes: null }),
      expect.objectContaining({ resourceId: replyId, snapshotAfter: null, changes: null }),
    ]))

    for (const actor of [sender, recipient]) {
      const visible = await listActionLogs(request, actor.token, sentHistory)
      expect(visible.status).toBe(200)
      expect(visible.body?.items).toEqual(expect.arrayContaining([
        expect.objectContaining({
          resourceId: sentId,
          snapshotAfter: expect.objectContaining({ message: expect.objectContaining({ subject, body }) }),
        }),
      ]))
    }

    const draftHistory = { resourceKind: 'messages.message', resourceId: draftId }
    for (const actor of [auditor, recipient]) {
      const hidden = await listActionLogs(request, actor.token, draftHistory)
      expect(hidden.status).toBe(200)
      expect(hidden.body?.items).toEqual(expect.arrayContaining([
        expect.objectContaining({
          commandId: 'messages.messages.update_draft',
          snapshotBefore: null,
          snapshotAfter: null,
          changes: null,
        }),
      ]))
    }

    const adminDraft = await listActionLogs(request, setupToken, draftHistory)
    expect(adminDraft.status).toBe(200)
    expect(adminDraft.body?.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        commandId: 'messages.messages.update_draft',
        snapshotBefore: null,
        snapshotAfter: null,
        changes: null,
      }),
    ]))

    const hiddenExport = await exportActionLogs(request, auditor.token, draftHistory)
    expect(hiddenExport.status()).toBe(200)
    const hiddenCsv = await hiddenExport.text()
    expect(hiddenCsv).not.toContain(draftBody)
    expect(hiddenCsv).not.toContain(updatedBody)

    const adminExport = await exportActionLogs(request, setupToken, draftHistory)
    expect(adminExport.status()).toBe(200)
    const adminCsv = await adminExport.text()
    expect(adminCsv).not.toContain(draftBody)
    expect(adminCsv).not.toContain(updatedBody)

    const ownerExport = await exportActionLogs(request, sender.token, draftHistory)
    expect(ownerExport.status()).toBe(200)
    expect(await ownerExport.text()).toContain(updatedBody)

    otherOrganizationId = await createOrganizationFixture(request, setupToken, {
      tenantId,
      name: `Message audit other organization ${seed}`,
    })
    otherRoleId = await createRoleFixture(request, setupToken, { tenantId, name: `message-audit-other-${seed}` })
    await setRoleAclFeatures(request, setupToken, {
      roleId: otherRoleId,
      features: ['audit_logs.view_self', 'audit_logs.view_tenant'],
      organizations: [otherOrganizationId],
    })
    const otherEmail = `message-audit-other-${seed}@example.com`
    userIds.push(await createUserFixture(request, setupToken, {
      email: otherEmail,
      password,
      organizationId: otherOrganizationId,
      roles: [otherRoleId],
    }))
    const otherToken = await getAuthToken(request, otherEmail, password)
    const otherHistory = await listActionLogs(request, otherToken, sentHistory)
    expect(otherHistory.status).toBe(200)
    expect(otherHistory.body?.canViewTenant).toBe(true)
    expect(otherHistory.body?.items).toEqual([])
    const otherExport = await exportActionLogs(request, otherToken, sentHistory)
    expect(otherExport.status()).toBe(200)
    const otherCsv = await otherExport.text()
    expect(otherCsv).not.toContain(sentId)
    expect(otherCsv).not.toContain(body)
    expect(otherCsv).not.toContain(replyBody)
  } finally {
    for (const message of messages.reverse()) {
      await apiRequest(request, 'DELETE', `/api/messages/${message.id}`, { token: message.token }).catch(() => undefined)
    }
    for (const userId of userIds) await deleteUserIfExists(request, setupToken, userId)
    await deleteRoleIfExists(request, setupToken, otherRoleId)
    await deleteRoleIfExists(request, setupToken, roleId)
    await deleteOrganizationIfExists(request, setupToken, otherOrganizationId)
  }
})
