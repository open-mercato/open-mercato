import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { createUserFixture, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { login } from '@open-mercato/core/helpers/integration/auth'

export const integrationMeta = { dependsOnModules: ['example', 'customers', 'planner', 'resources', 'staff'] }

const START = '2026-10-05T09:00:00.000Z'
const END = '2026-10-05T10:00:00.000Z'

test.describe('TC-EXAMPLE-018: Visit availability API and direct write guard', () => {
  test('mounts the Visit panel without changing the default type choices', async ({ page }) => {
    await login(page, 'admin')
    await page.goto('/backend/calendar')
    await page.getByRole('button', { name: 'New event' }).click()
    const dialog = page.getByRole('dialog', { name: 'New event' })
    const typeChoices = dialog.getByRole('group', { name: 'Event type' })
    await expect(typeChoices.getByRole('button', { name: 'Meeting', exact: true })).toBeVisible()
    await expect(typeChoices.getByRole('button', { name: 'Note', exact: true })).toBeVisible()
    await typeChoices.getByRole('button', { name: 'Visit' }).click()
    await expect(dialog.getByTestId('example-visit-panel')).toBeVisible()
    await expect(dialog.getByRole('heading', { name: 'Visit availability' })).toBeVisible()
    await expect(dialog.getByRole('combobox', { name: 'Starts', exact: true })).toBeVisible()
    await expect(dialog.getByRole('combobox', { name: 'Ends', exact: true })).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Save event' })).toBeVisible()
  })

  test('warns on a non-Visit type that books an already-booked resource, naming it in both messages', async ({ page, request }) => {
    let token: string | null = null
    let personId: string | null = null
    let resourceId: string | null = null
    let ruleId: string | null = null
    let bookingId: string | null = null
    try {
      token = await getAuthToken(request, 'admin')
      const stamp = Date.now()
      const resourceName = `Advisory QA room ${stamp}`
      const bookingTitle = `Advisory QA booking ${stamp}`
      personId = await createPersonFixture(request, token, {
        firstName: 'Advisory', lastName: `QA${stamp}`, displayName: `Advisory QA ${stamp}`,
      })
      const resource = await apiRequest(request, 'POST', '/api/resources/resources', {
        token, data: { name: resourceName, isActive: true },
      })
      expect(resource.status(), await resource.text()).toBe(201)
      resourceId = (await resource.json() as { id?: string }).id ?? null
      expect(resourceId).toBeTruthy()

      const bookingStart = new Date()
      bookingStart.setUTCHours(9, 0, 0, 0)
      const eventDate = bookingStart.toISOString().slice(0, 10)
      // An existing booking is only reported for a subject its schedule makes
      // available, so the room is available around the clock from yesterday on.
      const scheduleStart = new Date(bookingStart.getTime() - 24 * 60 * 60_000)
      const scheduleAnchor = `${scheduleStart.toISOString().slice(0, 10).replace(/-/g, '')}T000000Z`
      const rule = await apiRequest(request, 'POST', '/api/planner/availability', {
        token, data: { subjectType: 'resource', subjectId: resourceId, timezone: 'UTC',
          rrule: `DTSTART:${scheduleAnchor}\nDURATION:PT24H\nRRULE:FREQ=DAILY`, kind: 'availability', exdates: [] },
      })
      expect(rule.status(), await rule.text()).toBe(201)
      ruleId = (await rule.json() as { id?: string }).id ?? null
      const booking = await apiRequest(request, 'POST', '/api/customers/interactions', {
        token,
        data: {
          entityId: personId, interactionType: 'meeting', title: bookingTitle,
          scheduledAt: bookingStart.toISOString(), durationMinutes: 360,
          linkedEntities: [{ id: resourceId, type: 'resource', label: resourceName }],
        },
      })
      expect(booking.status(), await booking.text()).toBe(201)
      bookingId = (await booking.json() as { id?: string }).id ?? null

      await login(page, 'admin')
      await page.goto('/backend/calendar')
      await page.getByRole('button', { name: 'New event' }).click()
      const dialog = page.getByRole('dialog', { name: 'New event' })
      await dialog.getByRole('group', { name: 'Event type' }).getByRole('button', { name: 'Event', exact: true }).click()
      await expect(dialog.getByTestId('example-availability-panel')).toHaveCount(0)

      await dialog.getByRole('combobox', { name: 'Time zone', exact: true }).click()
      await page.getByRole('option', { name: 'UTC', exact: true }).click()
      for (const [label, time] of [['Starts', '10:00'], ['Ends', '11:30']]) {
        const dateTrigger = dialog.getByRole('button', { name: label, exact: true })
        await dateTrigger.click()
        const day = page.locator(`[data-day="${eventDate}"]:not([data-outside]) button`)
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (await day.isVisible()) break
          const shownDays = await page.locator('[data-day]:not([data-outside])').evaluateAll((cells) =>
            cells.map((cell) => cell.getAttribute('data-day') ?? '').filter(Boolean).sort(),
          )
          const direction = eventDate < shownDays[0] ? /previous month/i : /next month/i
          await page.getByRole('button', { name: direction }).click()
        }
        await day.click()
        if (await dateTrigger.getAttribute('aria-expanded') === 'true') await dateTrigger.click()
        await expect(day).not.toBeVisible()
        await dialog.getByRole('combobox', { name: label, exact: true }).click()
        await page.getByRole('option', { name: time, exact: true }).click()
      }

      const resources = dialog.getByRole('combobox', { name: 'Resources', exact: true })
      await resources.click()
      await resources.fill(resourceName)
      await page.getByText(resourceName, { exact: true }).last().click()

      // Core conflict warning: a shared resource is a double-booking on its own,
      // and the warning names it.
      await expect(dialog.getByText('Calendar conflict')).toBeVisible({ timeout: 20_000 })
      await expect(dialog).toContainText(`${bookingTitle} (${resourceName})`)
      // Example availability preview, advisory on every type that can book.
      const availability = dialog.getByTestId('example-availability-panel')
      await expect(availability).toBeVisible({ timeout: 20_000 })
      await expect(availability).toContainText(`${resourceName}: Already booked at this time.`)
      await expect(dialog.getByTestId('example-visit-panel')).toHaveCount(0)
    } finally {
      await deleteEntityIfExists(request, token, '/api/customers/interactions', bookingId)
      await deleteEntityIfExists(request, token, '/api/planner/availability', ruleId)
      await deleteEntityIfExists(request, token, '/api/resources/resources', resourceId)
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
    }
  })

  for (const parentless of [false, true]) {
    test(`previews an unscheduled resource and preserves the ${parentless ? 'internal' : 'linked'} Visit on rejected create/update`, async ({ request }) => {
      let token: string | null = null
      let personId: string | null = null
      let resourceId: string | null = null
      let visitId: string | null = null
      try {
        token = await getAuthToken(request, 'admin')
        const stamp = Date.now()
        personId = await createPersonFixture(request, token, {
          firstName: 'Visit', lastName: `QA${stamp}`, displayName: `Visit QA ${stamp}`,
        })
        const resource = await apiRequest(request, 'POST', '/api/resources/resources', {
          token, data: { name: `Visit QA room ${stamp}`, isActive: true },
        })
        expect(resource.status(), await resource.text()).toBe(201)
        resourceId = (await resource.json() as { id?: string }).id ?? null
        expect(resourceId).toBeTruthy()

        const catalogResponse = await apiRequest(request, 'GET', '/api/customers/activity-types', { token })
        expect(catalogResponse.status(), await catalogResponse.text()).toBe(200)
        const catalog = await catalogResponse.json() as { items: Array<{ key: string; label: string; selectable: boolean; panelKey?: string; labelKey?: string }> }
        expect(catalog.items.find((item) => item.key === 'visit')).toMatchObject({ selectable: true, panelKey: 'example.visit' })
        expect(catalog.items.find((item) => item.key === 'meeting')).toMatchObject({ selectable: true })
        expect(catalog.items.find((item) => item.key === 'note')).toMatchObject({ selectable: true })

        const query = new URLSearchParams({ startAt: START, endAt: END, resourceIds: resourceId! })
        const preview = await apiRequest(request, 'GET', `/api/example/visit-availability?${query.toString()}`, { token })
        expect(preview.status(), await preview.text()).toBe(200)
        expect(await preview.json()).toEqual({ subjects: [{
          type: 'resource', id: resourceId, displayName: `Visit QA room ${stamp}`, status: 'unavailable', reasonKey: 'example.calendar.visitAvailability.noSchedule',
        }], warnings: [] })

        const visitInput = { entityId: parentless ? null : personId, interactionType: 'visit', title: `Visit QA ${stamp}`, scheduledAt: START, durationMinutes: 60 }
        const rejected = await apiRequest(request, 'POST', '/api/customers/interactions', {
          token, data: { ...visitInput, linkedEntities: [{ type: 'resource', id: resourceId, label: `Visit QA room ${stamp}` }] },
        })
        expect(rejected.status()).toBe(422)
        expect(await rejected.json()).toMatchObject({ code: 'visit_availability_unavailable', fieldErrors: {
          linkedEntities: 'example.calendar.visitAvailability.noSchedule',
        } })

        const accepted = await apiRequest(request, 'POST', '/api/customers/interactions', { token, data: visitInput })
        expect(accepted.status(), await accepted.text()).toBe(201)
        visitId = (await accepted.json() as { id?: string }).id ?? null
        expect(visitId).toBeTruthy()

        const titleUpdate = await apiRequest(request, 'PUT', '/api/customers/interactions', {
          token, data: { id: visitId, title: `Renamed Visit QA ${stamp}` },
        })
        expect(titleUpdate.status(), await titleUpdate.text()).toBe(200)

        const update = await apiRequest(request, 'PUT', '/api/customers/interactions', {
          token,
          data: { id: visitId, linkedEntities: [{ type: 'resource', id: resourceId, label: `Visit QA room ${stamp}` }] },
        })
        expect(update.status()).toBe(422)
        expect(await update.json()).toMatchObject({ code: 'visit_availability_unavailable', fieldErrors: {
          linkedEntities: 'example.calendar.visitAvailability.noSchedule',
        } })

        const list = await apiRequest(request, 'GET', `/api/customers/interactions?search=${encodeURIComponent(`Renamed Visit QA ${stamp}`)}&from=2026-10-05T00%3A00%3A00Z&to=2026-10-06T00%3A00%3A00Z`, { token })
        expect(list.status(), await list.text()).toBe(200)
        const row = ((await list.json()) as { items?: Array<{ id: string; linkedEntities?: unknown[] }> }).items?.find((item) => item.id === visitId)
        expect(row).toBeTruthy()
        expect(row?.linkedEntities ?? []).toEqual([])
      } finally {
        await deleteEntityIfExists(request, token, '/api/customers/interactions', visitId)
        await deleteEntityIfExists(request, token, '/api/resources/resources', resourceId)
        await deleteEntityIfExists(request, token, '/api/customers/people', personId)
      }
    })
  }
})

const scheduleCases = [
  { kind: 'staff', repeat: 'weekly', timezone: 'Europe/Warsaw', anchor: '20261006T070000Z', weekday: 'TU',
    startAt: '2026-09-29T09:15:00+02:00', endAt: '2026-09-29T12:00:00+02:00',
    rejectedStartAt: '2026-09-29T13:15:00+02:00', rejectedEndAt: '2026-09-29T14:00:00+02:00' },
  { kind: 'staff', repeat: 'once', timezone: 'Europe/Warsaw', anchor: '20260929T070000Z', weekday: 'TU',
    startAt: '2026-09-29T09:15:00+02:00', endAt: '2026-09-29T12:00:00+02:00',
    rejectedStartAt: '2026-09-30T09:15:00+02:00', rejectedEndAt: '2026-09-30T12:00:00+02:00' },
  { kind: 'resource', repeat: 'weekly', timezone: 'UTC', anchor: '20261006T090000Z', weekday: 'TU',
    startAt: '2026-09-29T09:15:00Z', endAt: '2026-09-29T12:00:00Z',
    rejectedStartAt: '2026-09-29T13:15:00Z', rejectedEndAt: '2026-09-29T14:00:00Z' },
  { kind: 'resource', repeat: 'once', timezone: 'UTC', anchor: '20260929T090000Z', weekday: 'TU',
    startAt: '2026-09-29T09:15:00Z', endAt: '2026-09-29T12:00:00Z',
    rejectedStartAt: '2026-09-30T09:15:00Z', rejectedEndAt: '2026-09-30T12:00:00Z' },
  { kind: 'staff', repeat: 'weekly-dst', timezone: 'Europe/Warsaw', anchor: '20260322T080000Z', weekday: 'SU',
    startAt: '2026-03-29T09:15:00+02:00', endAt: '2026-03-29T12:00:00+02:00',
    rejectedStartAt: '2026-03-29T13:15:00+02:00', rejectedEndAt: '2026-03-29T14:00:00+02:00' },
] as const

for (const schedule of scheduleCases) {
  test(`TC-EXAMPLE-018: ${schedule.kind} ${schedule.repeat} ${schedule.timezone} availability previews and guards`, async ({ request }) => {
    let token: string | null = null
    let personId: string | null = null
    let staffUserId: string | null = null
    let subjectId: string | null = null
    let ruleId: string | null = null
    let visitId: string | null = null
    try {
      token = await getAuthToken(request, 'admin')
      const stamp = `${Date.now()}-${schedule.kind}-${schedule.repeat}`
      personId = await createPersonFixture(request, token, { firstName: 'Availability', lastName: stamp, displayName: `QA availability ${stamp}` })
      if (schedule.kind === 'staff') {
        staffUserId = await createUserFixture(request, token, {
          email: `visit-availability-${stamp}@example.com`, password: `QA-${stamp}-Secret9!`,
          organizationId: getTokenScope(token).organizationId, roles: [], name: `QA Alex Chen ${stamp}`,
        })
        const member = await apiRequest(request, 'POST', '/api/staff/team-members', {
          token, data: { displayName: `QA Alex Chen ${stamp}`, userId: staffUserId, isActive: true },
        })
        expect(member.status(), await member.text()).toBe(201)
        subjectId = (await member.json() as { id: string }).id
        expect(subjectId).not.toBe(staffUserId)
      } else {
        const resource = await apiRequest(request, 'POST', '/api/resources/resources', {
          token, data: { name: `QA availability room ${stamp}`, isActive: true },
        })
        expect(resource.status(), await resource.text()).toBe(201)
        subjectId = (await resource.json() as { id: string }).id
      }
      const recurrence = schedule.repeat === 'once' ? 'FREQ=DAILY;COUNT=1' : `FREQ=WEEKLY;BYDAY=${schedule.weekday}`
      const rule = await apiRequest(request, 'POST', '/api/planner/availability', {
        token, data: { subjectType: schedule.kind === 'staff' ? 'member' : 'resource', subjectId,
          timezone: schedule.timezone, rrule: `DTSTART:${schedule.anchor}\nDURATION:PT4H\nRRULE:${recurrence}`,
          kind: 'availability', exdates: [] },
      })
      expect(rule.status(), await rule.text()).toBe(201)
      ruleId = (await rule.json() as { id: string }).id
      const selectedId = schedule.kind === 'staff' ? staffUserId! : subjectId!
      const selection = schedule.kind === 'staff'
        ? { participants: [{ userId: staffUserId, name: `QA Alex Chen ${stamp}` }] }
        : { linkedEntities: [{ type: 'resource', id: subjectId, label: `QA availability room ${stamp}` }] }
      for (const [startAt, endAt, expectedStatus] of [
        [schedule.startAt, schedule.endAt, 'available'],
        [schedule.rejectedStartAt, schedule.rejectedEndAt, 'unavailable'],
      ]) {
        const query = new URLSearchParams({ startAt, endAt, [schedule.kind === 'staff' ? 'staffUserIds' : 'resourceIds']: selectedId })
        const preview = await apiRequest(request, 'GET', `/api/example/visit-availability?${query}`, { token })
        expect(preview.status(), await preview.text()).toBe(200)
        expect(await preview.json()).toMatchObject({ subjects: [{ type: schedule.kind, id: selectedId, status: expectedStatus }], warnings: [] })
      }
      const create = await apiRequest(request, 'POST', '/api/customers/interactions', {
        token, data: { entityId: personId, interactionType: 'visit', title: `QA visit ${stamp}`,
          scheduledAt: schedule.startAt, durationMinutes: 165, timezone: schedule.timezone, ...selection },
      })
      expect(create.status(), await create.text()).toBe(201)
      visitId = (await create.json() as { id: string }).id
      const durationMinutes = (new Date(schedule.rejectedEndAt).getTime() - new Date(schedule.rejectedStartAt).getTime()) / 60000
      const rejected = await apiRequest(request, 'PUT', '/api/customers/interactions', {
        token, data: { id: visitId, scheduledAt: schedule.rejectedStartAt, durationMinutes },
      })
      expect(rejected.status(), await rejected.text()).toBe(422)
      expect(await rejected.json()).toMatchObject({ fieldErrors: {
        [schedule.kind === 'staff' ? 'participants' : 'linkedEntities']: 'example.calendar.visitAvailability.unavailable',
      } })
      const stored = await apiRequest(request, 'GET', `/api/customers/interactions?entityId=${personId}&limit=100`, { token })
      expect(stored.status(), await stored.text()).toBe(200)
      const storedItems = await stored.json() as { items: Array<{ id: string; scheduledAt: string; durationMinutes: number }> }
      expect(storedItems.items.find((item) => item.id === visitId)).toMatchObject({
        scheduledAt: new Date(schedule.startAt).toISOString(), durationMinutes: 165,
      })
      const rejectedCreate = await apiRequest(request, 'POST', '/api/customers/interactions', {
        token, data: { entityId: personId, interactionType: 'Visit', title: `Unavailable visit ${stamp}`,
          scheduledAt: schedule.rejectedStartAt, durationMinutes, timezone: schedule.timezone, ...selection },
      })
      expect(rejectedCreate.status(), await rejectedCreate.text()).toBe(422)
      expect(await rejectedCreate.json()).toMatchObject({ fieldErrors: {
        [schedule.kind === 'staff' ? 'participants' : 'linkedEntities']: 'example.calendar.visitAvailability.unavailable',
      } })
      await deleteEntityIfExists(request, token, '/api/planner/availability', ruleId)
      const titleOnly = await apiRequest(request, 'PUT', '/api/customers/interactions', {
        token, data: { id: visitId, title: `Renamed visit ${stamp}` },
      })
      expect(titleOnly.status(), await titleOnly.text()).toBe(200)
    } finally {
      await deleteEntityIfExists(request, token, '/api/customers/interactions', visitId)
      await deleteEntityIfExists(request, token, '/api/planner/availability', ruleId)
      await deleteEntityIfExists(request, token, schedule.kind === 'staff' ? '/api/staff/team-members' : '/api/resources/resources', subjectId)
      await deleteUserIfExists(request, token, staffUserId)
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
    }
  })
}

for (const subjectType of ['staff', 'resource'] as const) {
  test(`TC-EXAMPLE-018: ${subjectType} date-specific availability overrides recurring availability and guards writes`, async ({ request }) => {
    let token: string | null = null
    let personId: string | null = null
    let staffUserId: string | null = null
    let subjectId: string | null = null
    const ruleIds = new Set<string>()
    const interactionIds: string[] = []
    try {
      token = await getAuthToken(request, 'admin')
      const authToken = token
      const stamp = `${Date.now()}-${subjectType}-date-specific`
      const subjectName = `QA special ${subjectType} ${stamp}`
      personId = await createPersonFixture(request, token, {
        firstName: 'Special', lastName: stamp, displayName: `QA special availability ${stamp}`,
      })
      if (subjectType === 'staff') {
        staffUserId = await createUserFixture(request, token, {
          email: `visit-special-${stamp}@example.com`, password: `QA-${stamp}-Secret9!`,
          organizationId: getTokenScope(token).organizationId, roles: [], name: subjectName,
        })
        const member = await apiRequest(request, 'POST', '/api/staff/team-members', {
          token, data: { displayName: subjectName, userId: staffUserId, isActive: true },
        })
        expect(member.status(), await member.text()).toBe(201)
        subjectId = (await member.json() as { id: string }).id
      } else {
        const resource = await apiRequest(request, 'POST', '/api/resources/resources', {
          token, data: { name: subjectName, isActive: true },
        })
        expect(resource.status(), await resource.text()).toBe(201)
        subjectId = (await resource.json() as { id: string }).id
      }

      const recurring = await apiRequest(request, 'POST', '/api/planner/availability', {
        token,
        data: {
          subjectType: subjectType === 'staff' ? 'member' : 'resource',
          subjectId,
          timezone: 'UTC',
          rrule: 'DTSTART:20261005T090000Z\nDURATION:PT4H\nRRULE:FREQ=WEEKLY;BYDAY=MO',
          kind: 'availability',
          exdates: [],
        },
      })
      expect(recurring.status(), await recurring.text()).toBe(201)
      ruleIds.add((await recurring.json() as { id: string }).id)

      const selectedId = subjectType === 'staff' ? staffUserId! : subjectId!
      const selection = subjectType === 'staff'
        ? { participants: [{ userId: staffUserId, name: subjectName }] }
        : { linkedEntities: [{ type: 'resource', id: subjectId, label: subjectName }] }
      const subjectTypeForPlanner = subjectType === 'staff' ? 'member' : 'resource'
      const preview = async (startAt: string, endAt: string, expectedStatus: string) => {
        const query = new URLSearchParams({
          startAt,
          endAt,
          [subjectType === 'staff' ? 'staffUserIds' : 'resourceIds']: selectedId,
        })
        const response = await apiRequest(request, 'GET', `/api/example/visit-availability?${query}`, { token: authToken })
        expect(response.status(), await response.text()).toBe(200)
        expect(await response.json()).toMatchObject({
          subjects: [{ type: subjectType, id: selectedId, status: expectedStatus }],
          warnings: [],
        })
      }

      const dayOff = await apiRequest(request, 'POST', '/api/planner/availability-date-specific', {
        token,
        data: {
          subjectType: subjectTypeForPlanner,
          subjectId,
          timezone: 'UTC',
          date: '2026-10-05',
          windows: [],
          isAvailable: false,
          note: 'QA date-specific day off',
        },
      })
      expect(dayOff.status(), await dayOff.text()).toBe(200)
      await preview('2026-10-05T09:15:00Z', '2026-10-05T10:00:00Z', 'unavailable')

      const unassignedVisit = await apiRequest(request, 'POST', '/api/customers/interactions', {
        token,
        data: {
          entityId: personId,
          interactionType: 'visit',
          title: `Unassigned special availability Visit ${stamp}`,
          scheduledAt: '2026-10-05T09:15:00Z',
          durationMinutes: 45,
          timezone: 'UTC',
        },
      })
      expect(unassignedVisit.status(), await unassignedVisit.text()).toBe(201)
      const unassignedVisitId = (await unassignedVisit.json() as { id: string }).id
      interactionIds.push(unassignedVisitId)

      const rejectedUpdate = await apiRequest(request, 'PUT', '/api/customers/interactions', {
        token, data: { id: unassignedVisitId, ...selection },
      })
      expect(rejectedUpdate.status(), await rejectedUpdate.text()).toBe(422)
      expect(await rejectedUpdate.json()).toMatchObject({
        code: 'visit_availability_unavailable',
        fieldErrors: {
          [subjectType === 'staff' ? 'participants' : 'linkedEntities']: 'example.calendar.visitAvailability.unavailable',
        },
      })

      const rejectedCreate = await apiRequest(request, 'POST', '/api/customers/interactions', {
        token,
        data: {
          entityId: personId,
          interactionType: 'visit',
          title: `Blocked special availability Visit ${stamp}`,
          scheduledAt: '2026-10-05T09:15:00Z',
          durationMinutes: 45,
          timezone: 'UTC',
          ...selection,
        },
      })
      expect(rejectedCreate.status(), await rejectedCreate.text()).toBe(422)

      const specialHours = await apiRequest(request, 'POST', '/api/planner/availability-date-specific', {
        token,
        data: {
          subjectType: subjectTypeForPlanner,
          subjectId,
          timezone: 'UTC',
          date: '2026-10-05',
          windows: [{ start: '14:00', end: '16:00' }],
          isAvailable: true,
        },
      })
      expect(specialHours.status(), await specialHours.text()).toBe(200)
      await preview('2026-10-05T14:15:00Z', '2026-10-05T15:00:00Z', 'available')

      const acceptedVisit = await apiRequest(request, 'POST', '/api/customers/interactions', {
        token,
        data: {
          entityId: personId,
          interactionType: 'visit',
          title: `Special-hours Visit ${stamp}`,
          scheduledAt: '2026-10-05T14:15:00Z',
          durationMinutes: 45,
          timezone: 'UTC',
          ...selection,
        },
      })
      expect(acceptedVisit.status(), await acceptedVisit.text()).toBe(201)
      interactionIds.push((await acceptedVisit.json() as { id: string }).id)

    } finally {
      for (const id of interactionIds) await deleteEntityIfExists(request, token, '/api/customers/interactions', id)
      if (token && subjectId) {
        const rules = await apiRequest(
          request,
          'GET',
          `/api/planner/availability?subjectType=${subjectType === 'staff' ? 'member' : 'resource'}&subjectIds=${encodeURIComponent(subjectId)}`,
          { token },
        )
        if (rules.status() === 200) {
          const items = (await rules.json()) as { items?: Array<{ id: string }> }
          for (const rule of items.items ?? []) ruleIds.add(rule.id)
        }
      }
      for (const id of ruleIds) await deleteEntityIfExists(request, token, '/api/planner/availability', id)
      await deleteEntityIfExists(request, token, subjectType === 'staff' ? '/api/staff/team-members' : '/api/resources/resources', subjectId)
      await deleteUserIfExists(request, token, staffUserId)
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
    }
  })
}


for (const subjectType of ['staff', 'resource'] as const) {
  test(`TC-EXAMPLE-018: named ${subjectType} bookings block Visit across Visit, normal, and recurring event types`, async ({ request }) => {
    let token: string | null = null
    let personId: string | null = null
    let staffUserId: string | null = null
    let subjectId: string | null = null
    let ruleId: string | null = null
    const interactionIds: string[] = []
    try {
      token = await getAuthToken(request, 'admin')
      const stamp = `${Date.now()}-${subjectType}-bookings`
      const subjectName = `QA booked ${subjectType} ${stamp}`
      personId = await createPersonFixture(request, token, { firstName: 'Bookings', lastName: stamp, displayName: `QA bookings ${stamp}` })
      if (subjectType === 'staff') {
        staffUserId = await createUserFixture(request, token, {
          email: `visit-bookings-${stamp}@example.com`, password: `QA-${stamp}-Secret9!`,
          organizationId: getTokenScope(token).organizationId, roles: [], name: subjectName,
        })
        const member = await apiRequest(request, 'POST', '/api/staff/team-members', {
          token, data: { displayName: subjectName, userId: staffUserId, isActive: true },
        })
        expect(member.status(), await member.text()).toBe(201)
        subjectId = (await member.json() as { id: string }).id
      } else {
        const resource = await apiRequest(request, 'POST', '/api/resources/resources', {
          token, data: { name: subjectName, isActive: true },
        })
        expect(resource.status(), await resource.text()).toBe(201)
        subjectId = (await resource.json() as { id: string }).id
      }
      const rule = await apiRequest(request, 'POST', '/api/planner/availability', {
        token, data: { subjectType: subjectType === 'staff' ? 'member' : 'resource', subjectId,
          timezone: 'UTC', rrule: 'DTSTART:20261005T090000Z\nDURATION:PT8H\nRRULE:FREQ=WEEKLY;BYDAY=MO',
          kind: 'availability', exdates: [] },
      })
      expect(rule.status(), await rule.text()).toBe(201)
      ruleId = (await rule.json() as { id: string }).id
      const selectedId = subjectType === 'staff' ? staffUserId! : subjectId!
      const selection = subjectType === 'staff'
        ? { participants: [{ userId: staffUserId, name: subjectName }] }
        : { linkedEntities: [{ type: 'resource', id: subjectId, label: subjectName }] }
      const authToken = token
      const createInteraction = async (interactionType: string, scheduledAt: string, extra: Record<string, unknown> = {}) => {
        const response = await apiRequest(request, 'POST', '/api/customers/interactions', {
          token: authToken, data: { entityId: personId, interactionType, title: `QA ${interactionType} ${stamp}`,
            scheduledAt, durationMinutes: 60, timezone: 'UTC', ...selection, ...extra },
        })
        expect(response.status(), await response.text()).toBe(201)
        const id = (await response.json() as { id: string }).id
        interactionIds.push(id)
        return id
      }
      const concurrentResponses = await Promise.all([0, 1].map((index) => apiRequest(
        request,
        'POST',
        '/api/customers/interactions',
        {
          token: authToken,
          data: {
            entityId: subjectType === 'resource' ? null : personId,
            interactionType: 'visit',
            title: `Concurrent Visit ${index} ${stamp}`,
            scheduledAt: '2026-10-05T11:00:00Z',
            durationMinutes: 30,
            timezone: 'UTC',
            ...selection,
          },
        },
      )))
      expect(concurrentResponses.map((response) => response.status()).sort((left, right) => left - right)).toEqual([201, 422])
      let concurrentWinnerId: string | null = null
      for (const response of concurrentResponses) {
        const body = await response.json() as { id?: string; code?: string }
        if (response.status() === 201 && body.id) {
          concurrentWinnerId = body.id
          interactionIds.push(body.id)
        }
        if (response.status() === 422) expect(body.code).toBe('visit_availability_unavailable')
      }
      await deleteEntityIfExists(request, token, '/api/customers/interactions', concurrentWinnerId)
      const preview = async (startAt: string, endAt: string, status: string, reasonKey: string | null, excludeInteractionId?: string) => {
        const query = new URLSearchParams({ startAt, endAt, [subjectType === 'staff' ? 'staffUserIds' : 'resourceIds']: selectedId })
        if (excludeInteractionId) query.set('excludeInteractionId', excludeInteractionId)
        const response = await apiRequest(request, 'GET', `/api/example/visit-availability?${query}`, { token: authToken })
        expect(response.status(), await response.text()).toBe(200)
        expect(await response.json()).toMatchObject({ subjects: [{ type: subjectType, id: selectedId, displayName: subjectName, status, reasonKey }], warnings: [] })
      }
      const visitId = await createInteraction('visit', '2026-10-05T13:00:00Z')
      await preview('2026-10-05T13:15:00Z', '2026-10-05T14:00:00Z', 'unavailable', 'example.calendar.visitAvailability.booked')
      await preview('2026-10-05T13:15:00Z', '2026-10-05T14:00:00Z', 'available', null, visitId)
      const ownUpdate = await apiRequest(request, 'PUT', '/api/customers/interactions', {
        token, data: { id: visitId, scheduledAt: '2026-10-05T13:15:00Z', durationMinutes: 45 },
      })
      expect(ownUpdate.status(), await ownUpdate.text()).toBe(200)

      for (const [interactionType, scheduledAt, extra] of [
        ['visit', '2026-10-05T09:30:00Z', {}],
        ['meeting', '2026-10-05T09:30:00Z', {}],
        ['event', '2026-09-28T09:30:00Z', { recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=3' }],
      ] as const) {
        let bookingId = await createInteraction(interactionType, scheduledAt, extra)
        await preview('2026-10-05T10:00:00Z', '2026-10-05T11:00:00Z', 'unavailable', 'example.calendar.visitAvailability.booked')
        const blockedSubject = { type: subjectType, id: selectedId, displayName: subjectName, status: 'unavailable', reasonKey: 'example.calendar.visitAvailability.booked' }
        const rejectedCreate = await apiRequest(request, 'POST', '/api/customers/interactions', {
          token, data: { entityId: personId, interactionType: 'visit', title: `Blocked Visit ${stamp}`,
            scheduledAt: '2026-10-05T10:00:00Z', durationMinutes: 60, timezone: 'UTC', ...selection },
        })
        expect(rejectedCreate.status(), await rejectedCreate.text()).toBe(422)
        expect(await rejectedCreate.json()).toMatchObject({ code: 'visit_availability_unavailable',
          fieldErrors: { [subjectType === 'staff' ? 'participants' : 'linkedEntities']: 'example.calendar.visitAvailability.booked' },
          subjects: [blockedSubject] })
        const rejectedUpdate = await apiRequest(request, 'PUT', '/api/customers/interactions', {
          token, data: { id: visitId, scheduledAt: '2026-10-05T10:00:00Z', durationMinutes: 60 },
        })
        expect(rejectedUpdate.status(), await rejectedUpdate.text()).toBe(422)
        expect(await rejectedUpdate.json()).toMatchObject({ code: 'visit_availability_unavailable', subjects: [blockedSubject] })
        await preview('2026-10-05T10:30:00Z', '2026-10-05T11:30:00Z', 'available', null)
        const canceled = await apiRequest(request, 'PUT', '/api/customers/interactions', { token, data: { id: bookingId, status: 'canceled' } })
        expect(canceled.status(), await canceled.text()).toBe(200)
        await preview('2026-10-05T10:00:00Z', '2026-10-05T11:00:00Z', 'available', null)
        await deleteEntityIfExists(request, token, '/api/customers/interactions', bookingId)
        bookingId = await createInteraction(interactionType, scheduledAt, extra)
        await preview('2026-10-05T10:00:00Z', '2026-10-05T11:00:00Z', 'unavailable', 'example.calendar.visitAvailability.booked')
        await deleteEntityIfExists(request, token, '/api/customers/interactions', bookingId)
        await preview('2026-10-05T10:00:00Z', '2026-10-05T11:00:00Z', 'available', null)
      }
      const stored = await apiRequest(request, 'GET', `/api/customers/interactions?entityId=${personId}&limit=100`, { token })
      expect(stored.status(), await stored.text()).toBe(200)
      const storedItems = await stored.json() as { items: Array<{ id: string; scheduledAt: string; durationMinutes: number }> }
      expect(storedItems.items.find((item) => item.id === visitId)).toMatchObject({ scheduledAt: '2026-10-05T13:15:00.000Z', durationMinutes: 45 })
    } finally {
      for (const id of interactionIds) await deleteEntityIfExists(request, token, '/api/customers/interactions', id)
      await deleteEntityIfExists(request, token, '/api/planner/availability', ruleId)
      await deleteEntityIfExists(request, token, subjectType === 'staff' ? '/api/staff/team-members' : '/api/resources/resources', subjectId)
      await deleteUserIfExists(request, token, staffUserId)
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
    }
  })
}
