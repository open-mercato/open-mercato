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
import { listNotifications } from '@open-mercato/core/helpers/integration/notificationsFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { deleteMessageIfExists } from './helpers'
import {
  isSchedulingAvailable,
  listMessageIds,
  makeScheduledMessageDue,
  QA_RECIPIENTS,
  readMessageScheduleRow,
  runScheduledRelease,
  scheduledAtInMinutes,
  useRaisedExternalEmailBudget,
} from './scheduledSendFixtures'

export const integrationMeta = { dependsOnModules: ['messages', 'auth', 'directory'] }

const EMPLOYEE_FEATURES = ['messages.view', 'messages.compose', 'messages.email']

/**
 * TC-API-MSG-14638: Cross-tenant recipient validation & tenant-scoped recipient lookups (#14638, #14728).
 *
 * Verifies:
 * 1. Compose (sent & draft), draft update, reply, and forward reject a foreign-tenant user ID
 *    with HTTP 400 and the exact same response body as a nonexistent random UUID.
 * 2. Positive control: composing, updating a draft, replying, and forwarding to a same-tenant
 *    user succeed.
 * 3. Pre-existing messages holding a foreign-tenant user ID in `message_recipients` do not leak
 *    the foreign user's name, email, or ciphertext in `GET /api/messages/:id/forward-preview` or
 *    `GET /api/messages?folder=sent`; they render the raw UUID identically to an unknown UUID.
 * 4. Legacy internal and `visibility: 'public'` drafts holding a synthetic foreign-tenant
 *    `message_recipients` row return HTTP 400 when sent without replacement `recipients` with
 *    unchanged draft state and no sent side effects; replacing `recipients` with a valid
 *    same-tenant recipient (or clearing them on a public draft) succeeds (200).
 * 5. Scheduled release of a message holding a synthetic foreign-tenant stored recipient returns
 *    the message to `draft` without sending and notifies the author.
 */
test.describe('TC-API-MSG-14638: cross-tenant message recipient isolation', () => {
  useRaisedExternalEmailBudget()

  let superadminToken = ''
  let senderToken = ''
  let sameTenantRecipientToken = ''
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
    sameTenantRecipientToken = await getAuthToken(request, colleagueEmail, password)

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

  test('blocks sending legacy internal and public drafts holding a foreign-tenant recipient without replacement, and allows sending after replacing recipients', async ({
    request,
  }) => {
    type DraftDetail = {
      updatedAt?: string | null
      visibility?: string
      isDraft?: boolean
      status?: string
      sentAt?: string | null
      subject?: string
      body?: string
      recipients?: Array<{ userId: string; type: string }>
      externalParticipants?: Array<{ email: string; role: string; deliveryStatus: string | null }>
    }

    const readDraftDetail = async (id: string): Promise<DraftDetail> => {
      const res = await apiRequest(request, 'GET', `/api/messages/${id}`, { token: senderToken })
      expect(res.status(), await res.text()).toBe(200)
      return (await readJsonSafe<DraftDetail>(res)) ?? {}
    }

    const stamp = randomUUID().slice(0, 8)
    const originalInternalSubject = `Legacy internal draft ${stamp}`
    const originalInternalBody = `Original internal body ${stamp}`
    const originalPublicSubject = `Legacy public draft ${stamp}`
    const originalPublicBody = `Original public body ${stamp}`

    // 1. Internal draft holding a synthetic pre-fix foreign-tenant recipient row
    const createInternalDraftRes = await apiRequest(request, 'POST', '/api/messages', {
      token: senderToken,
      data: {
        type: 'default',
        visibility: 'internal',
        isDraft: true,
        subject: originalInternalSubject,
        body: originalInternalBody,
        sendViaEmail: false,
        recipients: [{ userId: sameTenantRecipientId, type: 'to' }],
      },
    })
    expect(createInternalDraftRes.status(), await createInternalDraftRes.text()).toBe(201)
    const internalDraftId = expectId(
      (await readJsonSafe<{ id?: string }>(createInternalDraftRes))?.id,
      'internal legacy draft id',
    )
    createdMessages.push({ id: internalDraftId, token: senderToken })

    await withClient(async (client) => {
      const updated = await client.query(
        'update message_recipients set recipient_user_id = $1 where message_id = $2',
        [foreignUserId, internalDraftId],
      )
      expect(updated.rowCount).toBe(1)
    })

    const internalBefore = await readDraftDetail(internalDraftId)
    const internalUpdatedAt = expectId(internalBefore.updatedAt, 'internal draft updatedAt')
    expect(internalBefore).toMatchObject({
      visibility: 'internal',
      isDraft: true,
      status: 'draft',
      sentAt: null,
      subject: originalInternalSubject,
      body: originalInternalBody,
    })
    expect(internalBefore.recipients).toEqual([
      expect.objectContaining({ userId: foreignUserId, type: 'to' }),
    ])

    // Attempt to send internal draft without replacement recipients (with mutated subject/body)
    const sendInternalWithoutReplacement = await apiRequest(request, 'PATCH', `/api/messages/${internalDraftId}`, {
      token: senderToken,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: internalUpdatedAt },
      data: {
        isDraft: false,
        subject: `Mutated internal subject ${stamp}`,
        body: `Mutated internal body ${stamp}`,
      },
    })
    expect(sendInternalWithoutReplacement.status(), await sendInternalWithoutReplacement.text()).toBe(400)
    const internalErrorBody = await readJsonSafe<Record<string, unknown>>(sendInternalWithoutReplacement)
    expect(internalErrorBody).toEqual({
      error: expect.any(String),
      fieldErrors: { recipients: expect.any(String) },
    })

    // Draft state, body, recipients, and folders remain unchanged with no sent side effects
    const internalAfterReject = await readDraftDetail(internalDraftId)
    expect(internalAfterReject).toMatchObject({
      visibility: 'internal',
      isDraft: true,
      status: 'draft',
      sentAt: null,
      subject: originalInternalSubject,
      body: originalInternalBody,
    })
    expect(internalAfterReject.recipients).toEqual([
      expect.objectContaining({ userId: foreignUserId, type: 'to' }),
    ])
    expect(await readMessageScheduleRow(internalDraftId)).toMatchObject({
      status: 'draft',
      is_draft: true,
      sent_at: null,
      scheduled_at: null,
    })
    expect(await listMessageIds(request, senderToken, { folder: 'sent' })).not.toContain(internalDraftId)
    expect(await listMessageIds(request, senderToken, { folder: 'drafts' })).toContain(internalDraftId)
    expect(await listMessageIds(request, sameTenantRecipientToken, { folder: 'inbox' })).not.toContain(internalDraftId)
    const colleagueNotificationsBefore = await listNotifications(request, sameTenantRecipientToken, {
      type: 'messages.new',
      pageSize: 100,
    })
    expect(colleagueNotificationsBefore.items.filter((item) => item.sourceEntityId === internalDraftId)).toHaveLength(0)

    // 2. Public (`visibility: 'public'`) draft holding a synthetic pre-fix foreign-tenant recipient row
    const createPublicDraftRes = await apiRequest(request, 'POST', '/api/messages', {
      token: senderToken,
      data: {
        type: 'default',
        visibility: 'public',
        isDraft: true,
        externalEmail: QA_RECIPIENTS[0],
        subject: originalPublicSubject,
        body: originalPublicBody,
        sendViaEmail: false,
        recipients: [{ userId: sameTenantRecipientId, type: 'to' }],
      },
    })
    expect(createPublicDraftRes.status(), await createPublicDraftRes.text()).toBe(201)
    const publicDraftId = expectId(
      (await readJsonSafe<{ id?: string }>(createPublicDraftRes))?.id,
      'public legacy draft id',
    )
    createdMessages.push({ id: publicDraftId, token: senderToken })

    await withClient(async (client) => {
      const updated = await client.query(
        'update message_recipients set recipient_user_id = $1 where message_id = $2',
        [foreignUserId, publicDraftId],
      )
      expect(updated.rowCount).toBe(1)
    })

    const publicBefore = await readDraftDetail(publicDraftId)
    const publicUpdatedAt = expectId(publicBefore.updatedAt, 'public draft updatedAt')
    expect(publicBefore).toMatchObject({
      visibility: 'public',
      isDraft: true,
      status: 'draft',
      sentAt: null,
      subject: originalPublicSubject,
      body: originalPublicBody,
    })
    expect(publicBefore.recipients).toEqual([
      expect.objectContaining({ userId: foreignUserId, type: 'to' }),
    ])

    // Attempt to send public draft without replacement recipients (with mutated subject/body)
    const sendPublicWithoutReplacement = await apiRequest(request, 'PATCH', `/api/messages/${publicDraftId}`, {
      token: senderToken,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: publicUpdatedAt },
      data: {
        isDraft: false,
        subject: `Mutated public subject ${stamp}`,
        body: `Mutated public body ${stamp}`,
      },
    })
    expect(sendPublicWithoutReplacement.status(), await sendPublicWithoutReplacement.text()).toBe(400)
    expect(await readJsonSafe<Record<string, unknown>>(sendPublicWithoutReplacement)).toEqual(internalErrorBody)

    // Public draft state, body, recipients, and external participant deliveryStatus remain unchanged
    const publicAfterReject = await readDraftDetail(publicDraftId)
    expect(publicAfterReject).toMatchObject({
      visibility: 'public',
      isDraft: true,
      status: 'draft',
      sentAt: null,
      subject: originalPublicSubject,
      body: originalPublicBody,
    })
    expect(publicAfterReject.recipients).toEqual([
      expect.objectContaining({ userId: foreignUserId, type: 'to' }),
    ])
    expect(
      (publicAfterReject.externalParticipants ?? []).every((participant) => participant.deliveryStatus === null),
    ).toBe(true)
    expect(await readMessageScheduleRow(publicDraftId)).toMatchObject({
      status: 'draft',
      is_draft: true,
      sent_at: null,
      scheduled_at: null,
    })
    expect(await listMessageIds(request, senderToken, { folder: 'sent' })).not.toContain(publicDraftId)
    expect(await listMessageIds(request, senderToken, { folder: 'drafts' })).toContain(publicDraftId)

    // 3. Positive recovery: replacing recipients on the internal draft with a valid same-tenant user succeeds (200)
    const updatedInternalBody = `Recovered internal body ${stamp}`
    const sendInternalReplaced = await apiRequest(request, 'PATCH', `/api/messages/${internalDraftId}`, {
      token: senderToken,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: expectId(internalAfterReject.updatedAt, 'internal updatedAt') },
      data: {
        isDraft: false,
        body: updatedInternalBody,
        recipients: [{ userId: sameTenantRecipientId, type: 'to' }],
      },
    })
    expect(sendInternalReplaced.status(), await sendInternalReplaced.text()).toBe(200)

    const internalSent = await readDraftDetail(internalDraftId)
    expect(internalSent).toMatchObject({
      visibility: 'internal',
      isDraft: false,
      status: 'sent',
      body: updatedInternalBody,
    })
    expect(internalSent.sentAt).toBeTruthy()
    expect(internalSent.recipients).toEqual([
      expect.objectContaining({ userId: sameTenantRecipientId, type: 'to' }),
    ])
    expect(await listMessageIds(request, senderToken, { folder: 'sent' })).toContain(internalDraftId)
    expect(await listMessageIds(request, senderToken, { folder: 'drafts' })).not.toContain(internalDraftId)
    expect(await listMessageIds(request, sameTenantRecipientToken, { folder: 'inbox' })).toContain(internalDraftId)

    // Positive recovery on public draft: replacing stored recipients with [] succeeds (200) and clears foreign row
    const updatedPublicBody = `Recovered public body ${stamp}`
    const sendPublicReplaced = await apiRequest(request, 'PATCH', `/api/messages/${publicDraftId}`, {
      token: senderToken,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: expectId(publicAfterReject.updatedAt, 'public updatedAt') },
      data: {
        isDraft: false,
        body: updatedPublicBody,
        recipients: [],
      },
    })
    expect(sendPublicReplaced.status(), await sendPublicReplaced.text()).toBe(200)

    const publicSent = await readDraftDetail(publicDraftId)
    expect(publicSent).toMatchObject({
      visibility: 'public',
      isDraft: false,
      status: 'sent',
      body: updatedPublicBody,
      recipients: [],
    })
    expect(publicSent.sentAt).toBeTruthy()
    expect(await listMessageIds(request, senderToken, { folder: 'sent' })).toContain(publicDraftId)
    expect(await listMessageIds(request, senderToken, { folder: 'drafts' })).not.toContain(publicDraftId)
  })

  test('returns a scheduled message holding a legacy foreign-tenant recipient to draft without sending', async ({
    request,
  }) => {
    test.slow()
    test.skip(!(await isSchedulingAvailable(request, senderToken)), 'scheduler module is not enabled')

    const stamp = randomUUID().slice(0, 8)
    const createScheduledRes = await apiRequest(request, 'POST', '/api/messages', {
      token: senderToken,
      data: {
        type: 'default',
        visibility: 'internal',
        subject: `Legacy scheduled foreign ${stamp}`,
        body: `Scheduled body ${stamp}`,
        sendViaEmail: false,
        recipients: [{ userId: sameTenantRecipientId, type: 'to' }],
        scheduledAt: scheduledAtInMinutes(30),
      },
    })
    expect(createScheduledRes.status(), await createScheduledRes.text()).toBe(201)
    const scheduledId = expectId(
      (await readJsonSafe<{ id?: string }>(createScheduledRes))?.id,
      'scheduled legacy message id',
    )
    createdMessages.push({ id: scheduledId, token: senderToken })

    expect(await readMessageScheduleRow(scheduledId)).toMatchObject({
      status: 'scheduled',
      is_draft: true,
      sent_at: null,
    })

    // Seed a synthetic pre-fix foreign-tenant recipient row before the scheduled release tick runs
    await withClient(async (client) => {
      const updated = await client.query(
        'update message_recipients set recipient_user_id = $1 where message_id = $2',
        [foreignUserId, scheduledId],
      )
      expect(updated.rowCount).toBe(1)
    })

    await makeScheduledMessageDue(scheduledId)
    await runScheduledRelease(senderToken)

    expect(await readMessageScheduleRow(scheduledId)).toMatchObject({
      status: 'draft',
      is_draft: true,
      sent_at: null,
      scheduled_at: null,
    })
    expect(await listMessageIds(request, senderToken, { folder: 'drafts' })).toContain(scheduledId)
    expect(await listMessageIds(request, senderToken, { folder: 'scheduled' })).not.toContain(scheduledId)
    expect(await listMessageIds(request, senderToken, { folder: 'sent' })).not.toContain(scheduledId)
    expect(await listMessageIds(request, sameTenantRecipientToken, { folder: 'inbox' })).not.toContain(scheduledId)

    await expect.poll(async () => {
      const failures = await listNotifications(request, senderToken, {
        type: 'messages.scheduled_send_failed',
        pageSize: 100,
      })
      return failures.items.filter((item) => item.sourceEntityId === scheduledId).length
    }, { message: 'author is notified that scheduled send returned to draft' }).toBe(1)

    const colleagueNotifications = await listNotifications(request, sameTenantRecipientToken, {
      type: 'messages.new',
      pageSize: 100,
    })
    expect(colleagueNotifications.items.filter((item) => item.sourceEntityId === scheduledId)).toHaveLength(0)

    // Subsequent release tick leaves the returned draft untouched
    await runScheduledRelease(senderToken)
    expect(await readMessageScheduleRow(scheduledId)).toMatchObject({
      status: 'draft',
      is_draft: true,
      sent_at: null,
      scheduled_at: null,
    })
  })
})
