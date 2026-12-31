import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { deleteUserAclInDb, setUserAclInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { attendeeLookupCandidates } from '../lib/content-hash'

export const integrationMeta = {
  dependsOnModules: ['calendar_sync', 'customers'],
}

const INTERACTIONS_PATH = '/api/customers/interactions'
const PEOPLE_PATH = '/api/customers/people'

type InteractionListResponse = {
  items?: Array<{ id: string; title?: string | null }>
}

test.describe('TC-CAL-13879 hidden calendar events stay hidden when a colleague creates a matching contact', () => {
  test('blocks auto-promotion for shareEventDetails=false and private events, promotes sharing-on control, and preserves explicit owner promotion', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenScope(adminToken)
    const stamp = randomUUID().slice(0, 8)
    const password = `Qa-${randomUUID()}!8`

    const hiddenEmail = `cal-13879-hidden-${stamp}@example.test`
    const privateEmail = `cal-13879-private-${stamp}@example.test`
    const sharedEmail = `cal-13879-shared-${stamp}@example.test`

    const hiddenTitle = `Hidden Unshared Meeting ${stamp}`
    const privateTitle = `Private Event ${stamp}`
    const sharedTitle = `Shared Customer Meeting ${stamp}`

    const hiddenConnId = randomUUID()
    const sharedConnId = randomUUID()
    const hiddenLinkId = randomUUID()
    const privateLinkId = randomUUID()
    const sharedLinkId = randomUUID()
    const hiddenEventId = randomUUID()
    const privateEventId = randomUUID()
    const sharedEventId = randomUUID()

    let roleId: string | null = null
    const createdUserIds: string[] = []
    const createdPersonIds: string[] = []
    const createdInteractionIds: string[] = []

    try {
      // Create two employees in the same organization: calendar owner + colleague
      roleId = await createRoleFixture(request, adminToken, {
        tenantId,
        name: `cal-13879-${stamp}`,
      })
      const ownerEmail = `cal-owner-${stamp}@example.test`
      const colleagueEmail = `cal-colleague-${stamp}@example.test`
      const ownerUserId = await createUserFixture(request, adminToken, {
        email: ownerEmail,
        password,
        organizationId,
        roles: [roleId],
      })
      createdUserIds.push(ownerUserId)
      const colleagueUserId = await createUserFixture(request, adminToken, {
        email: colleagueEmail,
        password,
        organizationId,
        roles: [roleId],
      })
      createdUserIds.push(colleagueUserId)

      for (const userId of [ownerUserId, colleagueUserId]) {
        await setUserAclInDb({
          userId,
          tenantId,
          features: ['calendar_sync.*', 'customers.*'],
          organizations: [organizationId],
        })
      }

      const ownerToken = await getAuthToken(request, ownerEmail, password)
      const colleagueToken = await getAuthToken(request, colleagueEmail, password)

      // Seed owner's calendar connections (sharing off + sharing on) and three external events
      await withClient(async (client) => {
        await client.query(
          `insert into calendar_sync_connections
             (id, tenant_id, organization_id, user_id, channel_id, provider_key, external_calendar_id, share_event_details)
           values
             ($1, $3, $4, $5, gen_random_uuid(), 'fixture', 'hidden-cal', false),
             ($2, $3, $4, $5, gen_random_uuid(), 'fixture', 'shared-cal', true)`,
          [hiddenConnId, sharedConnId, tenantId, organizationId, ownerUserId],
        )

        const seedEvent = async (opts: {
          connId: string
          linkId: string
          eventId: string
          isPrivate: boolean
          title: string
          email: string
        }) => {
          const hashes = attendeeLookupCandidates(opts.email)
          const attendees = [
            { email: opts.email, name: 'Attendee', status: 'accepted', isOrganizer: false, isResource: false },
          ]
          await client.query(
            `insert into calendar_sync_event_links
               (id, tenant_id, organization_id, connection_id, provider_key, placement, origin,
                external_event_id, ical_uid, is_organizer, is_private, attendee_email_hashes)
             values ($1, $2, $3, $4, 'fixture', 'external', 'provider', $5, $5, true, $6, $7::text[])`,
            [opts.linkId, tenantId, organizationId, opts.connId, opts.eventId, opts.isPrivate, hashes],
          )
          await client.query(
            `insert into calendar_sync_external_events
               (id, tenant_id, organization_id, link_id, connection_id, owner_user_id, provider_key, kind,
                is_private, starts_at, ends_at, title, attendees, attendee_count)
             values ($1, $2, $3, $4, $5, $6, 'fixture', 'meeting', $7,
                     now() + interval '1 day', now() + interval '1 day 30 minutes', $8, $9::jsonb, 1)`,
            [
              opts.eventId,
              tenantId,
              organizationId,
              opts.linkId,
              opts.connId,
              ownerUserId,
              opts.isPrivate,
              opts.title,
              JSON.stringify(attendees),
            ],
          )
        }

        await seedEvent({
          connId: hiddenConnId,
          linkId: hiddenLinkId,
          eventId: hiddenEventId,
          isPrivate: false,
          title: hiddenTitle,
          email: hiddenEmail,
        })
        await seedEvent({
          connId: sharedConnId,
          linkId: privateLinkId,
          eventId: privateEventId,
          isPrivate: true,
          title: privateTitle,
          email: privateEmail,
        })
        await seedEvent({
          connId: sharedConnId,
          linkId: sharedLinkId,
          eventId: sharedEventId,
          isPrivate: false,
          title: sharedTitle,
          email: sharedEmail,
        })
      })

      // 1. Redaction controls: colleague sees redacted=true on hidden & private events, full details on shared event
      const hiddenDetailRes = await apiRequest(request, 'GET', `/api/calendar_sync/events/${hiddenEventId}`, {
        token: colleagueToken,
      })
      expect(hiddenDetailRes.status()).toBe(200)
      const hiddenDetail = await readJsonSafe<{ redacted?: boolean; title?: string }>(hiddenDetailRes)
      expect(hiddenDetail?.redacted).toBe(true)
      expect(hiddenDetail?.title).toBeUndefined()

      const privateDetailRes = await apiRequest(request, 'GET', `/api/calendar_sync/events/${privateEventId}`, {
        token: colleagueToken,
      })
      expect(privateDetailRes.status()).toBe(200)
      expect((await readJsonSafe<{ redacted?: boolean }>(privateDetailRes))?.redacted).toBe(true)

      const sharedDetailRes = await apiRequest(request, 'GET', `/api/calendar_sync/events/${sharedEventId}`, {
        token: colleagueToken,
      })
      expect(sharedDetailRes.status()).toBe(200)
      expect(await readJsonSafe<{ redacted?: boolean; title?: string }>(sharedDetailRes)).toMatchObject({
        redacted: false,
        title: sharedTitle,
      })

      // Colleague cannot manually promote the hidden event either
      const colleaguePromoteRes = await apiRequest(
        request,
        'POST',
        `/api/calendar_sync/events/${hiddenEventId}/promote`,
        { token: colleagueToken, data: {} },
      )
      expect(colleaguePromoteRes.status()).toBe(403)

      // 2. Attack + controls: colleague creates CRM contacts for hidden, private, then shared attendee emails
      const hiddenPersonId = await createPersonFixture(request, colleagueToken, {
        firstName: 'Hidden',
        lastName: stamp,
        displayName: `Hidden Attendee ${stamp}`,
        primaryEmail: hiddenEmail,
      })
      createdPersonIds.push(hiddenPersonId)

      const privatePersonId = await createPersonFixture(request, colleagueToken, {
        firstName: 'Private',
        lastName: stamp,
        displayName: `Private Attendee ${stamp}`,
        primaryEmail: privateEmail,
      })
      createdPersonIds.push(privatePersonId)

      const sharedPersonId = await createPersonFixture(request, colleagueToken, {
        firstName: 'Shared',
        lastName: stamp,
        displayName: `Shared Attendee ${stamp}`,
        primaryEmail: sharedEmail,
      })
      createdPersonIds.push(sharedPersonId)

      // 3. Wait for live subscriber + promote worker to process the positive (sharing-on) control
      let sharedInteractionId: string | null = null
      await expect
        .poll(
          async () => {
            const res = await apiRequest(
              request,
              'GET',
              `${INTERACTIONS_PATH}?entityId=${sharedPersonId}&includeLinked=true`,
              { token: colleagueToken },
            )
            if (res.status() !== 200) return null
            const body = await readJsonSafe<InteractionListResponse>(res)
            const match = body?.items?.find((item) => item.title === sharedTitle)
            if (match?.id) sharedInteractionId = match.id
            return match?.title ?? null
          },
          { message: 'Expected sharing-on control event to auto-promote after creating matching contact' },
        )
        .toBe(sharedTitle)

      if (sharedInteractionId) createdInteractionIds.push(sharedInteractionId)

      // 4. Verify sharing-off event was NOT auto-promoted and remains hidden from colleague
      const hiddenInteractionsRes = await apiRequest(
        request,
        'GET',
        `${INTERACTIONS_PATH}?entityId=${hiddenPersonId}&includeLinked=true`,
        { token: colleagueToken },
      )
      expect(hiddenInteractionsRes.status()).toBe(200)
      const hiddenInteractions = await readJsonSafe<InteractionListResponse>(hiddenInteractionsRes)
      expect(hiddenInteractions?.items ?? []).toEqual([])

      // 5. Verify private control event was NOT auto-promoted either
      const privateInteractionsRes = await apiRequest(
        request,
        'GET',
        `${INTERACTIONS_PATH}?entityId=${privatePersonId}&includeLinked=true`,
        { token: colleagueToken },
      )
      expect(privateInteractionsRes.status()).toBe(200)
      const privateInteractions = await readJsonSafe<InteractionListResponse>(privateInteractionsRes)
      expect(privateInteractions?.items ?? []).toEqual([])

      // Confirm DB links for hidden & private events remain external (not promoted)
      await withClient(async (client) => {
        const res = await client.query<{ id: string; placement: string; interaction_id: string | null }>(
          `select id, placement, interaction_id
           from calendar_sync_event_links
           where id = any($1::uuid[]) and tenant_id = $2 and organization_id = $3`,
          [[hiddenLinkId, privateLinkId], tenantId, organizationId],
        )
        expect(res.rows).toHaveLength(2)
        for (const row of res.rows) {
          expect(row.placement).toBe('external')
          expect(row.interaction_id).toBeNull()
        }
      })

      // Confirm colleague still sees redacted=true on the hidden event
      const hiddenAfterRes = await apiRequest(request, 'GET', `/api/calendar_sync/events/${hiddenEventId}`, {
        token: colleagueToken,
      })
      expect(hiddenAfterRes.status()).toBe(200)
      expect((await readJsonSafe<{ redacted?: boolean; title?: string }>(hiddenAfterRes))?.redacted).toBe(true)

      // 6. Explicit owner manual promotion of their own unshared event still succeeds
      const ownerPromoteRes = await apiRequest(
        request,
        'POST',
        `/api/calendar_sync/events/${hiddenEventId}/promote`,
        { token: ownerToken, data: { entityId: hiddenPersonId } },
      )
      expect(ownerPromoteRes.status()).toBe(200)
      const manualInteractionId = expectId(
        (await readJsonSafe<{ interactionId?: unknown }>(ownerPromoteRes))?.interactionId,
        'Manually promoted interaction id',
      )
      createdInteractionIds.push(manualInteractionId)
    } finally {
      const cleanupInteractionIds = new Set(createdInteractionIds)
      for (const personId of createdPersonIds) {
        try {
          const res = await apiRequest(
            request,
            'GET',
            `${INTERACTIONS_PATH}?entityId=${personId}&includeLinked=true`,
            { token: adminToken },
          )
          if (res.status() === 200) {
            const body = await readJsonSafe<InteractionListResponse>(res)
            for (const item of body?.items ?? []) {
              if (item.id) cleanupInteractionIds.add(item.id)
            }
          }
        } catch {
          // Best-effort discovery before teardown
        }
      }
      try {
        await withClient(async (client) => {
          await client.query(
            'delete from calendar_sync_connections where id = any($1::uuid[]) and tenant_id = $2 and organization_id = $3',
            [[hiddenConnId, sharedConnId], tenantId, organizationId],
          )
          if (cleanupInteractionIds.size > 0) {
            await client.query(
              'delete from calendar_sync_interaction_statuses where interaction_id = any($1::uuid[]) and tenant_id = $2 and organization_id = $3',
              [[...cleanupInteractionIds], tenantId, organizationId],
            )
          }
        })
      } catch {
        // Continue best-effort API teardown
      }
      for (const interactionId of cleanupInteractionIds) {
        await deleteEntityIfExists(request, adminToken, INTERACTIONS_PATH, interactionId).catch(() => {})
      }
      for (const personId of createdPersonIds) {
        await deleteEntityIfExists(request, adminToken, PEOPLE_PATH, personId).catch(() => {})
      }
      for (const userId of createdUserIds) {
        await deleteUserAclInDb(userId).catch(() => {})
        await deleteUserIfExists(request, adminToken, userId).catch(() => {})
      }
      await deleteRoleIfExists(request, adminToken, roleId).catch(() => {})
    }
  })
})
