import { getRecordLockSettings, saveRecordLockSettings } from './helpers/recordLocks'
import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { getTokenContext, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['record_locks', 'staff', 'business_rules', 'data_sync'] }

test('existing lock hosts retain read access and staff self-service remains owner scoped', async ({ request }) => {
  test.setTimeout(180_000)
  const superadminToken = await getAuthToken(request, 'superadmin')
  const previousSettings = await getRecordLockSettings(request, superadminToken)
  const adminToken = await getAuthToken(request, 'admin')
  const scope = getTokenContext(adminToken)
  const manager = await createMinimalRoleUser(request, {
    label: 'lock-host-manager',
    features: ['record_locks.view', 'business_rules.view', 'data_sync.configure', 'staff.view', 'staff.leave_requests.manage'],
  })
  const lockOnly = await createMinimalRoleUser(request, { label: 'lock-host-denied', features: ['record_locks.view'] })
  const owner = await createMinimalRoleUser(request, {
    label: 'lock-host-owner', features: ['record_locks.view', 'staff.my_leave_requests.view'],
  })
  const cleanup: Array<() => Promise<void>> = []
  const create = async (path: string, data: Record<string, unknown>, idPath?: (id: string) => string) => {
    const response = await apiRequest(request, 'POST', path, { token: adminToken, data })
    const body = await readJsonSafe<{ id?: string }>(response)
    expect(response.ok(), `${path}: ${response.status()} ${JSON.stringify(body)}`).toBe(true)
    const id = expectId(body?.id, `Created ${path}`)
    cleanup.unshift(async () => {
      const removed = await apiRequest(request, 'DELETE', idPath ? idPath(id) : `${path}?id=${id}`, { token: adminToken })
      expect([200, 404]).toContain(removed.status())
    })
    return id
  }
  const checkReader = async (resourceKind: string, resourceId: string, token: string, permitted: boolean) => {
    const target = { resourceKind, resourceId }
    const acquired = await apiRequest(request, 'POST', '/api/record_locks/acquire', { token, data: target })
    const acquiredBody = await readJsonSafe<{ lock?: { token?: string | null }; code?: string }>(acquired)
    expect(acquired.status(), `${resourceKind} acquire ${JSON.stringify(acquiredBody)}`).toBe(permitted ? 200 : 404)
    if (permitted) {
      expect(acquiredBody?.lock?.token, `${resourceKind} must participate in locking`).toEqual(expect.any(String))
      cleanup.unshift(async () => {
        await apiRequest(request, 'POST', '/api/record_locks/release', {
          token, data: { ...target, token: acquiredBody?.lock?.token ?? undefined, reason: 'cancelled' },
        })
      })
    } else {
      expect(acquiredBody?.code).toBe('record_not_found')
    }
    const validated = await apiRequest(request, 'POST', '/api/record_locks/validate', { token, data: target })
    expect(validated.status(), `${resourceKind} validate`).toBe(permitted ? 200 : 404)
    if (permitted) {
      const released = await apiRequest(request, 'POST', '/api/record_locks/release', {
        token, data: { ...target, token: acquiredBody?.lock?.token ?? undefined, reason: 'cancelled' },
      })
      expect(released.ok()).toBe(true)
    }
  }

  try {
    await saveRecordLockSettings(request, superadminToken, {
      ...previousSettings, enabled: true, strategy: 'optimistic', enabledResources: ['*'],
    })
    const ruleSetId = await create('/api/business_rules/sets', {
      tenantId: scope.tenantId, organizationId: scope.organizationId,
      setId: `qa-${randomUUID()}`, setName: 'QA existing lock host',
    })
    const scheduleId = await create('/api/data_sync/schedules', {
      integrationId: `qa-lock-host-${randomUUID()}`, entityType: 'customers:customer_entity', direction: 'import',
      scheduleType: 'interval', scheduleValue: '1h', isEnabled: false,
    }, (id) => `/api/data_sync/schedules/${id}`)
    const memberId = await create('/api/staff/team-members', { displayName: 'QA lock owner', userId: owner.userId })
    const otherMemberId = await create('/api/staff/team-members', { displayName: 'QA other lock member' })
    const roleId = await create('/api/staff/team-roles', { name: `QA lock role ${randomUUID()}` })
    const createLeave = (memberId: string) => create('/api/staff/leave-requests', {
      memberId, timezone: 'UTC', startDate: '2027-01-11T00:00:00.000Z', endDate: '2027-01-12T00:00:00.000Z',
    })
    const ownLeaveId = await createLeave(memberId)
    const otherLeaveId = await createLeave(otherMemberId)

    for (const [resourceKind, resourceId] of [
      ['business_rules.ruleSet', ruleSetId], ['data_sync.schedule', scheduleId],
      ['staff.teamMember', memberId], ['staff.teamRole', roleId], ['staff.leaveRequest', ownLeaveId],
    ]) {
      await checkReader(resourceKind, resourceId, manager.token, true)
      await checkReader(resourceKind, resourceId, lockOnly.token, false)
    }
    for (const resourceKind of ['staff.leaveRequest', 'staff.leave_request']) {
      await checkReader(resourceKind, ownLeaveId, owner.token, true)
      await checkReader(resourceKind, otherLeaveId, owner.token, false)
      await checkReader(resourceKind, otherLeaveId, manager.token, true)
    }
    await checkReader('unregistered.target', randomUUID(), manager.token, false)
  } finally {
    try {
      for (const remove of cleanup) await remove()
    } finally {
      await owner.cleanup()
      await lockOnly.cleanup()
      await manager.cleanup()
      await saveRecordLockSettings(request, superadminToken, previousSettings)
    }
  }
})
