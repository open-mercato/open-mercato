import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { createPersonFixture, deletePersonIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createStaffTeamMemberFixture, deleteStaffEntityIfExists } from '@open-mercato/core/helpers/integration/staffFixtures'
import { deleteMessageIfExists } from './helpers'

export const integrationMeta = { dependsOnModules: ['customers', 'messages', 'staff'] }

type LinkedObject = { entityId: string; preview?: { title?: string } | null; snapshot?: unknown }

test('shows only linked record details the recipient has permission to view', async ({ request }) => {
  const adminToken = await getAuthToken(request, 'admin')
  const { tenantId, organizationId } = getTokenScope(adminToken)
  const stamp = randomUUID()
  const roleName = `qa-msg-object-${stamp}`
  const email = `${roleName}@example.test`
  const password = `QaPreview1!${stamp}`
  const customerName = `Customer ${stamp}`
  const staffName = `Colleague ${stamp}`
  let roleId: string | null = null
  let recipientId: string | null = null
  let customerId: string | null = null
  let staffId: string | null = null
  let messageId: string | null = null

  try {
    roleId = await createRoleFixture(request, adminToken, { name: roleName, tenantId })
    await setRoleAclFeatures(request, adminToken, {
      roleId,
      features: ['messages.view', 'customers.people.view'],
      organizations: [organizationId],
    })
    recipientId = await createUserFixture(request, adminToken, {
      email, password, organizationId, roles: [roleName],
    })
    const recipientToken = await getAuthToken(request, email, password)
    customerId = await createPersonFixture(request, adminToken, {
      firstName: 'Customer', lastName: stamp, displayName: customerName,
    })
    staffId = await createStaffTeamMemberFixture(request, adminToken, { displayName: staffName })
    const sent = await apiRequest(request, 'POST', '/api/messages', {
      token: adminToken,
      data: {
        type: 'messages.defaultWithObjects',
        visibility: 'internal',
        sendViaEmail: false,
        subject: 'Linked records',
        body: 'Records for review',
        recipients: [{ userId: recipientId, type: 'to' }],
        objects: [
          { entityModule: 'customers', entityType: 'person', entityId: customerId },
          { entityModule: 'staff', entityType: 'team_member', entityId: staffId },
        ],
      },
    })
    expect(sent.status()).toBe(201)
    messageId = (await readJsonSafe<{ id: string }>(sent))?.id ?? null
    expect(messageId).toBeTruthy()

    const path = `/api/messages/${messageId}?skipMarkRead=1`
    const senderDetail = await apiRequest(request, 'GET', path, { token: adminToken })
    expect(senderDetail.status()).toBe(200)
    const senderObjects = (await readJsonSafe<{ objects: LinkedObject[] }>(senderDetail))?.objects
    expect(senderObjects?.find((object) => object.entityId === staffId)?.preview?.title).toBe(staffName)

    const recipientDetail = await apiRequest(request, 'GET', path, { token: recipientToken })
    expect(recipientDetail.status()).toBe(200)
    const recipientObjects = (await readJsonSafe<{ objects: LinkedObject[] }>(recipientDetail))?.objects
    expect(recipientObjects?.find((object) => object.entityId === customerId)?.preview?.title).toBe(customerName)
    expect(recipientObjects?.find((object) => object.entityId === staffId)).toMatchObject({
      preview: null, snapshot: null,
    })
  } finally {
    await deleteMessageIfExists(request, adminToken, messageId)
    await deleteStaffEntityIfExists(request, adminToken, '/api/staff/team-members', staffId)
    await deletePersonIfExists(request, adminToken, customerId)
    await deleteUserIfExists(request, adminToken, recipientId)
    await deleteRoleIfExists(request, adminToken, roleId)
  }
})

test('shows a leave request to its owner and to the approving manager', async ({ request }) => {
  const managerToken = await getAuthToken(request, 'admin')
  const { tenantId, organizationId, userId: managerId } = getTokenScope(managerToken)
  const roleName = `qa-leave-preview-${randomUUID()}`
  const password = `QaPreview1!${randomUUID()}`
  const users: string[] = []
  const records: { path: string; id: string }[] = []
  const memberPath = '/api/staff/team-members'
  const leavePath = '/api/staff/leave-requests'
  let roleId: string | null = null
  let messageId: string | null = null
  let ownerToken: string | null = null

  try {
    roleId = await createRoleFixture(request, managerToken, { name: roleName, tenantId })
    await setRoleAclFeatures(request, managerToken, {
      roleId,
      features: ['messages.compose', 'messages.attach', 'messages.view', 'staff.my_leave_requests.view'],
      organizations: [organizationId],
    })
    const employeeEmails = [`${roleName}-owner@example.test`, `${roleName}-colleague@example.test`]
    for (const email of employeeEmails) {
      users.push(await createUserFixture(request, managerToken, { email, password, organizationId, roles: [roleName] }))
    }
    const [ownerId, colleagueId] = users
    const [ownerEmail, colleagueEmail] = employeeEmails
    const createStaffProfile = async (userId: string, label: string) => {
      const member = await apiRequest(request, 'POST', memberPath, {
        token: managerToken, data: { displayName: `${roleName} ${label}`, userId },
      })
      expect(member.status()).toBe(201)
      const id = expectId((await readJsonSafe<{ id: string }>(member))?.id, 'employee staff profile')
      records.push({ path: memberPath, id })
      return id
    }
    const memberId = await createStaffProfile(ownerId, 'owner')
    await createStaffProfile(colleagueId, 'colleague')

    const futureDate = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10)
    const leave = await apiRequest(request, 'POST', leavePath, {
      token: managerToken,
      data: { memberId, timezone: 'UTC', startDate: futureDate, endDate: futureDate },
    })
    expect(leave.status()).toBe(201)
    const leaveId = expectId((await readJsonSafe<{ id: string }>(leave))?.id, 'leave request')
    records.push({ path: leavePath, id: leaveId })

    ownerToken = await getAuthToken(request, ownerEmail, password)
    const colleagueToken = await getAuthToken(request, colleagueEmail, password)
    const sent = await apiRequest(request, 'POST', '/api/messages', {
      token: ownerToken,
      data: {
        type: 'messages.defaultWithObjects',
        visibility: 'internal',
        sendViaEmail: false,
        subject: 'Leave request approval',
        body: 'Please review',
        recipients: [{ userId: managerId, type: 'to' }, { userId: colleagueId, type: 'to' }],
        objects: [{ entityModule: 'staff', entityType: 'leave_request', entityId: leaveId }],
      },
    })
    expect(sent.status()).toBe(201)
    messageId = expectId((await readJsonSafe<{ id: string }>(sent))?.id, 'approval message')

    for (const token of [ownerToken, managerToken]) {
      const response = await apiRequest(request, 'GET', `/api/messages/${messageId}?skipMarkRead=1`, { token })
      expect(response.status()).toBe(200)
      const details = await readJsonSafe<{ objects: LinkedObject[] }>(response)
      expect(details?.objects).toEqual([expect.objectContaining({ entityId: leaveId, preview: expect.any(Object) })])
    }
    const response = await apiRequest(request, 'GET', `/api/messages/${messageId}?skipMarkRead=1`, { token: colleagueToken })
    expect(response.status()).toBe(200)
    const details = await readJsonSafe<{ objects: LinkedObject[] }>(response)
    expect(details?.objects).toEqual([expect.objectContaining({ entityId: leaveId, preview: null, snapshot: null })])
  } finally {
    await deleteMessageIfExists(request, ownerToken, messageId)
    for (const { path, id } of records.reverse()) await deleteStaffEntityIfExists(request, managerToken, path, id)
    for (const id of users) await deleteUserIfExists(request, managerToken, id)
    await deleteRoleIfExists(request, managerToken, roleId)
  }
})
