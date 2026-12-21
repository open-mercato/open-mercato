import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { deleteStaffEntityIfExists } from '@open-mercato/core/helpers/integration/staffFixtures'

const MEMBERS_PATH = '/api/staff/team-members'
const FREE_SLOTS_PATH = '/api/staff/availability/free-slots'
const INTERACTIONS_PATH = '/api/customers/interactions'
const TOOLS_EXECUTE_PATH = '/api/ai_assistant/tools/execute'

type FreeSlotsBody = {
  slots: Array<{ start: string; end: string }>
  busy: Array<{ start: string; end: string; kind: string }>
  calendarChecked: boolean
  hasStaffProfile: boolean
}

function nextWeekdayAt(daysAhead: number, hourUtc: number): Date {
  const date = new Date()
  date.setUTCDate(date.getUTCDate() + daysAhead)
  while (date.getUTCDay() === 0 || date.getUTCDay() === 6) date.setUTCDate(date.getUTCDate() + 1)
  date.setUTCHours(hourUtc, 0, 0, 0)
  return date
}

/**
 * TC-STAFF-FREE-SLOTS-001: free-slot query and the `staff.check_availability` AI tool.
 *
 * Covers: GET /api/staff/availability/free-slots (slots minus a planned appointment, the slot
 * coming back after the appointment is canceled through POST /api/customers/interactions/cancel,
 * no busy titles leaked, 400 on an oversized range, 403 without `staff.availability.view`) and
 * POST /api/ai_assistant/tools/execute for `staff.check_availability`.
 */
test('TC-STAFF-FREE-SLOTS-001: free slots subtract planned appointments and reopen after cancel', async ({ request }) => {
  const fixtureId = randomUUID()
  const email = `staff-free-slots-${fixtureId}@example.com`
  const password = `Qa-${fixtureId}!`
  const viewerEmail = `staff-free-slots-viewer-${fixtureId}@example.com`
  const adminToken = await getAuthToken(request, 'admin')
  const { organizationId, tenantId } = getTokenScope(adminToken)

  await withCredentialIsolatedRequest(async (provisionRequest) => {
    const superadminToken = await getAuthToken(provisionRequest, 'superadmin')
    let roleId: string | null = null
    let viewerRoleId: string | null = null
    let userId: string | null = null
    let viewerId: string | null = null
    let memberId: string | null = null
    let personId: string | null = null
    let interactionId: string | null = null

    try {
      roleId = await createRoleFixture(provisionRequest, superadminToken, { tenantId, name: `qa-free-slots-${fixtureId}` })
      await setRoleAclFeatures(provisionRequest, superadminToken, {
        roleId, features: ['customers.interactions.view'], organizations: [organizationId],
      })
      userId = await createUserFixture(provisionRequest, superadminToken, { email, password, organizationId, roles: [roleId] })
      viewerRoleId = await createRoleFixture(provisionRequest, superadminToken, { tenantId, name: `qa-free-slots-viewer-${fixtureId}` })
      await setRoleAclFeatures(provisionRequest, superadminToken, {
        roleId: viewerRoleId, features: ['customers.interactions.view'], organizations: [organizationId],
      })
      viewerId = await createUserFixture(provisionRequest, superadminToken, {
        email: viewerEmail, password, organizationId, roles: [viewerRoleId],
      })

      const member = await apiRequest(request, 'POST', MEMBERS_PATH, {
        token: adminToken,
        data: { userId, displayName: `QA Free slots ${fixtureId}` },
      })
      expect(member.status()).toBe(201)
      memberId = expectId((await readJsonSafe<{ id?: string }>(member))?.id, 'Staff member is created')

      personId = await createPersonFixture(request, adminToken, {
        firstName: 'Booking',
        lastName: `Subject ${fixtureId.slice(0, 8)}`,
        displayName: `QA Booking Subject ${fixtureId}`,
      })

      const appointmentStart = nextWeekdayAt(7, 10)
      const from = new Date(appointmentStart.getTime() - 60 * 60_000)
      const to = new Date(appointmentStart.getTime() + 60 * 60_000)
      const created = await apiRequest(request, 'POST', INTERACTIONS_PATH, {
        token: adminToken,
        data: {
          entityId: personId,
          interactionType: 'meeting',
          title: `Private consult ${fixtureId}`,
          status: 'planned',
          scheduledAt: appointmentStart.toISOString(),
          durationMinutes: 30,
          ownerUserId: userId,
          source: 'voice_agent',
        },
      })
      expect(created.status()).toBe(201)
      interactionId = expectId((await readJsonSafe<{ id?: string }>(created))?.id, 'Appointment is created')

      const query = new URLSearchParams({ userId: userId!, from: from.toISOString(), to: to.toISOString(), organizationId })
      const busyResponse = await apiRequest(request, 'GET', `${FREE_SLOTS_PATH}?${query}`, { token: adminToken })
      expect(busyResponse.status()).toBe(200)
      const busyBody = await readJsonSafe<FreeSlotsBody>(busyResponse)
      expect(busyBody?.hasStaffProfile).toBe(true)
      expect(busyBody?.calendarChecked).toBe(true)
      expect(busyBody?.slots.map((slot) => slot.start)).toEqual([
        from.toISOString(),
        new Date(from.getTime() + 30 * 60_000).toISOString(),
        new Date(appointmentStart.getTime() + 30 * 60_000).toISOString(),
      ])
      expect(busyBody?.busy).toEqual([{
        start: appointmentStart.toISOString(),
        end: new Date(appointmentStart.getTime() + 30 * 60_000).toISOString(),
        kind: 'appointment',
      }])
      expect(JSON.stringify(busyBody)).not.toContain('Private consult')

      const tool = await apiRequest(request, 'POST', TOOLS_EXECUTE_PATH, {
        token: adminToken,
        data: {
          toolName: 'staff.check_availability',
          args: { userId, from: from.toISOString(), to: to.toISOString(), timezone: 'UTC' },
        },
      })
      expect(tool.status()).toBe(200)
      const toolBody = await readJsonSafe<{ result?: { slots?: Array<{ start: string; localTime: string }> } }>(tool)
      expect(toolBody?.result?.slots?.map((slot) => slot.start)).toEqual(busyBody?.slots.map((slot) => slot.start))

      const canceled = await apiRequest(request, 'POST', `${INTERACTIONS_PATH}/cancel`, {
        token: adminToken,
        data: { id: interactionId },
      })
      expect(canceled.status()).toBe(200)
      const freeResponse = await apiRequest(request, 'GET', `${FREE_SLOTS_PATH}?${query}`, { token: adminToken })
      expect(freeResponse.status()).toBe(200)
      expect((await readJsonSafe<FreeSlotsBody>(freeResponse))?.slots).toHaveLength(4)

      const oversized = new URLSearchParams({
        userId: userId!,
        from: from.toISOString(),
        to: new Date(from.getTime() + 40 * 24 * 60 * 60_000).toISOString(),
      })
      const invalid = await apiRequest(request, 'GET', `${FREE_SLOTS_PATH}?${oversized}`, { token: adminToken })
      expect(invalid.status()).toBe(400)

      await withCredentialIsolatedRequest(async (viewerRequest) => {
        const viewerToken = await getAuthToken(viewerRequest, viewerEmail, password)
        const denied = await apiRequest(viewerRequest, 'GET', `${FREE_SLOTS_PATH}?${query}`, { token: viewerToken })
        expect(denied.status()).toBe(403)
      })
    } finally {
      await deleteEntityIfExists(request, adminToken, INTERACTIONS_PATH, interactionId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
      await deleteStaffEntityIfExists(request, adminToken, MEMBERS_PATH, memberId)
      await deleteUserIfExists(provisionRequest, superadminToken, userId)
      await deleteUserIfExists(provisionRequest, superadminToken, viewerId)
      await deleteRoleIfExists(provisionRequest, superadminToken, roleId)
      await deleteRoleIfExists(provisionRequest, superadminToken, viewerRoleId)
    }
  })
})
