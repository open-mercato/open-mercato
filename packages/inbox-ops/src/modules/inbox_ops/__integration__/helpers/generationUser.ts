import { randomUUID } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { getTokenScope } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/modules/core/__integration__/helpers/authFixtures'

// Extraction, translation and reprocessing share one per-user allowance.
// Keep each suite independent of earlier tests and other workers.
export async function createInboxGenerationUser(request: APIRequestContext) {
  const admin = await getAuthToken(request, 'admin')
  const { organizationId } = getTokenScope(admin)
  const name = `inbox-generation-${randomUUID()}`
  const email = `${name}@example.com`
  const password = `Qa!${randomUUID()}8`
  let userId: string | null = null
  const roleId = await createRoleFixture(request, admin, { name })
  const cleanup = async (client: APIRequestContext) => {
    await deleteUserIfExists(client, admin, userId)
    await deleteRoleIfExists(client, admin, roleId)
  }

  try {
    await setRoleAclFeatures(request, admin, {
      roleId,
      features: ['inbox_ops.proposals.view', 'inbox_ops.proposals.manage', 'inbox_ops.log.view'],
      organizations: [organizationId],
    })
    userId = await createUserFixture(request, admin, { email, password, organizationId, roles: [roleId], name })
    const token = await getAuthToken(request, email, password)
    return { token, admin, cleanup }
  } catch (error) {
    await cleanup(request)
    throw error
  }
}
