import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { deleteUserAclInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'calendar_sync', 'communication_channels', 'customers'],
}

const ALL_ORGS = '__all__'
const SETTINGS_PATH = '/api/calendar_sync/settings'
const CONNECTIONS_PATH = '/api/calendar_sync/connections'
const CONNECTIONS_RUN_PATH = '/api/calendar_sync/connections/run'
const EVENTS_PATH = '/api/calendar_sync/events'
const PROVIDERS_PATH = '/api/calendar_sync/providers'
const SETUPS_PATH = '/api/calendar_sync/setups'
const SETUPS_RETRY_PATH = '/api/calendar_sync/setups/retry'
const PEOPLE_PATH = '/api/customers/people'
const INTERACTIONS_PATH = '/api/customers/interactions'

function getSetCookieHeaders(response: APIResponse): string[] {
  return response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value)
}

function hasExpiredSelectedOrgCookie(response: APIResponse): boolean {
  return getSetCookieHeaders(response).some(
    (value) => value.includes('om_selected_org=;') && value.includes('Max-Age=0'),
  )
}

function orgCookie(orgId: string): Record<string, string> {
  return { Cookie: `om_selected_org=${encodeURIComponent(orgId)}` }
}

async function createPersonAndMeetingInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  stamp: string,
  label: string,
): Promise<{ personId: string; interactionId: string; email: string }> {
  const email = `cal-scope-${label}-${stamp}@example.test`
  const personRes = await apiRequestWithSelectedOrg(request, 'POST', PEOPLE_PATH, {
    token,
    selectedOrgId: organizationId,
    data: {
      firstName: 'CalScope',
      lastName: `${label}-${stamp}`,
      displayName: `CalScope ${label} ${stamp}`,
      primaryEmail: email,
    },
  })
  expect(personRes.status(), `create person in ${organizationId}`).toBe(201)
  const personId = expectId((await readJsonSafe<{ id?: string }>(personRes))?.id, 'person id')

  const interactionRes = await apiRequestWithSelectedOrg(request, 'POST', INTERACTIONS_PATH, {
    token,
    selectedOrgId: organizationId,
    data: {
      entityId: personId,
      interactionType: 'meeting',
      title: `Meeting ${label} ${stamp}`,
      scheduledAt: new Date(Date.now() + 3 * 3600 * 1000).toISOString(),
      durationMinutes: 30,
    },
  })
  expect(interactionRes.status(), `create meeting in ${organizationId}`).toBe(201)
  const interactionId = expectId((await readJsonSafe<{ id?: string }>(interactionRes))?.id, 'interaction id')

  return { personId, interactionId, email }
}

test.describe('TC-CALENDAR-SYNC-AUTHORIZED-ORG-SCOPE: calendar_sync fail-closed authorized organization scope', () => {
  test('enforces authorized org scope, blocks cross-org home-org fallback, clears rejected cookies on GET, rejects __all__/empty/forged body orgId', async ({
    request,
  }) => {
    const suffix = randomUUID().slice(0, 8)
    const password = `QaCalScope1!${suffix}`
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenScope(superadminToken)

    const organizationIds: string[] = []
    const roleIds: string[] = []
    const userIds: string[] = []
    const channelIds: string[] = []
    const connectionIds: string[] = []
    const eventLinkIds: string[] = []
    const externalEventIds: string[] = []
    const createdPeople: Array<{ id: string; organizationId: string }> = []
    const createdInteractions: Array<{ id: string; organizationId: string }> = []

    try {
      const orgAId = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA CalSync AuthScope Org A ${suffix}`,
      })
      organizationIds.push(orgAId)
      const orgBId = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA CalSync AuthScope Org B ${suffix}`,
      })
      organizationIds.push(orgBId)
      const orgCId = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA CalSync AuthScope Org C ${suffix}`,
      })
      organizationIds.push(orgCId)

      // Actor 1 (split feature-scope): Home org = Org A; calendar_sync + interactions ONLY in Org B, unrelated feature in Org A.
      const orgBRoleName = `qa_calsync_scope_b_${suffix}`
      const orgARoleName = `qa_calsync_scope_a_unrelated_${suffix}`
      const orgBRoleId = await createRoleFixture(request, superadminToken, { tenantId, name: orgBRoleName })
      roleIds.push(orgBRoleId)
      const orgARoleId = await createRoleFixture(request, superadminToken, { tenantId, name: orgARoleName })
      roleIds.push(orgARoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgBRoleId,
        features: [
          'calendar_sync.connect',
          'calendar_sync.view',
          'calendar_sync.configure',
          'customers.interactions.view',
          'customers.interactions.manage',
        ],
        organizations: [orgBId],
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgARoleId,
        features: ['customers.people.view'],
        organizations: [orgAId],
      })
      const splitEmail = `qa-calsync-split-${suffix}@acme.com`
      const splitUserId = await createUserFixture(request, superadminToken, {
        email: splitEmail,
        password,
        organizationId: orgAId,
        roles: [orgBRoleName, orgARoleName],
        name: 'QA CalSync Split Actor',
      })
      userIds.push(splitUserId)
      const splitToken = await getAuthToken(request, splitEmail, password)

      // Actor 2 (dual-org): Home org = Org A; calendar_sync.* in [Org A, Org B] (NOT Org C).
      const dualRoleName = `qa_calsync_dual_${suffix}`
      const dualRoleId = await createRoleFixture(request, superadminToken, { tenantId, name: dualRoleName })
      roleIds.push(dualRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: dualRoleId,
        features: [
          'calendar_sync.connect',
          'calendar_sync.view',
          'calendar_sync.configure',
          'customers.interactions.view',
          'customers.interactions.manage',
        ],
        organizations: [orgAId, orgBId],
      })
      const dualEmail = `qa-calsync-dual-${suffix}@acme.com`
      const dualUserId = await createUserFixture(request, superadminToken, {
        email: dualEmail,
        password,
        organizationId: orgAId,
        roles: [dualRoleName],
        name: 'QA CalSync Dual Actor',
      })
      userIds.push(dualUserId)
      const dualToken = await getAuthToken(request, dualEmail, password)

      // Actor 3 (empty org scope): organizations: []
      const emptyRoleName = `qa_calsync_empty_${suffix}`
      const emptyRoleId = await createRoleFixture(request, superadminToken, { tenantId, name: emptyRoleName })
      roleIds.push(emptyRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: emptyRoleId,
        features: ['calendar_sync.*', 'customers.interactions.*'],
        organizations: [],
      })
      const emptyEmail = `qa-calsync-empty-${suffix}@acme.com`
      const emptyUserId = await createUserFixture(request, superadminToken, {
        email: emptyEmail,
        password,
        organizationId: orgAId,
        roles: [emptyRoleName],
        name: 'QA CalSync Empty Actor',
      })
      userIds.push(emptyUserId)
      const emptyToken = await getAuthToken(request, emptyEmail, password)

      // Seed distinct settings in Org A and Org B via superadmin
      const seedSettingsA = await apiRequestWithSelectedOrg(request, 'PUT', SETTINGS_PATH, {
        token: superadminToken,
        selectedOrgId: orgAId,
        data: { autoCreateEnabled: true, autoCreateExcludedDomains: ['orga-secret.example.test'], autoCreateMaxAttendees: 11 },
      })
      expect(seedSettingsA.status()).toBe(200)
      const seedSettingsB = await apiRequestWithSelectedOrg(request, 'PUT', SETTINGS_PATH, {
        token: superadminToken,
        selectedOrgId: orgBId,
        data: { autoCreateEnabled: false, autoCreateExcludedDomains: ['orgb.example.test'], autoCreateMaxAttendees: 22 },
      })
      expect(seedSettingsB.status()).toBe(200)

      // Seed CRM person & meeting in Org A and Org B
      const crmOrgA = await createPersonAndMeetingInOrg(request, superadminToken, orgAId, suffix, 'orgA')
      createdPeople.push({ id: crmOrgA.personId, organizationId: orgAId })
      createdInteractions.push({ id: crmOrgA.interactionId, organizationId: orgAId })
      const crmOrgB = await createPersonAndMeetingInOrg(request, superadminToken, orgBId, suffix, 'orgB')
      createdPeople.push({ id: crmOrgB.personId, organizationId: orgBId })
      createdInteractions.push({ id: crmOrgB.interactionId, organizationId: orgBId })

      // Seed channels, connections, setups, event links, and external events in Org A and Org B for splitUserId
      const channelOrgA = randomUUID()
      const channelOrgB = randomUUID()
      const setupChannelOrgA = randomUUID()
      const setupChannelOrgB = randomUUID()
      const setupChannelOrgANullSetup = randomUUID()
      const setupChannelNullOrg = randomUUID()
      const setupChannelMissing = randomUUID()
      channelIds.push(
        channelOrgA,
        channelOrgB,
        setupChannelOrgA,
        setupChannelOrgB,
        setupChannelOrgANullSetup,
        setupChannelNullOrg,
        setupChannelMissing,
      )

      const connOrgA = randomUUID()
      const connOrgB = randomUUID()
      const orgLessConnExcluded = randomUUID()
      const orgLessConnAllowedNull = randomUUID()
      connectionIds.push(connOrgA, connOrgB, orgLessConnExcluded, orgLessConnAllowedNull)

      const linkOrgA = randomUUID()
      const linkOrgB = randomUUID()
      eventLinkIds.push(linkOrgA, linkOrgB)

      const eventOrgA = randomUUID()
      const eventOrgB = randomUUID()
      externalEventIds.push(eventOrgA, eventOrgB)

      const fromIso = new Date(Date.now() - 2 * 3600 * 1000).toISOString()
      const toIso = new Date(Date.now() + 48 * 3600 * 1000).toISOString()
      const eventsQs = `from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}`

      await withClient(async (client) => {
        for (const [chId, orgId, ext] of [
          [channelOrgA, orgAId, `split-a-${suffix}@example.test`],
          [channelOrgB, orgBId, `split-b-${suffix}@example.test`],
          [setupChannelOrgA, orgAId, `setup-a-${suffix}@example.test`],
          [setupChannelOrgB, orgBId, `setup-b-${suffix}@example.test`],
          [setupChannelOrgANullSetup, orgAId, `setup-a-null-${suffix}@example.test`],
          [setupChannelNullOrg, null, `setup-null-${suffix}@example.test`],
        ] as const) {
          await client.query(
            `insert into communication_channels
              (id, provider_key, channel_type, display_name, external_identifier, is_active, status, tenant_id, organization_id, user_id, created_at, updated_at)
             values ($1, 'fixture', 'calendar', 'QA Calendar', $2, true, 'connected', $3, $4, $5, now(), now())`,
            [chId, ext, tenantId, orgId, splitUserId],
          )
        }

        for (const [cId, orgId, chId] of [
          [connOrgA, orgAId, channelOrgA],
          [connOrgB, orgBId, channelOrgB],
          [orgLessConnExcluded, null, setupChannelOrgANullSetup],
          [orgLessConnAllowedNull, null, setupChannelNullOrg],
        ] as const) {
          await client.query(
            `insert into calendar_sync_connections
              (id, tenant_id, organization_id, user_id, channel_id, provider_key, external_calendar_id, status)
             values ($1, $2, $3, $4, $5, 'fixture', 'primary', 'active')`,
            [cId, tenantId, orgId, splitUserId, chId],
          )
        }

        const setupBaseMs = Date.UTC(2026, 0, 1, 0, 0, 0)
        for (const [idx, [chId, orgId]] of ([
          [setupChannelOrgANullSetup, null],
          [setupChannelOrgB, orgBId],
          [setupChannelOrgA, orgAId],
          [setupChannelNullOrg, null],
          [setupChannelMissing, null],
        ] as const).entries()) {
          const createdAt = new Date(setupBaseMs + idx * 60_000).toISOString()
          await client.query(
            `insert into calendar_sync_channel_setups
              (channel_id, tenant_id, organization_id, user_id, attempts, created_at, updated_at)
             values ($1, $2, $3, $4, 1, $5::timestamptz, $5::timestamptz)`,
            [chId, tenantId, orgId, splitUserId, createdAt],
          )
        }

        for (const [lId, eId, orgId, cId, title, attendeeEmail] of [
          [linkOrgA, eventOrgA, orgAId, connOrgA, `Org A Secret Event ${suffix}`, crmOrgA.email],
          [linkOrgB, eventOrgB, orgBId, connOrgB, `Org B Authorized Event ${suffix}`, crmOrgB.email],
        ] as const) {
          await client.query(
            `insert into calendar_sync_event_links
              (id, tenant_id, organization_id, connection_id, provider_key, placement, origin, external_event_id, ical_uid, is_organizer)
             values ($1, $2, $3, $4, 'fixture', 'external', 'provider', $5, $5, true)`,
            [lId, tenantId, orgId, cId, eId],
          )
          await client.query(
            `insert into calendar_sync_external_events
              (id, tenant_id, organization_id, link_id, connection_id, owner_user_id, provider_key, kind,
               starts_at, ends_at, title, attendees, attendee_count)
             values ($1, $2, $3, $4, $5, $6, 'fixture', 'meeting',
                     now() + interval '4 hours', now() + interval '5 hours', $7, $8::jsonb, 1)`,
            [
              eId,
              tenantId,
              orgId,
              lId,
              cId,
              splitUserId,
              title,
              JSON.stringify([{ name: 'Attendee', email: attendeeEmail, status: 'accepted', isOrganizer: false, isResource: false }]),
            ],
          )
        }
      })

      // 1. Cross-org feature-in-Org-B actor selects Org B:
      //    - Reads ONLY Org B settings (never falls back to home Org A)
      const splitSettingsB = await apiRequest(request, 'GET', SETTINGS_PATH, {
        token: splitToken,
        headers: orgCookie(orgBId),
      })
      expect(splitSettingsB.status()).toBe(200)
      expect(await readJsonSafe(splitSettingsB)).toMatchObject({
        autoCreateEnabled: false,
        autoCreateExcludedDomains: ['orgb.example.test'],
        autoCreateMaxAttendees: 22,
      })

      //    - Updates Org B settings without mutating Org A settings
      const splitPutSettingsB = await apiRequest(request, 'PUT', SETTINGS_PATH, {
        token: splitToken,
        headers: orgCookie(orgBId),
        data: { autoCreateEnabled: false, autoCreateExcludedDomains: ['orgb-updated.example.test'], autoCreateMaxAttendees: 25 },
      })
      expect(splitPutSettingsB.status()).toBe(200)

      const verifyOrgASettingsIntact = await apiRequestWithSelectedOrg(request, 'GET', SETTINGS_PATH, {
        token: superadminToken,
        selectedOrgId: orgAId,
      })
      expect(verifyOrgASettingsIntact.status()).toBe(200)
      expect(await readJsonSafe(verifyOrgASettingsIntact)).toMatchObject({
        autoCreateEnabled: true,
        autoCreateExcludedDomains: ['orga-secret.example.test'],
        autoCreateMaxAttendees: 11,
      })

      //    - Lists ONLY Org B connection (multi-org and single-org ?scope=organization)
      const splitConnsB = await apiRequest(request, 'GET', CONNECTIONS_PATH, {
        token: splitToken,
        headers: orgCookie(orgBId),
      })
      expect(splitConnsB.status()).toBe(200)
      expect((await readJsonSafe<{ items: Array<{ id: string }> }>(splitConnsB))?.items.map((i) => i.id)).toEqual([connOrgB])

      const splitConnsOrgB = await apiRequest(request, 'GET', `${CONNECTIONS_PATH}?scope=organization`, {
        token: splitToken,
        headers: orgCookie(orgBId),
      })
      expect(splitConnsOrgB.status()).toBe(200)
      expect((await readJsonSafe<{ items: Array<{ id: string }> }>(splitConnsOrgB))?.items.map((i) => i.id)).toEqual([connOrgB])

      //    - PUT /connections and POST /connections/run work on Org B, mask home Org A connection with 404
      expect(
        (await apiRequest(request, 'PUT', CONNECTIONS_PATH, {
          token: splitToken,
          headers: orgCookie(orgBId),
          data: { id: connOrgB, shareEventDetails: true },
        })).status(),
      ).toBe(200)
      expect(
        (await apiRequest(request, 'PUT', CONNECTIONS_PATH, {
          token: splitToken,
          headers: orgCookie(orgBId),
          data: { id: connOrgA, shareEventDetails: true },
        })).status(),
      ).toBe(404)
      expect(
        (await apiRequest(request, 'POST', CONNECTIONS_RUN_PATH, {
          token: splitToken,
          headers: orgCookie(orgBId),
          data: { id: connOrgA, mode: 'incremental' },
        })).status(),
      ).toBe(404)

      //    - GET /setups returns ONLY allowed setups (Org B, null-org channel, missing channel), excludes Org A setups and org-less connections, and paginates cleanly with limit=1
      const splitSetupsB = await apiRequest(request, 'GET', SETUPS_PATH, {
        token: splitToken,
        headers: orgCookie(orgBId),
      })
      expect(splitSetupsB.status()).toBe(200)
      const splitSetupsBody = await readJsonSafe<{
        setups: Array<{ channelId: string }>
        organizationRequiredConnections: Array<{ id: string; channelId: string }>
      }>(splitSetupsB)
      expect(splitSetupsBody?.setups.map((s) => s.channelId)).toEqual([
        setupChannelOrgB,
        setupChannelNullOrg,
        setupChannelMissing,
      ])
      expect(splitSetupsBody?.organizationRequiredConnections.map((c) => c.id)).toEqual([
        orgLessConnAllowedNull,
      ])

      const paginatedSetupIds: string[] = []
      let setupCursor: string | undefined
      for (let page = 0; page < 10; page += 1) {
        const qs = setupCursor ? `?limit=1&cursor=${encodeURIComponent(setupCursor)}` : '?limit=1'
        const pageRes = await apiRequest(request, 'GET', `${SETUPS_PATH}${qs}`, {
          token: splitToken,
          headers: orgCookie(orgBId),
        })
        expect(pageRes.status(), `paginated setups page ${page + 1}`).toBe(200)
        const pageBody = await readJsonSafe<{
          setups: Array<{ channelId: string }>
          nextCursor?: string
        }>(pageRes)
        expect(pageBody?.setups).toHaveLength(1)
        paginatedSetupIds.push(pageBody!.setups[0].channelId)
        if (!pageBody?.nextCursor) break
        const decodedCursor = JSON.parse(Buffer.from(pageBody.nextCursor, 'base64').toString('utf8')) as {
          channelId: string
        }
        expect([setupChannelOrgA, setupChannelOrgANullSetup]).not.toContain(decodedCursor.channelId)
        setupCursor = pageBody.nextCursor
      }
      expect(paginatedSetupIds).toEqual([
        setupChannelOrgB,
        setupChannelNullOrg,
        setupChannelMissing,
      ])

      //    - GET /events lists ONLY Org B event; GET /events/[orgA] returns 404; POST /events/[orgA]/promote returns 404
      const splitEventsB = await apiRequest(request, 'GET', `${EVENTS_PATH}?${eventsQs}`, {
        token: splitToken,
        headers: orgCookie(orgBId),
      })
      expect(splitEventsB.status()).toBe(200)
      expect((await readJsonSafe<{ items: Array<{ id: string }> }>(splitEventsB))?.items.map((e) => e.id)).toEqual([eventOrgB])

      expect(
        (await apiRequest(request, 'GET', `${EVENTS_PATH}/${eventOrgB}`, {
          token: splitToken,
          headers: orgCookie(orgBId),
        })).status(),
      ).toBe(200)
      expect(
        (await apiRequest(request, 'GET', `${EVENTS_PATH}/${eventOrgA}`, {
          token: splitToken,
          headers: orgCookie(orgBId),
        })).status(),
      ).toBe(404)
      expect(
        (await apiRequest(request, 'POST', `${EVENTS_PATH}/${eventOrgA}/promote`, {
          token: splitToken,
          headers: orgCookie(orgBId),
          data: {},
        })).status(),
      ).toBe(404)

      //    - GET/PUT /interactions/[id]/link works for Org B meeting, masks Org A meeting with 404
      expect(
        (await apiRequest(request, 'GET', `/api/calendar_sync/interactions/${crmOrgB.interactionId}/link`, {
          token: splitToken,
          headers: orgCookie(orgBId),
        })).status(),
      ).toBe(200)
      expect(
        (await apiRequest(request, 'GET', `/api/calendar_sync/interactions/${crmOrgA.interactionId}/link`, {
          token: splitToken,
          headers: orgCookie(orgBId),
        })).status(),
      ).toBe(404)
      expect(
        (await apiRequest(request, 'PUT', `/api/calendar_sync/interactions/${crmOrgA.interactionId}/link`, {
          token: splitToken,
          headers: orgCookie(orgBId),
          data: { interactionId: crmOrgA.interactionId, connectionId: connOrgB, pushEnabled: true },
        })).status(),
      ).toBe(404)

      //    - Selecting home Org A where split actor lacks calendar_sync.* fails closed with 403 (no cookie clear)
      for (const path of [
        SETTINGS_PATH,
        CONNECTIONS_PATH,
        `${EVENTS_PATH}?${eventsQs}`,
        `${EVENTS_PATH}/${eventOrgA}`,
        `/api/calendar_sync/interactions/${crmOrgA.interactionId}/link`,
        PROVIDERS_PATH,
        SETUPS_PATH,
      ]) {
        const res = await apiRequest(request, 'GET', path, { token: splitToken, headers: orgCookie(orgAId) })
        expect(res.status(), `feature-rejected GET ${path} in Org A should be 403`).toBe(403)
        expect(hasExpiredSelectedOrgCookie(res)).toBe(false)
      }

      // 2. Rejected / unauthorized org cookie (Org C) for dual-org actor:
      //    - GET endpoints return 422 organization_selection_invalid + Set-Cookie clear
      for (const path of [
        SETTINGS_PATH,
        CONNECTIONS_PATH,
        `${CONNECTIONS_PATH}?scope=organization`,
        `${EVENTS_PATH}?${eventsQs}`,
        `${EVENTS_PATH}/${eventOrgB}`,
        `/api/calendar_sync/interactions/${crmOrgB.interactionId}/link`,
        PROVIDERS_PATH,
        SETUPS_PATH,
      ]) {
        const res = await apiRequest(request, 'GET', path, { token: dualToken, headers: orgCookie(orgCId) })
        expect(res.status(), `rejected cookie GET ${path} should be 422`).toBe(422)
        expect(await readJsonSafe(res)).toMatchObject({ code: 'organization_selection_invalid' })
        expect(hasExpiredSelectedOrgCookie(res), `GET ${path} should clear om_selected_org cookie`).toBe(true)
      }

      //    - Write endpoints return 422 organization_selection_invalid WITHOUT clearing cookie
      const rejectedWriteCases: Array<{ method: 'PUT' | 'POST'; path: string; data: Record<string, unknown> }> = [
        { method: 'PUT', path: SETTINGS_PATH, data: { autoCreateEnabled: false, autoCreateExcludedDomains: [], autoCreateMaxAttendees: 10 } },
        { method: 'PUT', path: CONNECTIONS_PATH, data: { id: connOrgB, shareEventDetails: false } },
        { method: 'POST', path: CONNECTIONS_RUN_PATH, data: { id: connOrgB, mode: 'incremental' } },
        { method: 'POST', path: `${EVENTS_PATH}/${eventOrgB}/promote`, data: {} },
        { method: 'PUT', path: `/api/calendar_sync/interactions/${crmOrgB.interactionId}/link`, data: { interactionId: crmOrgB.interactionId, connectionId: connOrgB, pushEnabled: false } },
        { method: 'POST', path: SETUPS_RETRY_PATH, data: { channelId: channelOrgB } },
      ]
      for (const c of rejectedWriteCases) {
        const res = await apiRequest(request, c.method, c.path, {
          token: dualToken,
          headers: orgCookie(orgCId),
          data: c.data,
        })
        expect(res.status(), `rejected cookie ${c.method} ${c.path} should be 422`).toBe(422)
        expect(await readJsonSafe(res)).toMatchObject({ code: 'organization_selection_invalid' })
        expect(hasExpiredSelectedOrgCookie(res), `${c.method} ${c.path} must NOT clear cookie`).toBe(false)
      }

      // 3. __all__ cookie on single-org routes -> 400 organization_scope_required (while multi-org GET routes work)
      for (const path of [
        SETTINGS_PATH,
        `${CONNECTIONS_PATH}?scope=organization`,
        `${EVENTS_PATH}?${eventsQs}`,
        `${EVENTS_PATH}/${eventOrgB}`,
        `/api/calendar_sync/interactions/${crmOrgB.interactionId}/link`,
      ]) {
        const res = await apiRequest(request, 'GET', path, { token: dualToken, headers: orgCookie(ALL_ORGS) })
        expect(res.status(), `__all__ GET ${path} should be 400`).toBe(400)
        expect(await readJsonSafe(res)).toMatchObject({ code: 'organization_scope_required' })
      }
      for (const c of rejectedWriteCases.slice(0, 5)) {
        const res = await apiRequest(request, c.method, c.path, {
          token: dualToken,
          headers: orgCookie(ALL_ORGS),
          data: c.data,
        })
        expect(res.status(), `__all__ ${c.method} ${c.path} should be 400`).toBe(400)
        expect(await readJsonSafe(res)).toMatchObject({ code: 'organization_scope_required' })
      }
      for (const path of [CONNECTIONS_PATH, PROVIDERS_PATH, SETUPS_PATH]) {
        const res = await apiRequest(request, 'GET', path, { token: dualToken, headers: orgCookie(ALL_ORGS) })
        expect(res.status(), `__all__ multi-org GET ${path} should succeed`).toBe(200)
      }

      // 4. Empty organization scope (organizations: []) -> 403 on single-org routes, 200 empty on multi-org list routes
      for (const path of [
        SETTINGS_PATH,
        `${CONNECTIONS_PATH}?scope=organization`,
        `${EVENTS_PATH}?${eventsQs}`,
        `${EVENTS_PATH}/${eventOrgB}`,
        `/api/calendar_sync/interactions/${crmOrgB.interactionId}/link`,
      ]) {
        const res = await apiRequest(request, 'GET', path, { token: emptyToken })
        expect(res.status(), `empty scope GET ${path} should be 403`).toBe(403)
      }
      for (const c of rejectedWriteCases) {
        const res = await apiRequest(request, c.method, c.path, { token: emptyToken, data: c.data })
        expect(res.status(), `empty scope ${c.method} ${c.path} should be 403`).toBe(403)
      }
      const emptyConns = await apiRequest(request, 'GET', CONNECTIONS_PATH, { token: emptyToken })
      expect([200, 403]).toContain(emptyConns.status())
      if (emptyConns.status() === 200) {
        expect(await readJsonSafe(emptyConns)).toMatchObject({ items: [], total: 0 })
      }

      const emptyProviders = await apiRequest(request, 'GET', PROVIDERS_PATH, { token: emptyToken })
      expect([200, 403]).toContain(emptyProviders.status())
      if (emptyProviders.status() === 200) {
        expect(await readJsonSafe(emptyProviders)).toEqual({ items: [] })
      }

      const emptySetups = await apiRequest(request, 'GET', SETUPS_PATH, { token: emptyToken })
      expect([200, 403]).toContain(emptySetups.status())
      if (emptySetups.status() === 200) {
        expect(await readJsonSafe(emptySetups)).toEqual({ setups: [], organizationRequiredConnections: [] })
      }

      // 5. Forged body organizationId / organization_id / tenantId rejected with 403
      for (const c of rejectedWriteCases) {
        const forgedOrgRes = await apiRequest(request, c.method, c.path, {
          token: splitToken,
          headers: orgCookie(orgBId),
          data: { ...c.data, organizationId: orgAId },
        })
        expect(forgedOrgRes.status(), `forged body organizationId on ${c.method} ${c.path} should be 403`).toBe(403)

        const forgedSnakeOrgRes = await apiRequest(request, c.method, c.path, {
          token: splitToken,
          headers: orgCookie(orgBId),
          data: { ...c.data, organization_id: orgAId },
        })
        expect(forgedSnakeOrgRes.status(), `forged body organization_id on ${c.method} ${c.path} should be 403`).toBe(403)

        const forgedTenantRes = await apiRequest(request, c.method, c.path, {
          token: splitToken,
          headers: orgCookie(orgBId),
          data: { ...c.data, tenantId: randomUUID() },
        })
        expect(forgedTenantRes.status(), `forged body tenantId on ${c.method} ${c.path} should be 403`).toBe(403)

        const forgedSnakeTenantRes = await apiRequest(request, c.method, c.path, {
          token: splitToken,
          headers: orgCookie(orgBId),
          data: { ...c.data, tenant_id: randomUUID() },
        })
        expect(forgedSnakeTenantRes.status(), `forged body tenant_id on ${c.method} ${c.path} should be 403`).toBe(403)
      }

      // 6. Superadmin under __all__: single-org routes reject with 400, multi-org list succeeds, forged non-existent orgId on setups/retry rejected with 403
      const superAllSettings = await apiRequest(request, 'GET', SETTINGS_PATH, {
        token: superadminToken,
        headers: orgCookie(ALL_ORGS),
      })
      expect(superAllSettings.status()).toBe(400)
      expect(await readJsonSafe(superAllSettings)).toMatchObject({ code: 'organization_scope_required' })

      const superAllConnections = await apiRequest(request, 'GET', CONNECTIONS_PATH, {
        token: superadminToken,
        headers: orgCookie(ALL_ORGS),
      })
      expect(superAllConnections.status()).toBe(200)

      const superForgedRetry = await apiRequest(request, 'POST', SETUPS_RETRY_PATH, {
        token: superadminToken,
        headers: orgCookie(ALL_ORGS),
        data: { channelId: channelOrgB, organizationId: randomUUID() },
      })
      expect(superForgedRetry.status()).toBe(403)

      // 7. Non-object JSON body on POST /events/[id]/promote rejected with 400
      const nonObjectPromote = await apiRequest(request, 'POST', `${EVENTS_PATH}/${eventOrgB}/promote`, {
        token: splitToken,
        headers: orgCookie(orgBId),
        data: [],
      })
      expect(nonObjectPromote.status()).toBe(400)
    } finally {
      await withClient(async (client) => {
        if (externalEventIds.length > 0) {
          await client.query(
            'delete from calendar_sync_external_events where id = any($1::uuid[]) and tenant_id = $2',
            [externalEventIds, tenantId],
          )
        }
        if (eventLinkIds.length > 0) {
          await client.query(
            'delete from calendar_sync_event_links where id = any($1::uuid[]) and tenant_id = $2',
            [eventLinkIds, tenantId],
          )
        }
        if (channelIds.length > 0) {
          await client.query(
            'delete from calendar_sync_channel_setups where channel_id = any($1::uuid[]) and tenant_id = $2',
            [channelIds, tenantId],
          )
        }
        if (connectionIds.length > 0) {
          await client.query(
            'delete from calendar_sync_connections where id = any($1::uuid[]) and tenant_id = $2',
            [connectionIds, tenantId],
          )
        }
        if (channelIds.length > 0) {
          await client.query(
            'delete from communication_channels where id = any($1::uuid[]) and tenant_id = $2',
            [channelIds, tenantId],
          )
        }
        if (organizationIds.length > 0) {
          await client.query(
            'delete from calendar_sync_settings where organization_id = any($1::uuid[]) and tenant_id = $2',
            [organizationIds, tenantId],
          )
        }
      })
      for (const item of createdInteractions) {
        await deleteEntityIfExists(request, superadminToken, INTERACTIONS_PATH, item.id, {
          headers: orgCookie(item.organizationId),
        })
      }
      for (const item of createdPeople) {
        await deleteEntityIfExists(request, superadminToken, PEOPLE_PATH, item.id, {
          headers: orgCookie(item.organizationId),
        })
      }
      for (const userId of userIds) {
        await deleteUserAclInDb(userId)
        await deleteUserIfExists(request, superadminToken, userId)
      }
      for (const roleId of roleIds) {
        await deleteRoleIfExists(request, superadminToken, roleId)
      }
      for (const orgId of organizationIds) {
        await deleteOrganizationIfExists(request, superadminToken, orgId)
      }
    }
  })
})
