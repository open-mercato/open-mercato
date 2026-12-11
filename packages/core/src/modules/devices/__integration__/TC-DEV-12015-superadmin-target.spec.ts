import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg, createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { createOrganizationInDb, deleteOrganizationInDb, deleteUserAclInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deserializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'

export const integrationMeta = { dependsOnModules: ['auth', 'directory', 'devices', 'audit_logs'] }

const ADMIN_PATH = '/api/devices/admin/devices'
const AUDIT_PATH = '/api/audit_logs/audit-logs/actions'

type DeviceState = {
  id: string
  user_id: string
  push_token: string | null
  push_provider: string | null
  deleted_at: string | null
  updated_at: string
}

type Fixture = {
  rootToken: string
  tenantId: string
  organizationId: string
  actor: { id: string; token: string }
  ordinary: { id: string; token: string }
  protectedOwner: { id: string; token: string }
  superActor: { id: string; token: string }
  superRoleId: string
  ordinaryRoleId: string
  userIds: string[]
  organizationIds: string[]
}

async function devicesFor(userIds: string[]): Promise<DeviceState[]> {
  return withClient(async (client) => {
    const result = await client.query<DeviceState>(
      `select id::text, user_id::text, push_token, push_provider,
              deleted_at::text, updated_at::text
         from user_devices where user_id = any($1::uuid[]) order by id`,
      [userIds],
    )
    return result.rows
  })
}

async function sourceState(logId: string): Promise<string> {
  return withClient(async (client) => {
    const result = await client.query<{ execution_state: string }>('select execution_state from action_logs where id = $1', [logId])
    expect(result.rows).toHaveLength(1)
    return result.rows[0].execution_state
  })
}

async function withFixture(request: APIRequestContext, run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const rootToken = await getAuthToken(request, 'superadmin')
  const { tenantId, organizationId } = getTokenContext(rootToken)
  const stamp = randomUUID()
  const roleIds: string[] = []
  const userIds: string[] = []
  const organizationIds: string[] = []
  try {
    async function role(label: string, isSuperAdmin: boolean, organizations: string[] | null): Promise<string> {
      const roleId = await createRoleFixture(request, rootToken, { name: `TC-DEV-12015 ${label} ${stamp}`, tenantId })
      roleIds.push(roleId)
      const response = await apiRequest(request, 'PUT', '/api/auth/roles/acl', {
        token: rootToken,
        data: { roleId, features: ['devices.*', 'auth.users.list', 'audit_logs.*'], organizations, isSuperAdmin },
      })
      expect(response.status(), 'fixture role ACL should be saved').toBe(200)
      return roleId
    }
    const actorRoleId = await role('actor', false, [organizationId])
    const ordinaryRoleId = await role('ordinary', false, null)
    const superRoleId = await role('superadmin', true, null)
    async function user(label: string, roleId: string, selectedOrganizationId = organizationId) {
      const email = `tc-dev-12015-${label}-${stamp}@example.com`
      const password = `Aa1!${randomBytes(20).toString('hex')}`
      const id = await createUserFixture(request, rootToken, { email, password, organizationId: selectedOrganizationId, roles: [roleId] })
      userIds.push(id)
      return { id, token: await getAuthToken(request, email, password) }
    }
    await run({
      rootToken,
      tenantId,
      organizationId,
      actor: await user('actor', actorRoleId),
      ordinary: await user('ordinary', ordinaryRoleId),
      protectedOwner: await user('protected', superRoleId),
      superActor: await user('super-actor', superRoleId),
      superRoleId,
      ordinaryRoleId,
      userIds,
      organizationIds,
    })
  } finally {
    await withClient(async (client) => {
      await client.query('delete from user_devices where user_id = any($1::uuid[])', [userIds])
    })
    for (const userId of userIds) {
      await deleteUserAclInDb(userId)
      await deleteUserIfExists(request, rootToken, userId)
    }
    for (const roleId of roleIds.reverse()) await deleteRoleIfExists(request, rootToken, roleId)
    for (const organizationId of organizationIds) await deleteOrganizationInDb(organizationId)
  }
}

function devicePayload(userId: string) {
  return { userId, deviceId: `tc-dev-12015-${randomUUID()}`, platform: 'ios', pushProvider: 'apns', pushToken: `tc-token-${randomUUID()}` }
}

async function writeDevice(
  request: APIRequestContext,
  fixture: Fixture,
  token: string,
  method: 'POST' | 'PUT' | 'DELETE',
  path: string,
  data?: unknown,
): Promise<APIResponse> {
  return apiRequestWithSelectedOrg(request, method, path, { token, selectedOrgId: fixture.organizationId, data })
}

async function registerDevice(request: APIRequestContext, fixture: Fixture, token: string, ownerId: string) {
  const response = await writeDevice(request, fixture, token, 'POST', ADMIN_PATH, devicePayload(ownerId))
  const body = await readJsonSafe<{ id?: string }>(response)
  expect(response.status(), 'authorized registration should succeed').toBe(201)
  return { id: expectId(body?.id, 'registration should return the device id'), response }
}

async function promoteOwner(request: APIRequestContext, fixture: Fixture): Promise<void> {
  const response = await apiRequest(request, 'PUT', '/api/auth/users', {
    token: fixture.rootToken,
    data: { id: fixture.ordinary.id, roles: [fixture.superRoleId] },
  })
  expect(response.status(), 'fixture owner promotion should succeed').toBe(200)
}

test('non-super-admin POST, PUT and DELETE refuse role-derived super-admin targets without changing records', async ({ request }) => {
  await withFixture(request, async (fixture) => {
    const created = await registerDevice(request, fixture, fixture.superActor.token, fixture.protectedOwner.id)
    const before = await devicesFor([fixture.protectedOwner.id])
    const requests = [
      () => writeDevice(request, fixture, fixture.actor.token, 'POST', ADMIN_PATH, devicePayload(fixture.protectedOwner.id)),
      () => writeDevice(request, fixture, fixture.actor.token, 'PUT', `${ADMIN_PATH}/${created.id}`, { pushToken: `denied-${randomUUID()}`, pushProvider: 'expo' }),
      () => writeDevice(request, fixture, fixture.actor.token, 'DELETE', `${ADMIN_PATH}/${created.id}`),
    ]
    for (const run of requests) {
      const response = await run()
      expect(response.status()).toBe(403)
      expect(await devicesFor([fixture.protectedOwner.id])).toEqual(before)
    }
  })
})

test('super-admin actors, ordinary targets and own devices remain writable', async ({ request }) => {
  await withFixture(request, async (fixture) => {
    for (const control of [
      { token: fixture.superActor.token, ownerId: fixture.protectedOwner.id },
      { token: fixture.actor.token, ownerId: fixture.ordinary.id },
      { token: fixture.actor.token, ownerId: fixture.actor.id },
    ]) {
      const created = await registerDevice(request, fixture, control.token, control.ownerId)
      const updated = await writeDevice(request, fixture, control.token, 'PUT', `${ADMIN_PATH}/${created.id}`, { clientAppVersion: 'control-updated' })
      expect(updated.status()).toBe(200)
      const deleted = await writeDevice(request, fixture, control.token, 'DELETE', `${ADMIN_PATH}/${created.id}`)
      expect(deleted.status()).toBe(200)
      const rows = await devicesFor([control.ownerId])
      expect(rows.find((row) => row.id === created.id)?.deleted_at).toBeTruthy()
    }
  })
})

test('organization-restricted device admins cannot mutate another organization', async ({ request }) => {
  await withFixture(request, async (fixture) => {
    const foreignOrganizationId = await createOrganizationInDb({ name: `TC-DEV-12015 foreign ${randomUUID()}`, tenantId: fixture.tenantId })
    fixture.organizationIds.push(foreignOrganizationId)
    const ownerId = await createUserFixture(request, fixture.rootToken, {
      email: `tc-dev-12015-other-org-${randomUUID()}@example.com`,
      password: `Aa1!${randomBytes(20).toString('hex')}`,
      organizationId: foreignOrganizationId,
      roles: [fixture.ordinaryRoleId],
    })
    fixture.userIds.push(ownerId)
    const created = await apiRequestWithSelectedOrg(request, 'POST', ADMIN_PATH, {
      token: fixture.superActor.token, selectedOrgId: foreignOrganizationId, data: devicePayload(ownerId),
    })
    expect(created.status()).toBe(201)
    const body = await readJsonSafe<{ id?: string }>(created)
    const deviceId = expectId(body?.id, 'foreign-org fixture registration should return id')
    const before = await devicesFor([ownerId])
    for (const [method, path, data] of [
      ['POST', ADMIN_PATH, devicePayload(ownerId)],
      ['PUT', `${ADMIN_PATH}/${deviceId}`, { clientAppVersion: 'denied' }],
      ['DELETE', `${ADMIN_PATH}/${deviceId}`, undefined],
    ] as const) {
      expect((await writeDevice(request, fixture, fixture.actor.token, method, path, data)).status()).toBe(403)
      expect(await devicesFor([ownerId])).toEqual(before)
    }
  })
})

test('foreign-tenant device records cannot be probed or changed by a device admin', async ({ request }) => {
  await withFixture(request, async (fixture) => {
    const tenantId = randomUUID()
    const ownerId = randomUUID()
    const deviceId = randomUUID()
    let organizationId: string | null = null
    try {
      await withClient(async (client) => {
        await client.query('insert into tenants (id, name, is_active, created_at, updated_at) values ($1, $2, true, now(), now())', [tenantId, `TC-DEV-12015 ${tenantId}`])
      })
      organizationId = await createOrganizationInDb({ name: `TC-DEV-12015 ${tenantId}`, tenantId })
      await withClient(async (client) => {
        await client.query('insert into users (id, tenant_id, organization_id, email, is_confirmed, created_at, updated_at) values ($1, $2, $3, $4, true, now(), now())', [ownerId, tenantId, organizationId, `${ownerId}@example.com`])
        await client.query('insert into user_devices (id, tenant_id, organization_id, user_id, device_id, platform, last_seen_at, created_at, updated_at) values ($1, $2, $3, $4, $5, $6, now(), now(), now())', [deviceId, tenantId, organizationId, ownerId, `tc-dev-${deviceId}`, 'ios'])
      })
      const before = await devicesFor([ownerId])
      const create = await writeDevice(request, fixture, fixture.actor.token, 'POST', ADMIN_PATH, devicePayload(ownerId))
      expect(create.status()).toBe(400)
      for (const method of ['PUT', 'DELETE'] as const) {
        const response = await writeDevice(request, fixture, fixture.actor.token, method, `${ADMIN_PATH}/${deviceId}`, method === 'PUT' ? { clientAppVersion: 'denied' } : undefined)
        expect(response.status()).toBe(404)
      }
      expect(await devicesFor([ownerId])).toEqual(before)
    } finally {
      await withClient(async (client) => {
        await client.query('delete from user_devices where id = $1', [deviceId])
        await client.query('delete from users where id = $1', [ownerId])
      })
      await deleteOrganizationInDb(organizationId)
      await withClient(async (client) => { await client.query('delete from tenants where id = $1', [tenantId]) })
    }
  })
})

test('register undo checks the owner after promotion and leaves a rejected source action available', async ({ request }) => {
  await withFixture(request, async (fixture) => {
    const created = await registerDevice(request, fixture, fixture.actor.token, fixture.ordinary.id)
    const operation = deserializeOperationMetadata(created.response.headers()['x-om-operation'])
    expect(operation).toBeTruthy()
    await promoteOwner(request, fixture)
    const before = await devicesFor([fixture.ordinary.id])
    const denied = await apiRequest(request, 'POST', `${AUDIT_PATH}/undo`, { token: fixture.actor.token, data: { undoToken: operation!.undoToken } })
    expect(denied.status()).toBe(403)
    expect(await devicesFor([fixture.ordinary.id])).toEqual(before)
    expect(await sourceState(operation!.id)).toBe('done')
    const allowed = await apiRequest(request, 'POST', `${AUDIT_PATH}/undo`, { token: fixture.superActor.token, data: { undoToken: operation!.undoToken } })
    expect(allowed.status()).toBe(200)
    expect((await devicesFor([fixture.ordinary.id]))[0].deleted_at).toBeTruthy()
  })
})

test('deactivation redo checks current owner privileges before consuming the undone action', async ({ request }) => {
  await withFixture(request, async (fixture) => {
    const created = await registerDevice(request, fixture, fixture.actor.token, fixture.ordinary.id)
    const deleted = await writeDevice(request, fixture, fixture.actor.token, 'DELETE', `${ADMIN_PATH}/${created.id}`)
    expect(deleted.status()).toBe(200)
    const operation = deserializeOperationMetadata(deleted.headers()['x-om-operation'])
    expect(operation).toBeTruthy()
    const undone = await apiRequest(request, 'POST', `${AUDIT_PATH}/undo`, { token: fixture.actor.token, data: { undoToken: operation!.undoToken } })
    expect(undone.status()).toBe(200)
    await promoteOwner(request, fixture)
    const before = await devicesFor([fixture.ordinary.id])
    const denied = await apiRequest(request, 'POST', `${AUDIT_PATH}/redo`, { token: fixture.actor.token, data: { logId: operation!.id } })
    expect(denied.status()).toBe(403)
    expect(await devicesFor([fixture.ordinary.id])).toEqual(before)
    expect(await sourceState(operation!.id)).toBe('undone')
    const allowed = await apiRequest(request, 'POST', `${AUDIT_PATH}/redo`, { token: fixture.superActor.token, data: { logId: operation!.id } })
    expect(allowed.status()).toBe(200)
    expect((await devicesFor([fixture.ordinary.id]))[0].deleted_at).toBeTruthy()
  })
})
