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
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { deleteMessageIfExists } from './helpers'

export const integrationMeta = { dependsOnModules: ['messages', 'auth', 'directory'] }

const EMPLOYEE_FEATURES = ['messages.view', 'messages.compose']

/**
 * TC-API-MSG-14638: Cross-tenant recipient validation & tenant-scoped recipient lookups (#14638).
 *
 * Verifies:
 * 1. Compose (sent & draft), draft update, reply, and forward reject a foreign-tenant user ID
 *    with HTTP 400 and the exact same response body as a nonexistent random UUID.
 * 2. Positive control: composing, updating a draft, replying, and forwarding to a same-tenant
 *    user succeed.
 * 3. Pre-existing messages holding a foreign-tenant user ID in `message_recipients` do not leak
 *    the foreign user's name, email, or ciphertext in `GET /api/messages/:id/forward-preview` or
 *    `GET /api/messages?folder=sent`; they render the raw UUID identically to an unknown UUID.
 */
test.describe('TC-API-MSG-14638: cross-tenant message recipient isolation', () => {
  let superadminToken = ''
  let senderToken = ''
  let senderUserId = ''
  let sameTenantRecipientId = ''
  let roleAId: string | null = null
  let tenantBId: string | null = null
  let orgBId: string | null = null
  let roleBId: string | null = null
  let foreignUserId = ''
  let foreignUserEmail = ''
  let foreignUserName = ''
  const createdMessages: Array<{ id: string; token: string }> = []

  test.beforeAll(async ({ request }) => {
    superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const scopeA = getTokenScope(adminToken)
    const stamp = randomUUID().slice(0, 8)
    const password = `Msg14638!${stamp}`

    // Tenant A actors
    roleAId = await createRoleFixture(request, superadminToken, {
      name: `msg14638_a_${stamp}`,
      tenantId: scopeA.tenantId,
    })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: roleAId,
      features: EMPLOYEE_FEATURES,
      organizations: [scopeA.organizationId],
    })

    const senderEmail = `msg14638-sender-${stamp}@example.test`
    const colleagueEmail = `msg14638-colleague-${stamp}@example.test`
    senderUserId = await createUserFixture(request, superadminToken, {
      email: senderEmail,
      name: `Sender A ${stamp}`,
      password,
      organizationId: scopeA.organizationId,
      roles: [roleAId],
    })
    sameTenantRecipientId = await createUserFixture(request, superadminToken, {
      email: colleagueEmail,
      name: `Colleague A ${stamp}`,
      password,
      organizationId: scopeA.organizationId,
      roles: [roleAId],
    })
    senderToken = await getAuthToken(request, senderEmail, password)

    // Tenant B + foreign user
    const tenantRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
      token: superadminToken,
      data: { name: `QA 14638 Tenant B ${stamp}` },
    })
    expect(tenantRes.status(), await tenantRes.text()).toBe(201)
    tenantBId = expectId((await readJsonSafe<{ id?: string }>(tenantRes))?.id, 'Tenant B id')
    expect(tenantBId).not.toBe(scopeA.tenantId)

    orgBId = await createOrganizationFixture(request, superadminToken, {
      name: `QA 14638 Org B ${stamp}`,
      tenantId: tenantBId,
    })
    roleBId = await createRoleFixture(request, superadminToken, {
      name: `msg14638_b_${stamp}`,
      tenantId: tenantBId,
    })
    foreignUserEmail = `msg14638-foreign-${stamp}@tenant-b.test`
    foreignUserName = `Foreign Secret User ${stamp}`
    foreignUserId = await createUserFixture(request, superadminToken, {
      email: foreignUserEmail,
      name: foreignUserName,
      password,
      organizationId: orgBId,
      roles: [roleBId],
    })
    const foreignTenantRow = await withClient(async (client) => {
      const result = await client.query<{ tenant_id: string | null }>(
        'select tenant_id::text as tenant_id from users where id = $1',
        [foreignUserId],
      )
      return result.rows[0]?.tenant_id ?? null
    })
    expect(foreignTenantRow).toBe(tenantBId)
  })

  test.afterAll(async ({ request }) => {
    for (const item of createdMessages) {
      await deleteMessageIfExists(request, item.token, item.id)
    }
    await deleteUserIfExists(request, superadminToken, senderUserId)
    await deleteUserIfExists(request, superadminToken, sameTenantRecipientId)
    await deleteUserIfExists(request, superadminToken, foreignUserId)
    await deleteRoleIfExists(request, superadminToken, roleAId)
    await deleteRoleIfExists(request, superadminToken, roleBId)
    await deleteOrganizationIfExists(request, superadminToken, orgBId)
    if (tenantBId) {
      await apiRequest(request, 'DELETE', '/api/directory/tenants', {
        token: superadminToken,
        data: { id: tenantBId },
      }).catch(() => undefined)
    }
  })

  test('rejects foreign-tenant and unknown recipients identically on compose, draft update, reply, and forward, while allowing same-tenant recipients', async ({
    request,
  }) => {
    const unknownUserId = randomUUID()
    const stamp = randomUUID().slice(0, 8)

    // 1. Compose (sent): foreign vs unknown produce identical 400 status & JSON body
    const composeForeign = await apiRequest(request, 'POST', '/api/messages', {
      token: senderToken,
      data: {
        type: 'default',
        visibility: 'internal',
        subject: `Compose foreign ${stamp}`,
        body: 'Should fail',
        sendViaEmail: false,
        recipients: [{ userId: foreignUserId, type: 'to' }],
      },
    })
    const composeUnknown = await apiRequest(request, 'POST', '/api/messages', {
      token: senderToken,
      data: {
        type: 'default',
        visibility: 'internal',
        subject: `Compose unknown ${stamp}`,
        body: 'Should fail',
        sendViaEmail: false,
        recipients: [{ userId: unknownUserId, type: 'to' }],
      },
    })
    expect(composeForeign.status(), await composeForeign.text()).toBe(400)
    expect(composeUnknown.status(), await composeUnknown.text()).toBe(400)
    const expectedErrorBody = await readJsonSafe<Record<string, unknown>>(composeForeign)
    expect(expectedErrorBody).toEqual({
      error: expect.any(String),
      fieldErrors: { recipients: expect.any(String) },
    })
    expect(await readJsonSafe<Record<string, unknown>>(composeUnknown)).toEqual(expectedErrorBody)

    // 2. Compose (draft): foreign vs unknown produce identical 400
    const draftForeign = await apiRequest(request, 'POST', '/api/messages', {
      token: senderToken,
      data: {
        type: 'default',
        visibility: 'internal',
        isDraft: true,
        subject: `Draft foreign ${stamp}`,
        body: 'Draft body',
        sendViaEmail: false,
        recipients: [{ userId: foreignUserId, type: 'to' }],
      },
    })
    const draftUnknown = await apiRequest(request, 'POST', '/api/messages', {
      token: senderToken,
      data: {
        type: 'default',
        visibility: 'internal',
        isDraft: true,
        subject: `Draft unknown ${stamp}`,
        body: 'Draft body',
        sendViaEmail: false,
        recipients: [{ userId: unknownUserId, type: 'to' }],
      },
    })
    expect(draftForeign.status()).toBe(400)
    expect(draftUnknown.status()).toBe(400)
    expect(await readJsonSafe<Record<string, unknown>>(draftForeign)).toEqual(expectedErrorBody)
    expect(await readJsonSafe<Record<string, unknown>>(draftUnknown)).toEqual(expectedErrorBody)

    // 3. Draft update: create valid draft, then PATCH with foreign vs unknown
    const createDraftRes = await apiRequest(request, 'POST', '/api/messages', {
      token: senderToken,
      data: {
        type: 'default',
        visibility: 'internal',
        isDraft: true,
        subject: `Valid draft ${stamp}`,
        body: 'Draft body',
        sendViaEmail: false,
        recipients: [{ userId: sameTenantRecipientId, type: 'to' }],
      },
    })
    expect(createDraftRes.status(), await createDraftRes.text()).toBe(201)
    const draftId = expectId((await readJsonSafe<{ id?: string }>(createDraftRes))?.id, 'draft id')
    createdMessages.push({ id: draftId, token: senderToken })

    const draftDetailRes = await apiRequest(request, 'GET', `/api/messages/${draftId}`, { token: senderToken })
    expect(draftDetailRes.status()).toBe(200)
    const draftUpdatedAt = expectId(
      (await readJsonSafe<{ updatedAt?: string }>(draftDetailRes))?.updatedAt,
      'draft updatedAt',
    )

    const patchForeign = await apiRequest(request, 'PATCH', `/api/messages/${draftId}`, {
      token: senderToken,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: draftUpdatedAt },
      data: { recipients: [{ userId: foreignUserId, type: 'to' }] },
    })
    const patchUnknown = await apiRequest(request, 'PATCH', `/api/messages/${draftId}`, {
      token: senderToken,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: draftUpdatedAt },
      data: { recipients: [{ userId: unknownUserId, type: 'to' }] },
    })
    expect(patchForeign.status()).toBe(400)
    expect(patchUnknown.status()).toBe(400)
    expect(await readJsonSafe<Record<string, unknown>>(patchForeign)).toEqual(expectedErrorBody)
    expect(await readJsonSafe<Record<string, unknown>>(patchUnknown)).toEqual(expectedErrorBody)

    // Positive control: draft update with same-tenant recipient returns 200
    const patchValid = await apiRequest(request, 'PATCH', `/api/messages/${draftId}`, {
      token: senderToken,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: draftUpdatedAt },
      data: {
        subject: `Valid draft updated ${stamp}`,
        recipients: [{ userId: sameTenantRecipientId, type: 'to' }],
      },
    })
    expect(patchValid.status(), await patchValid.text()).toBe(200)

    // 4. Positive control: compose with same-tenant recipient returns 201
    const composeValidRes = await apiRequest(request, 'POST', '/api/messages', {
      token: senderToken,
      data: {
        type: 'default',
        visibility: 'internal',
        subject: `Valid message ${stamp}`,
        body: 'Hello colleague',
        sendViaEmail: false,
        recipients: [{ userId: sameTenantRecipientId, type: 'to' }],
      },
    })
    expect(composeValidRes.status(), await composeValidRes.text()).toBe(201)
    const validMessageId = expectId((await readJsonSafe<{ id?: string }>(composeValidRes))?.id, 'valid message id')
    createdMessages.push({ id: validMessageId, token: senderToken })

    // 5. Reply: foreign vs unknown produce identical 400
    const replyForeign = await apiRequest(request, 'POST', `/api/messages/${validMessageId}/reply`, {
      token: senderToken,
      data: {
        body: 'Reply to foreign',
        sendViaEmail: false,
        recipients: [{ userId: foreignUserId, type: 'to' }],
      },
    })
    const replyUnknown = await apiRequest(request, 'POST', `/api/messages/${validMessageId}/reply`, {
      token: senderToken,
      data: {
        body: 'Reply to unknown',
        sendViaEmail: false,
        recipients: [{ userId: unknownUserId, type: 'to' }],
      },
    })
    expect(replyForeign.status()).toBe(400)
    expect(replyUnknown.status()).toBe(400)
    expect(await readJsonSafe<Record<string, unknown>>(replyForeign)).toEqual(expectedErrorBody)
    expect(await readJsonSafe<Record<string, unknown>>(replyUnknown)).toEqual(expectedErrorBody)

    // Positive control: reply with same-tenant recipient returns 201
    const replyValid = await apiRequest(request, 'POST', `/api/messages/${validMessageId}/reply`, {
      token: senderToken,
      data: {
        body: 'Reply to same-tenant colleague',
        sendViaEmail: false,
        recipients: [{ userId: sameTenantRecipientId, type: 'to' }],
      },
    })
    expect(replyValid.status(), await replyValid.text()).toBe(201)
    const replyId = expectId((await readJsonSafe<{ id?: string }>(replyValid))?.id, 'reply id')
    createdMessages.push({ id: replyId, token: senderToken })

    // 6. Forward: foreign vs unknown produce identical 400
    const forwardForeign = await apiRequest(request, 'POST', `/api/messages/${validMessageId}/forward`, {
      token: senderToken,
      data: {
        recipients: [{ userId: foreignUserId, type: 'to' }],
        sendViaEmail: false,
      },
    })
    const forwardUnknown = await apiRequest(request, 'POST', `/api/messages/${validMessageId}/forward`, {
      token: senderToken,
      data: {
        recipients: [{ userId: unknownUserId, type: 'to' }],
        sendViaEmail: false,
      },
    })
    expect(forwardForeign.status()).toBe(400)
    expect(forwardUnknown.status()).toBe(400)
    expect(await readJsonSafe<Record<string, unknown>>(forwardForeign)).toEqual(expectedErrorBody)
    expect(await readJsonSafe<Record<string, unknown>>(forwardUnknown)).toEqual(expectedErrorBody)

    // Positive control: forward with same-tenant recipient returns 201
    const forwardValid = await apiRequest(request, 'POST', `/api/messages/${validMessageId}/forward`, {
      token: senderToken,
      data: {
        recipients: [{ userId: sameTenantRecipientId, type: 'to' }],
        sendViaEmail: false,
      },
    })
    expect(forwardValid.status(), await forwardValid.text()).toBe(201)
    const forwardId = expectId((await readJsonSafe<{ id?: string }>(forwardValid))?.id, 'forward id')
    createdMessages.push({ id: forwardId, token: senderToken })
  })

  test('forward preview and sent list do not resolve or distinguish legacy foreign-tenant recipient rows', async ({
    request,
  }) => {
    const unknownUserId = randomUUID()
    const stamp = randomUUID().slice(0, 8)

    const createLegacyMsg = async (label: string) => {
      const res = await apiRequest(request, 'POST', '/api/messages', {
        token: senderToken,
        data: {
          type: 'default',
          visibility: 'internal',
          subject: `Legacy ${label} ${stamp}`,
          body: `Legacy body ${label}`,
          sendViaEmail: false,
          recipients: [{ userId: sameTenantRecipientId, type: 'to' }],
        },
      })
      expect(res.status(), await res.text()).toBe(201)
      const id = expectId((await readJsonSafe<{ id?: string }>(res))?.id, `legacy message id (${label})`)
      createdMessages.push({ id, token: senderToken })
      return id
    }

    const foreignMsgId = await createLegacyMsg('foreign')
    const unknownMsgId = await createLegacyMsg('unknown')

    // Simulate pre-fix database rows where message_recipients held a foreign-tenant user ID vs an unknown UUID
    await withClient(async (client) => {
      await client.query(
        'update message_recipients set recipient_user_id = $1 where message_id = $2',
        [foreignUserId, foreignMsgId],
      )
      await client.query(
        'update message_recipients set recipient_user_id = $1 where message_id = $2',
        [unknownUserId, unknownMsgId],
      )
    })

    // 1. Forward preview renders raw UUID identically for both, without foreign name/email/ciphertext
    const foreignPreviewRes = await apiRequest(request, 'GET', `/api/messages/${foreignMsgId}/forward-preview`, {
      token: senderToken,
    })
    const unknownPreviewRes = await apiRequest(request, 'GET', `/api/messages/${unknownMsgId}/forward-preview`, {
      token: senderToken,
    })
    expect(foreignPreviewRes.status(), await foreignPreviewRes.text()).toBe(200)
    expect(unknownPreviewRes.status(), await unknownPreviewRes.text()).toBe(200)

    const foreignPreview = await readJsonSafe<{ body?: string }>(foreignPreviewRes)
    const unknownPreview = await readJsonSafe<{ body?: string }>(unknownPreviewRes)
    expect(foreignPreview?.body).toContain(`To: ${foreignUserId}`)
    expect(unknownPreview?.body).toContain(`To: ${unknownUserId}`)
    expect(foreignPreview?.body).not.toContain(foreignUserName)
    expect(foreignPreview?.body).not.toContain(foreignUserEmail)

    // 2. Sent folder recipientSummary renders raw UUID for foreign recipient identically to unknown UUID
    const sentListRes = await apiRequest(request, 'GET', '/api/messages?folder=sent&pageSize=100', {
      token: senderToken,
    })
    expect(sentListRes.status(), await sentListRes.text()).toBe(200)
    const sentList = await readJsonSafe<{
      items?: Array<{ id?: string; recipientSummary?: { labels?: string[]; total?: number } | null }>
    }>(sentListRes)

    const foreignItem = (sentList?.items ?? []).find((item) => item.id === foreignMsgId)
    const unknownItem = (sentList?.items ?? []).find((item) => item.id === unknownMsgId)
    expect(foreignItem?.recipientSummary).toEqual({ labels: [foreignUserId], total: 1 })
    expect(unknownItem?.recipientSummary).toEqual({ labels: [unknownUserId], total: 1 })
  })
})
