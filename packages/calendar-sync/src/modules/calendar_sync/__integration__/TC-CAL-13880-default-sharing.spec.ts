import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteUserAclInDb, setUserAclInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

export const integrationMeta = {
  dependsOnModules: ['calendar_sync', 'communication_channels'],
}

type ConnectionItem = {
  id: string
  shareEventDetails: boolean
  updatedAt: string
}

type ExternalEventListItem = {
  id: string
  kind: string
  redacted: boolean
  title?: string | null
  location?: string | null
  meetingUrl?: string | null
  attendeeCount?: number
}

type ExternalEventDetail = {
  redacted: boolean
  title?: string | null
  description?: string | null
  location?: string | null
  meetingUrl?: string | null
  organizerEmail?: string | null
  attendees?: unknown[]
}

test.describe('TC-CAL-13880 calendar_sync fail-closed share_event_details default and connect copy', () => {
  test('redacts new connection external events to Busy for teammates by default until owner enables sharing', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenScope(adminToken)
    const stamp = randomUUID()
    const password = `Qa-${stamp}!8`
    let roleId: string | null = null
    const createdUsers: string[] = []
    const connectionId = randomUUID()
    const linkId = randomUUID()
    const eventId = randomUUID()
    const startsAt = new Date(Date.now() + 2 * 3600 * 1000)
    const endsAt = new Date(startsAt.getTime() + 45 * 60 * 1000)

    try {
      roleId = await createRoleFixture(request, adminToken, { tenantId, name: `cal-13880-${stamp}` })
      const ownerEmail = `cal-owner-${stamp}@example.test`
      const colleagueEmail = `cal-colleague-${stamp}@example.test`
      const ownerUserId = await createUserFixture(request, adminToken, {
        email: ownerEmail,
        password,
        organizationId,
        roles: [roleId],
      })
      createdUsers.push(ownerUserId)
      const colleagueUserId = await createUserFixture(request, adminToken, {
        email: colleagueEmail,
        password,
        organizationId,
        roles: [roleId],
      })
      createdUsers.push(colleagueUserId)

      await setUserAclInDb({
        userId: ownerUserId,
        tenantId,
        features: ['calendar_sync.connect', 'calendar_sync.view'],
        organizations: [organizationId],
      })
      await setUserAclInDb({
        userId: colleagueUserId,
        tenantId,
        features: ['calendar_sync.view'],
        organizations: [organizationId],
      })

      const ownerToken = await getAuthToken(request, ownerEmail, password)
      const colleagueToken = await getAuthToken(request, colleagueEmail, password)

      // Insert a new connection WITHOUT specifying share_event_details so the DB default applies.
      await withClient(async (client) => {
        await client.query(
          `insert into calendar_sync_connections
             (id, tenant_id, organization_id, user_id, channel_id, provider_key, external_calendar_id)
           values ($1, $2, $3, $4, gen_random_uuid(), 'fixture', 'primary')`,
          [connectionId, tenantId, organizationId, ownerUserId],
        )
        await client.query(
          `insert into calendar_sync_event_links
             (id, tenant_id, organization_id, connection_id, provider_key, placement, origin, external_event_id, ical_uid, is_organizer)
           values ($1, $2, $3, $4, 'fixture', 'external', 'provider', $5, $5, true)`,
          [linkId, tenantId, organizationId, connectionId, eventId],
        )
        await client.query(
          `insert into calendar_sync_external_events
             (id, tenant_id, organization_id, link_id, connection_id, owner_user_id, provider_key, kind,
              is_private, starts_at, ends_at, title, description, location, meeting_url, organizer_email, attendees, attendee_count)
           values ($1, $2, $3, $4, $5, $6, 'fixture', 'meeting',
                   false, $7, $8, 'Personal Dentist Appointment', 'Confidential personal note',
                   'Clinic 4B', 'https://meet.example.test/personal', $9,
                   '[{"email":"doctor@example.test","name":"Dr. Smith","status":"accepted","isOrganizer":false,"isResource":false}]'::jsonb, 1)`,
          [eventId, tenantId, organizationId, linkId, connectionId, ownerUserId, startsAt, endsAt, ownerEmail],
        )
      })

      // 1. Owner's new connection defaults to shareEventDetails: false
      const connListRes = await apiRequest(request, 'GET', '/api/calendar_sync/connections', { token: ownerToken })
      expect(connListRes.status()).toBe(200)
      const connList = await readJsonSafe<{ items?: ConnectionItem[] }>(connListRes)
      const conn = connList?.items?.find((item) => item.id === connectionId)
      expect(conn).toBeTruthy()
      expect(conn?.shareEventDetails).toBe(false)

      // 2. Colleague in the same org sees only Busy (redacted) in list and detail APIs
      const from = new Date(startsAt.getTime() - 3600 * 1000).toISOString()
      const to = new Date(endsAt.getTime() + 3600 * 1000).toISOString()
      const listRes = await apiRequest(
        request,
        'GET',
        `/api/calendar_sync/events?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&ownerUserId=${encodeURIComponent(ownerUserId)}`,
        { token: colleagueToken },
      )
      expect(listRes.status()).toBe(200)
      const listBody = await readJsonSafe<{ items?: ExternalEventListItem[] }>(listRes)
      const colleagueItem = listBody?.items?.find((item) => item.id === eventId)
      expect(colleagueItem).toBeTruthy()
      expect(colleagueItem?.kind).toBe('busy')
      expect(colleagueItem?.redacted).toBe(true)
      expect(colleagueItem?.title).toBeUndefined()
      expect(colleagueItem?.location).toBeUndefined()
      expect(colleagueItem?.meetingUrl).toBeUndefined()

      const colleagueDetailRes = await apiRequest(request, 'GET', `/api/calendar_sync/events/${eventId}`, {
        token: colleagueToken,
      })
      expect(colleagueDetailRes.status()).toBe(200)
      const colleagueDetail = await readJsonSafe<ExternalEventDetail>(colleagueDetailRes)
      expect(colleagueDetail).toEqual({ redacted: true })

      // 3. Owner still sees their own full details
      const ownerDetailRes = await apiRequest(request, 'GET', `/api/calendar_sync/events/${eventId}`, {
        token: ownerToken,
      })
      expect(ownerDetailRes.status()).toBe(200)
      const ownerDetail = await readJsonSafe<ExternalEventDetail>(ownerDetailRes)
      expect(ownerDetail?.redacted).toBe(false)
      expect(ownerDetail?.title).toBe('Personal Dentist Appointment')
      expect(ownerDetail?.description).toBe('Confidential personal note')

      // 4. Once owner opts into Share event details, colleague can see non-private details
      const enableRes = await apiRequest(request, 'PUT', '/api/calendar_sync/connections', {
        token: ownerToken,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: conn!.updatedAt },
        data: { id: connectionId, shareEventDetails: true },
      })
      expect(enableRes.status()).toBe(200)

      const colleagueAfterRes = await apiRequest(request, 'GET', `/api/calendar_sync/events/${eventId}`, {
        token: colleagueToken,
      })
      expect(colleagueAfterRes.status()).toBe(200)
      const colleagueAfter = await readJsonSafe<ExternalEventDetail>(colleagueAfterRes)
      expect(colleagueAfter?.redacted).toBe(false)
      expect(colleagueAfter?.title).toBe('Personal Dentist Appointment')
      expect(colleagueAfter?.location).toBe('Clinic 4B')
    } finally {
      await withClient(async (client) => {
        await client.query(
          'delete from calendar_sync_connections where id = $1 and tenant_id = $2 and organization_id = $3',
          [connectionId, tenantId, organizationId],
        )
      })
      for (const userId of createdUsers) {
        await deleteUserAclInDb(userId)
        await deleteUserIfExists(request, adminToken, userId)
      }
      await deleteRoleIfExists(request, adminToken, roleId)
    }
  })

  test('displays accurate fail-closed connect dialog copy and unchecked Share event details toggle for new connections', async ({
    page,
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId, userId } = getTokenScope(adminToken)
    const connectionId = randomUUID()
    const pageErrors: string[] = []
    let routedProviders = false
    page.on('pageerror', (err) => pageErrors.push(err.message))

    try {
      await withClient(async (client) => {
        await client.query(
          `insert into calendar_sync_connections
             (id, tenant_id, organization_id, user_id, channel_id, provider_key, external_calendar_id)
           values ($1, $2, $3, $4, gen_random_uuid(), 'google_calendar', 'primary-13880@example.test')`,
          [connectionId, tenantId, organizationId, userId],
        )
      })

      const providersRes = await apiRequest(request, 'GET', '/api/calendar_sync/providers', { token: adminToken })
      expect(providersRes.status()).toBe(200)
      const providersBody = await readJsonSafe<{ items?: Array<{ providerKey: string }> }>(providersRes)
      const hasRealProviders = Array.isArray(providersBody?.items) && providersBody.items.length > 0
      if (!hasRealProviders) {
        routedProviders = true
        await page.route('**/api/calendar_sync/providers', (route) =>
          route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              items: [
                {
                  providerKey: 'fixture_calendar',
                  suiteLabelKey: 'Fixture Suite',
                  labelKey: 'Fixture Calendar',
                  integrationId: 'channel_fixture_calendar',
                  availability: 'ready',
                },
              ],
            }),
          }),
        )
      }

      await login(page, 'admin')
      await page.goto('/backend/profile/calendar-sync')
      await expect(page.getByRole('heading', { name: /Calendar Hub/i }).first()).toBeVisible({ timeout: 15_000 })

      // Verify the newly inserted connection renders with Share event details OFF by default
      const connCard = page.getByTestId(`calendar-connection-card-${connectionId}`)
      await expect(connCard).toBeVisible({ timeout: 15_000 })
      const shareSwitch = connCard.getByRole('switch', { name: /Share event details/i })
      await expect(shareSwitch).toHaveAttribute('aria-checked', 'false')
      await expect(connCard).toContainText(/When off \(default\), your external calendar events show as Busy to teammates\./i)

      // Open connect dialog and verify consent copy (real Google Calendar widget when enabled, else fallback)
      const connectBtn = page.getByRole('button', { name: /Connect calendar/i }).first()
      await expect(connectBtn).toBeVisible()
      await connectBtn.click()
      const picker = page.getByTestId('calendar-provider-picker-dialog')
      await expect(picker).toBeVisible({ timeout: 10_000 })
      await picker.getByRole('button', { name: /Select/i }).first().click()
      const consentDialog = page.getByTestId('calendar-provider-consent-dialog')
      await expect(consentDialog).toBeVisible({ timeout: 10_000 })
      await expect(consentDialog).toContainText(
        /Teammates see Busy for external calendar events by default until you enable "Share event details" in settings\./i,
      )

      expect(pageErrors).toEqual([])
    } finally {
      if (routedProviders) {
        await page.unroute('**/api/calendar_sync/providers')
      }
      await withClient(async (client) => {
        await client.query(
          'delete from calendar_sync_connections where id = $1 and tenant_id = $2 and organization_id = $3',
          [connectionId, tenantId, organizationId],
        )
      })
    }
  })
})
