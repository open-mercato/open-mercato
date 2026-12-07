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
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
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
