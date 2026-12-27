import { createOrganizationFixture, createRoleFixture, createUserFixture, setRoleAclFeatures, deleteOrganizationIfExists, deleteRoleIfExists, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { createQueue } from '@open-mercato/queue'
import { eventScopeProvenanceVersion } from '@open-mercato/shared/lib/events/organization-scope'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { getRecordLockSettings, saveRecordLockSettings } from './helpers/recordLocks'
import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { getTokenContext, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['record_locks', 'staff', 'business_rules', 'data_sync', 'resources', 'dictionaries', 'notifications'] }

test('existing lock hosts retain read access and staff self-service remains owner scoped', async ({ request }) => {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const previousSettings = await getRecordLockSettings(request, superadminToken)
  const adminToken = await getAuthToken(request, 'admin')
  const scope = getTokenContext(adminToken)
  const manager = await createMinimalRoleUser(request, {
    label: 'lock-host-manager',
    features: ['record_locks.view', 'business_rules.view', 'data_sync.configure', 'staff.view', 'staff.leave_requests.manage', 'resources.view', 'dictionaries.view'],
  })
  const lockOnly = await createMinimalRoleUser(request, { label: 'lock-host-denied', features: ['record_locks.view'] })
  const owner = await createMinimalRoleUser(request, {
    label: 'lock-host-owner', features: ['record_locks.view', 'staff.my_leave_requests.view'],
  })
  const queue = createQueue('events', 'local', { baseDir: process.env.QUEUE_BASE_DIR })
  const notificationMarkers: string[] = []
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
  const checkReader = async (resourceKind: string, resourceId: string, token: string, permitted: boolean, headers?: Record<string, string>) => {
    const target = { resourceKind, resourceId }
    const acquired = await apiRequest(request, 'POST', '/api/record_locks/acquire', { token, headers, data: target })
    const acquiredBody = await readJsonSafe<{ lock?: { token?: string | null }; code?: string }>(acquired)
    expect(acquired.status(), `${resourceKind} acquire ${JSON.stringify(acquiredBody)}`).toBe(permitted ? 200 : 404)
    if (permitted) {
      expect(acquiredBody?.lock?.token, `${resourceKind} must participate in locking`).toEqual(expect.any(String))
    } else {
      expect(acquiredBody?.code).toBe('record_not_found')
    }
    try {
      const validated = await apiRequest(request, 'POST', '/api/record_locks/validate', { token, headers, data: target })
      expect(validated.status(), `${resourceKind} validate`).toBe(permitted ? 200 : 404)
    } finally {
      if (permitted) {
        const released = await apiRequest(request, 'POST', '/api/record_locks/release', {
          token, headers, data: { ...target, token: acquiredBody?.lock?.token ?? undefined, reason: 'cancelled' },
        })
        expect(released.ok()).toBe(true)
      }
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

    const resourceTypeId = await create('/api/resources/resource-types', {
      tenantId: scope.tenantId, organizationId: scope.organizationId, name: `QA lock resource type ${randomUUID()}`,
    })
    const dictionaryId = await create('/api/dictionaries', {
      key: `qa-lock-host-${randomUUID()}`, name: 'QA lock dictionary',
    }, (id) => `/api/dictionaries/${id}`)
    const managerDeliveries = new Map<string, string>()
    for (const [resourceKind, resourceId] of [
      ['business_rules.ruleSet', ruleSetId], ['data_sync.schedule', scheduleId],
      ['staff.teamMember', memberId], ['staff.teamRole', roleId], ['staff.leaveRequest', ownLeaveId],
      ['resources.resourceType', resourceTypeId], ['resources.resource_type', resourceTypeId], ['dictionaries.dictionary', dictionaryId],
    ]) {
      await checkReader(resourceKind, resourceId, manager.token, true)
      await checkReader(resourceKind, resourceId, lockOnly.token, false)
      const marker = randomUUID()
      notificationMarkers.push(marker)
      managerDeliveries.set(marker, resourceKind)
      await queue.enqueue({
        event: 'record_locks.incoming_changes.available',
        payload: { tenantId: scope.tenantId, organizationId: scope.organizationId, resourceKind, resourceId,
          recipientUserIds: [manager.userId, lockOnly.userId], incomingActionLogId: marker },
        options: scope, scopeProvenance: eventScopeProvenanceVersion,
        targetSubscriberIds: ['record_locks:incoming-changes-notification'],
      })
    }
    // Drain once for these independent markers. Check each delivery separately, including duplicates.
    await drainIntegrationQueue('events')
    const deliveries = await withClient(async (client) => (await client.query<{
      source_entity_id: string
      recipient_user_id: string
    }>(
      'select source_entity_id, recipient_user_id from notifications where tenant_id=$1 and source_entity_id=any($2::uuid[])',
      [scope.tenantId, [...managerDeliveries.keys()]],
    )).rows)
    for (const [marker, resourceKind] of managerDeliveries) {
      const recipients = deliveries.filter((row) => row.source_entity_id === marker).map((row) => row.recipient_user_id)
      expect(recipients, `${resourceKind} real recipient delivery`).toEqual([manager.userId])
    }
    for (const resourceKind of ['staff.leaveRequest', 'staff.leave_request']) {
      await checkReader(resourceKind, ownLeaveId, owner.token, true)
      await checkReader(resourceKind, otherLeaveId, owner.token, false)
      await checkReader(resourceKind, otherLeaveId, manager.token, true)
    }
    const childOrganizationId = await createOrganizationFixture(request, superadminToken, {
      name: `QA lock inherited dictionary ${randomUUID()}`, tenantId: scope.tenantId, parentId: scope.organizationId,
    })
    const childRoleId = await createRoleFixture(request, superadminToken, { tenantId: scope.tenantId, name: `QA child dictionary ${randomUUID()}` })
    const password = `QAchild!${randomUUID()}`
    const email = `qa-lock-child-${randomUUID()}@example.test`
    let childUserId: string | null = null
    try {
      await setRoleAclFeatures(request, superadminToken, { roleId: childRoleId, features: ['record_locks.view', 'dictionaries.view'], organizations: [childOrganizationId] })
      childUserId = await createUserFixture(request, superadminToken, { email, password, organizationId: childOrganizationId, roles: [childRoleId] })
      const childToken = await getAuthToken(request, email, password)
      const headers = { Cookie: `om_selected_org=${childOrganizationId}` }
      const detail = await apiRequest(request, 'GET', `/api/dictionaries/${dictionaryId}`, { token: childToken, headers })
      expect(detail.status(), 'Canonical inherited dictionary read').toBe(200)
      await checkReader('dictionaries.dictionary', dictionaryId, childToken, true, headers)
      const marker = randomUUID()
      notificationMarkers.push(marker)
      await queue.enqueue({
        event: 'record_locks.incoming_changes.available',
        payload: { tenantId: scope.tenantId, organizationId: childOrganizationId, resourceKind: 'dictionaries.dictionary', resourceId: dictionaryId,
          recipientUserIds: [childUserId, lockOnly.userId], incomingActionLogId: marker },
        options: { tenantId: scope.tenantId, organizationId: childOrganizationId }, scopeProvenance: eventScopeProvenanceVersion,
        targetSubscriberIds: ['record_locks:incoming-changes-notification'],
      })
      await drainIntegrationQueue('events')
      const recipients = await withClient(async (client) => (await client.query<{ recipient_user_id: string }>(
        'select recipient_user_id from notifications where tenant_id=$1 and source_entity_id=$2', [scope.tenantId, marker])).rows)
      expect(recipients.map((row) => row.recipient_user_id)).toEqual([childUserId])
    } finally {
      await deleteUserIfExists(request, superadminToken, childUserId)
      await deleteRoleIfExists(request, superadminToken, childRoleId)
      await deleteOrganizationIfExists(request, superadminToken, childOrganizationId)
    }
    await checkReader('unregistered.target', randomUUID(), manager.token, false)
  } finally {
    await queue.close()
    await withClient((client) => client.query('delete from notifications where tenant_id=$1 and source_entity_id=any($2::uuid[])', [scope.tenantId, notificationMarkers]))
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
