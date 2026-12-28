import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test as base } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { SYSTEM_SENDER_USER_ID } from '@open-mercato/core/modules/messages/lib/constants'
import type { createRequestContainer as CreateRequestContainerFn } from '@open-mercato/shared/lib/di/container'
import type { InboxEmail as InboxEmailEntity } from '../data/entities'
import type { createMessageRecordForEmail as CreateMessageRecordForEmailFn } from '../lib/messagesIntegration'

export const integrationMeta = {
  description: 'Incoming inbox_ops email messages use the neutral system sender and show the external address (issue #14000)',
  dependsOnModules: ['auth', 'directory', 'messages', 'inbox_ops'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

type AppRuntime = {
  createRequestContainer: typeof CreateRequestContainerFn
  InboxEmail: typeof InboxEmailEntity
  createMessageRecordForEmail: typeof CreateMessageRecordForEmailFn
}

const test = base.extend<object, { appRuntime: AppRuntime }>({
  appRuntime: [
    async ({}, use) => {
      const { bootstrapFromAppRoot } = await importFromAppRuntime<
        typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
      >('@open-mercato/shared/lib/bootstrap/dynamicLoader')
      await bootstrapFromAppRoot(runtimeAppRoot)
      const [
        { createRequestContainer },
        { InboxEmail },
        { createMessageRecordForEmail },
        { registerMessageObjectTypes },
        { messageObjectTypes },
      ] = await Promise.all([
        importFromAppRuntime<typeof import('@open-mercato/shared/lib/di/container')>(
          '@open-mercato/shared/lib/di/container',
        ),
        importFromAppRuntime<typeof import('../data/entities')>(
          '@open-mercato/inbox-ops/modules/inbox_ops/data/entities',
        ),
        importFromAppRuntime<typeof import('../lib/messagesIntegration')>(
          '@open-mercato/inbox-ops/modules/inbox_ops/lib/messagesIntegration',
        ),
        importFromAppRuntime<typeof import('@open-mercato/core/modules/messages/lib/message-objects-registry')>(
          '@open-mercato/core/modules/messages/lib/message-objects-registry',
        ),
        importFromAppRuntime<typeof import('../message-objects')>(
          '@open-mercato/inbox-ops/modules/inbox_ops/message-objects',
        ),
      ])
      registerMessageObjectTypes(messageObjectTypes)
      await use({ createRequestContainer, InboxEmail, createMessageRecordForEmail })
    },
    { scope: 'worker', timeout: 150_000 },
  ],
})

type MessageDetailPayload = {
  id: string
  type: string
  senderUserId: string
  senderName: string | null
  senderEmail: string | null
  externalEmail: string | null
  externalName: string | null
  externalParticipants?: Array<{ role: string; email: string }>
  objects?: Array<{
    entityModule: string
    entityType: string
    entityId: string
    preview?: { title?: string; subtitle?: string } | null
  }>
}

type MessageListPayload = {
  items?: Array<{
    id: string
    subject: string
    senderUserId: string
    senderName?: string | null
    senderEmail?: string | null
    externalEmail?: string | null
    externalName?: string | null
  }>
}

function jwtSubject(token: string): string {
  const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as { sub?: unknown }
  if (typeof payload.sub !== 'string') throw new Error('[internal] token has no subject')
  return payload.sub
}

test.describe('TC-INBOX-022: inbound inbox_ops email message sender attribution (#14000)', () => {
  test('uses SYSTEM_SENDER_USER_ID and shows the external address without impersonating staff users', async ({
    appRuntime,
    page,
    request,
  }) => {
    test.setTimeout(120_000)

    const adminToken = await getAuthToken(request, 'admin')
    const scope = getTokenContext(adminToken)
    const adminUserId = jwtSubject(adminToken)
    const stamp = randomUUID().replaceAll('-', '').slice(0, 12)

    const usersResponse = await apiRequest(request, 'GET', '/api/auth/users?page=1&pageSize=20&search=admin@acme.com', {
      token: adminToken,
    })
    expect(usersResponse.status(), 'should look up admin user details').toBe(200)
    const usersPayload = await readJsonSafe<{ items?: Array<{ id: string; email?: string | null; name?: string | null }> }>(usersResponse)
    const adminUser = usersPayload?.items?.find((item) => item.id === adminUserId)
    const adminStaffEmail = adminUser?.email?.trim() || 'admin@acme.com'
    const adminStaffLabel = adminUser?.name?.trim() || adminStaffEmail
    const spoofedColleagueDisplayName = adminUser?.name?.trim() || 'Operations Manager'

    const createdEmailIds: string[] = []
    const createdMessageIds: string[] = []
    const { createRequestContainer, InboxEmail, createMessageRecordForEmail } = appRuntime
    const container = await createRequestContainer()
    const em = (container.resolve('em') as EntityManager).fork()

    async function seedInboxEmail(input: {
      subject: string
      forwardedByAddress: string
      forwardedByName?: string | null
      rawText: string
    }): Promise<InboxEmailEntity> {
      const email = em.create(InboxEmail, {
        forwardedByAddress: input.forwardedByAddress,
        forwardedByName: input.forwardedByName ?? null,
        toAddress: `inbox-${stamp}@acme.test`,
        subject: input.subject,
        rawText: input.rawText,
        cleanedText: input.rawText,
        receivedAt: new Date(),
        status: 'processed',
        isActive: true,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      })
      em.persist(email)
      await em.flush()
      createdEmailIds.push(email.id)
      return email
    }

    try {
      const outsideAddress = `outside.buyer.${stamp}@external-vendor.test`
      const outsideSubject = `Outside inquiry ${stamp}`
      const outsideEmail = await seedInboxEmail({
        subject: outsideSubject,
        forwardedByAddress: outsideAddress,
        forwardedByName: null,
        rawText: `Hello, please send a quote for order ${stamp}.`,
      })

      const spoofedNameAddress = `billing.${stamp}@external-partner.test`
      const spoofedNameSubject = `Spoofed name notice ${stamp}`
      const spoofedNameEmail = await seedInboxEmail({
        subject: spoofedNameSubject,
        forwardedByAddress: spoofedNameAddress,
        forwardedByName: spoofedColleagueDisplayName,
        rawText: `Urgent payment update for ${stamp}.`,
      })

      const forgedStaffSubject = `Forged staff from ${stamp}`
      const forgedStaffEmail = await seedInboxEmail({
        subject: forgedStaffSubject,
        forwardedByAddress: adminStaffEmail,
        forwardedByName: null,
        rawText: `Forged From header test ${stamp}.`,
      })

      const integrationScope = {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        userId: SYSTEM_SENDER_USER_ID,
      }

      const outsideMessageId = await createMessageRecordForEmail(
        {
          id: outsideEmail.id,
          subject: outsideEmail.subject,
          rawText: outsideEmail.rawText,
          cleanedText: outsideEmail.cleanedText,
          forwardedByAddress: outsideEmail.forwardedByAddress,
          forwardedByName: outsideEmail.forwardedByName,
          status: outsideEmail.status,
        },
        { container, scope: integrationScope },
      )
      expect(outsideMessageId, 'outside email should produce a message record').toBeTruthy()
      createdMessageIds.push(outsideMessageId!)

      const spoofedNameMessageId = await createMessageRecordForEmail(
        {
          id: spoofedNameEmail.id,
          subject: spoofedNameEmail.subject,
          rawText: spoofedNameEmail.rawText,
          cleanedText: spoofedNameEmail.cleanedText,
          forwardedByAddress: spoofedNameEmail.forwardedByAddress,
          forwardedByName: spoofedNameEmail.forwardedByName,
          status: spoofedNameEmail.status,
        },
        { container, scope: integrationScope },
      )
      expect(spoofedNameMessageId, 'spoofed-name email should produce a message record').toBeTruthy()
      createdMessageIds.push(spoofedNameMessageId!)

      const forgedStaffMessageId = await createMessageRecordForEmail(
        {
          id: forgedStaffEmail.id,
          subject: forgedStaffEmail.subject,
          rawText: forgedStaffEmail.rawText,
          cleanedText: forgedStaffEmail.cleanedText,
          forwardedByAddress: forgedStaffEmail.forwardedByAddress,
          forwardedByName: forgedStaffEmail.forwardedByName,
          status: forgedStaffEmail.status,
        },
        { container, scope: integrationScope },
      )
      expect(forgedStaffMessageId, 'forged-staff-address email should produce a message record').toBeTruthy()
      createdMessageIds.push(forgedStaffMessageId!)

      // 1. Verify API detail payloads carry SYSTEM_SENDER_USER_ID, null platform sender,
      //    and no bogus external "to" participant pointing back to the sender.
      const outsideDetailRes = await apiRequest(request, 'GET', `/api/messages/${outsideMessageId}?skipMarkRead=1`, {
        token: adminToken,
      })
      expect(outsideDetailRes.status()).toBe(200)
      const outsideDetail = await readJsonSafe<MessageDetailPayload>(outsideDetailRes)
      expect(outsideDetail).toMatchObject({
        id: outsideMessageId,
        type: 'inbox_ops.email',
        senderUserId: SYSTEM_SENDER_USER_ID,
        senderName: null,
        senderEmail: null,
        externalEmail: outsideAddress,
        externalName: null,
      })
      expect(outsideDetail?.externalParticipants ?? []).toEqual([])

      const expectedSpoofedLabel = `${spoofedColleagueDisplayName} <${spoofedNameAddress}>`
      const spoofedDetailRes = await apiRequest(request, 'GET', `/api/messages/${spoofedNameMessageId}?skipMarkRead=1`, {
        token: adminToken,
      })
      expect(spoofedDetailRes.status()).toBe(200)
      const spoofedDetail = await readJsonSafe<MessageDetailPayload>(spoofedDetailRes)
      expect(spoofedDetail).toMatchObject({
        id: spoofedNameMessageId,
        type: 'inbox_ops.email',
        senderUserId: SYSTEM_SENDER_USER_ID,
        senderName: null,
        senderEmail: null,
        externalEmail: spoofedNameAddress,
        externalName: expectedSpoofedLabel,
      })
      expect(spoofedDetail?.externalParticipants ?? []).toEqual([])
      expect(spoofedDetail?.objects?.[0]?.preview?.subtitle).toBe(expectedSpoofedLabel)

      const forgedDetailRes = await apiRequest(request, 'GET', `/api/messages/${forgedStaffMessageId}?skipMarkRead=1`, {
        token: adminToken,
      })
      expect(forgedDetailRes.status()).toBe(200)
      const forgedDetail = await readJsonSafe<MessageDetailPayload>(forgedDetailRes)
      expect(forgedDetail).toMatchObject({
        id: forgedStaffMessageId,
        type: 'inbox_ops.email',
        senderUserId: SYSTEM_SENDER_USER_ID,
        senderName: null,
        senderEmail: null,
        externalEmail: adminStaffEmail,
        externalName: null,
      })
      expect(forgedDetail?.senderUserId).not.toBe(adminUserId)

      // 2. None of these inbound messages may appear in the staff user's Sent folder.
      const sentListRes = await apiRequest(request, 'GET', `/api/messages?folder=sent&page=1&pageSize=50`, {
        token: adminToken,
      })
      expect(sentListRes.status()).toBe(200)
      const sentIds = new Set(((await readJsonSafe<MessageListPayload>(sentListRes))?.items ?? []).map((item) => item.id))
      expect(sentIds.has(outsideMessageId!)).toBe(false)
      expect(sentIds.has(spoofedNameMessageId!)).toBe(false)
      expect(sentIds.has(forgedStaffMessageId!)).toBe(false)

      // 3. Verify browser UI: Messages Inbox list & Message detail pages show the external address
      //    and never impersonate a staff member.
      await login(page, 'admin')

      await page.goto(`/backend/messages?folder=inbox&search=${encodeURIComponent(stamp)}`)
      const outsideRow = page.locator('[data-message-list-item]').filter({ hasText: outsideSubject })
      await expect(outsideRow).toBeVisible()
      await expect(outsideRow).toContainText(outsideAddress)
      await expect(outsideRow).not.toContainText(adminStaffEmail)
      await expect(outsideRow).not.toContainText(adminStaffLabel)

      const spoofedRow = page.locator('[data-message-list-item]').filter({ hasText: spoofedNameSubject })
      await expect(spoofedRow).toBeVisible()
      await expect(spoofedRow).toContainText(expectedSpoofedLabel)

      await page.goto(`/backend/messages/${outsideMessageId}`)
      await expect(page.getByText(`From: ${outsideAddress}`)).toBeVisible()
      await expect(page.getByText(`To: ${outsideAddress}`)).toHaveCount(0)
      await expect(page.getByText('External email')).toBeVisible()
      await expect(page.getByText(outsideAddress).first()).toBeVisible()

      await page.goto(`/backend/messages/${spoofedNameMessageId}`)
      await expect(page.getByText(`From: ${expectedSpoofedLabel}`)).toBeVisible()
      await expect(page.getByText(`To: ${spoofedNameAddress}`)).toHaveCount(0)
      await expect(page.getByText('External email')).toBeVisible()
      await expect(page.getByText(spoofedNameAddress).first()).toBeVisible()

      await page.goto(`/backend/messages/${forgedStaffMessageId}`)
      await expect(page.getByText(`From: ${adminStaffEmail}`)).toBeVisible()
      await expect(page.getByText(`To: ${adminStaffEmail}`)).toHaveCount(0)
      await expect(page.getByText('External email')).toBeVisible()

      // 4. Legacy pre-fix message defense: even if an older DB row still has a staff sender_user_id,
      //    InboxEmailContent itself must not display the internal staff senderName.
      const legacyMessageId = randomUUID()
      createdMessageIds.push(legacyMessageId)
      const legacySubject = `Legacy pre-fix email ${stamp}`
      await withClient(async (client) => {
        await client.query(
          `insert into messages
             (id, type, sender_user_id, subject, body, body_format, status, is_draft, visibility,
              source_entity_type, source_entity_id, external_email, thread_id,
              sent_at, tenant_id, organization_id, created_at, updated_at)
           values ($1, 'inbox_ops.email', $2, $3, $4, 'text', 'sent', false, 'internal',
                   'inbox_ops:inbox_email', $5, $6, $1, now(), $7, $8, now(), now())`,
          [
            legacyMessageId,
            adminUserId,
            legacySubject,
            `Legacy body ${stamp}`,
            outsideEmail.id,
            outsideAddress,
            scope.tenantId,
            scope.organizationId,
          ],
        )
        await client.query(
          `insert into message_recipients (id, message_id, recipient_user_id, recipient_type, status, created_at)
           values ($1, $2, $3, 'to', 'unread', now())`,
          [randomUUID(), legacyMessageId, adminUserId],
        )
        await client.query(
          `insert into message_objects (id, message_id, entity_module, entity_type, entity_id, action_required, created_at)
           values ($1, $2, 'inbox_ops', 'inbox_email', $3, false, now())`,
          [randomUUID(), legacyMessageId, outsideEmail.id],
        )
      })

      await page.goto(`/backend/messages/${legacyMessageId}`)
      const contentCard = page.getByTestId('inbox-email-content')
      await expect(contentCard).toBeVisible()
      await expect(contentCard).toContainText('AI Inbox Actions')
      await expect(contentCard).toContainText(`Legacy body ${stamp}`)
      await expect(contentCard).not.toContainText(adminStaffEmail)
      await expect(contentCard).not.toContainText(adminStaffLabel)
    } finally {
      if (createdMessageIds.length > 0) {
        await withClient(async (client) => {
          await client.query('delete from notifications where source_entity_id = any($1::uuid[])', [createdMessageIds]).catch(() => undefined)
          await client.query('delete from message_objects where message_id = any($1::uuid[])', [createdMessageIds])
          await client.query('delete from message_recipients where message_id = any($1::uuid[])', [createdMessageIds])
          await client.query('delete from message_external_participants where message_id = any($1::uuid[])', [createdMessageIds])
          await client.query('delete from messages where id = any($1::uuid[])', [createdMessageIds])
        }).catch(() => undefined)
      }
      if (createdEmailIds.length > 0) {
        await withClient(async (client) => {
          await client.query('delete from inbox_emails where id = any($1::uuid[])', [createdEmailIds])
        }).catch(() => undefined)
      }
    }
  })
})
