import { randomUUID } from 'node:crypto'
import { expect, type APIRequestContext } from '@playwright/test'
import { z } from 'zod'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { createUserFixture, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { expectStatus, withRelationshipHealthEditor } from './helpers/relationshipHealth'

export const integrationMeta = {
  dependsOnModules: ['customers', 'directory', 'auth', 'entities', 'configs'],
  optionalModules: ['upgrade_actions'],
}

const companyProfile = 'customers:customer_company_profile'
const actionId = 'customers.encrypt-legacy-relationship-health'
const upgradePath = '/api/upgrade_actions/actions'
const definitionsPath = '/api/entities/definitions'
const test = withRelationshipHealthEditor()

type TenantScope = { token: string; tenantId: string; organizationId: string; headers: Record<string, string> }

async function profileId(companyId: string) {
  return withClient(async (client) => {
    const { rows } = await client.query<{ id: string }>('select id from customer_companies where entity_id = $1', [companyId])
    return z.string().uuid().parse(rows[0]?.id)
  })
}

async function storedMirror(profile: string) {
  return withClient(async (client) => (await client.query<{ value_text: string | null }>(
    'select value_text from custom_field_values where entity_id = $1 and record_id = $2 and field_key = $3 and deleted_at is null',
    [companyProfile, profile, 'relationship_health'],
  )).rows.map(({ value_text }) => value_text))
}

async function indexedMirror(profile: string) {
  return withClient(async (client) => (await client.query<{ doc: Record<string, unknown> }>(
    'select doc from entity_indexes where entity_type = $1 and entity_id = $2 and deleted_at is null',
    [companyProfile, profile],
  )).rows[0]?.doc?.['cf:relationship_health'])
}

async function definitionEncryption(tenantId: string) {
  return withClient(async (client) => (await client.query<{ config_json: Record<string, unknown> | null }>(
    'select config_json from custom_field_defs where tenant_id = $1 and entity_id = $2 and key = $3 and deleted_at is null',
    [tenantId, companyProfile, 'relationship_health'],
  )).rows.map(({ config_json }) => config_json?.encrypted === true))
}

async function requireUpgradeActions(request: APIRequestContext, token: string) {
  const modules = await apiRequest(request, 'GET', '/api/configs/modules', { token })
  await expectStatus(modules)
  const { modules: enabled } = z.object({ modules: z.array(z.object({ id: z.string() })) }).parse(await readJsonSafe(modules))
  test.skip(!enabled.some(({ id }) => id === 'upgrade_actions'), 'Requires the upgrade_actions module.')
  const probe = await apiRequest(request, 'POST', upgradePath, { token, data: { actionId: '' } })
  test.skip(probe.status() === 403, 'Requires UPGRADE_ACTIONS_ENABLED=true on the app server.')
  expect(probe.status()).toBe(400)
}

test('TC-CRM-7700 a native health save stores the legacy mirror encrypted and reads it back in plain text', async ({ health, editor }) => {
  const api = health.customers('companies', { token: editor })
  const id = await api.create({ relationshipHealth: 'healthy' })
  await api.expectHealth(id, 'healthy', 'healthy')
  expect((await api.list({ id })).items).toMatchObject([{ id, relationship_health: 'healthy', cf_relationship_health: 'healthy' }])
  test.skip(!isTenantDataEncryptionEnabled(), 'Requires tenant data encryption for the at-rest assertions.')
  const profile = await profileId(id)
  const [stored] = await storedMirror(profile)
  expect(stored).not.toBe('healthy')
  expect(isEncryptedPayloadShape(stored)).toBe(true)
  await expect.poll(async () => isEncryptedPayloadShape(await indexedMirror(profile)), { intervals: [250, 500, 1000], timeout: 10_000 }).toBe(true)
})

test('TC-CRM-7700 the encryption upgrade seals one disposable tenant, refreshes its index row and needs tenant-wide authority', async ({ request, health }) => {
  test.skip(!isTenantDataEncryptionEnabled(), 'Requires tenant data encryption.')
  const superadmin = await withCredentialIsolatedRequest((login) => getAuthToken(login, 'superadmin'))
  await requireUpgradeActions(request, superadmin)

  const seedPlainMirror = async (scope: TenantScope) => {
    const data = {
      entityId: companyProfile, key: 'relationship_health', kind: 'select',
      configJson: { label: 'Relationship health', options: ['healthy', 'monitor', 'at_risk'], filterable: true, listVisible: true },
    }
    await expectStatus(await apiRequest(request, 'POST', definitionsPath, { token: scope.token, headers: scope.headers, data }))
    health.onCleanup(async () => expectStatus(await apiRequest(request, 'DELETE', definitionsPath, {
      token: scope.token, headers: scope.headers, data: { entityId: companyProfile, key: 'relationship_health' },
    })))
    const api = health.customers('companies', scope)
    const id = await api.create({ relationshipHealth: 'monitor' })
    const profile = await profileId(id)
    expect(await storedMirror(profile)).toEqual(['monitor'])
    await expect.poll(() => indexedMirror(profile), { intervals: [250, 500, 1000], timeout: 10_000 }).toBe('monitor')
    return { api, id, profile }
  }

  const target = await health.tenant()
  const unrelated = await health.tenant()
  health.onCleanup(() => withClient((client) => client.query(
    'delete from upgrade_action_runs where tenant_id = any($1::uuid[]) and action_id = $2',
    [[target.tenantId, unrelated.tenantId], actionId],
  )))
  const sealedTenant = await seedPlainMirror(target)
  const untouchedTenant = await seedPlainMirror(unrelated)
  expect(await definitionEncryption(target.tenantId)).not.toContain(true)

  const email = `health-upgrade-${randomUUID()}@example.test`
  const password = `Fixture-${randomUUID()}!7`
  const orgAdminId = await createUserFixture(request, target.token, { organizationId: target.organizationId, email, password, roles: [] })
  health.onCleanup(() => deleteUserIfExists(request, target.token, orgAdminId))
  await expectStatus(await apiRequest(request, 'PUT', '/api/auth/users/acl', {
    token: target.token,
    data: { userId: orgAdminId, tenantId: target.tenantId, organizations: [target.organizationId], isSuperAdmin: false, features: ['configs.manage'] },
  }))
  const orgAdmin = await withCredentialIsolatedRequest((login) => getAuthToken(login, email, password))
  const denied = await apiRequest(request, 'POST', upgradePath, { token: orgAdmin, headers: target.headers, data: { actionId } })
  await expectStatus(denied, 403)
  expect(await readJsonSafe(denied)).toMatchObject({ code: 'UPGRADE_ACTION_TENANT_SCOPE_REQUIRED' })
  expect(await storedMirror(sealedTenant.profile)).toEqual(['monitor'])
  expect(await definitionEncryption(target.tenantId)).not.toContain(true)

  const run = await apiRequest(request, 'POST', upgradePath, { token: target.token, headers: target.headers, data: { actionId } })
  await expectStatus(run)
  expect(await readJsonSafe(run)).toMatchObject({ status: 'completed' })

  const [sealed] = await storedMirror(sealedTenant.profile)
  expect(isEncryptedPayloadShape(sealed)).toBe(true)
  expect(await definitionEncryption(target.tenantId)).not.toContain(false)
  await sealedTenant.api.expectHealth(sealedTenant.id, 'monitor', 'monitor')
  await expect.poll(async () => isEncryptedPayloadShape(await indexedMirror(sealedTenant.profile)), { intervals: [250, 500, 1000], timeout: 10_000 }).toBe(true)

  expect(await storedMirror(untouchedTenant.profile)).toEqual(['monitor'])
  expect(await indexedMirror(untouchedTenant.profile)).toBe('monitor')
  expect(await definitionEncryption(unrelated.tenantId)).not.toContain(true)
  await untouchedTenant.api.expectHealth(untouchedTenant.id, 'monitor', 'monitor')
})
