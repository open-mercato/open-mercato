import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, test as base, type APIRequestContext, type APIResponse } from '@playwright/test'
import { z } from 'zod'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { deleteGeneralEntityIfExists, expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { isReservedTagCategoryKind } from '../lib/reservedTagCategoryKinds'

export const integrationMeta = {
  dependsOnModules: ['customers', 'directory', 'auth', 'entities', 'configs'],
  optionalModules: ['upgrade_actions', 'onboarding'],
}

const dictionaryPath = '/api/customers/dictionaries/relationship_health'
const customPath = '/api/customers/dictionaries/relationship-health'
const settingsPath = '/api/customers/dictionaries/kind-settings'
const upgradePath = '/api/upgrade_actions/actions'
const actionId = 'customers.seed-relationship-health'
const entrySchema = z.object({
  id: z.string().uuid(), value: z.string(), label: z.string(), organizationId: z.string().uuid(),
  isInherited: z.boolean(), updatedAt: z.string(),
})
const settingSchema = z.object({
  id: z.string().uuid(), kind: z.string(), selectionMode: z.enum(['single', 'multi']), visibleInTags: z.boolean(), sortOrder: z.number(),
})
type Entry = z.infer<typeof entrySchema>
type Scope = ReturnType<typeof getTokenContext>

async function json<Schema extends z.ZodType>(response: APIResponse, schema: Schema, status = 200): Promise<z.output<Schema>> {
  expect(response.status(), await response.text()).toBe(status)
  return schema.parse(await readJsonSafe(response))
}

function scopedApi(request: APIRequestContext, token: string, scope: Scope) {
  const send = (method: string, path: string, data?: unknown, updatedAt?: string) =>
    apiRequest(request, method, path, {
      token, data, retryTransport: false,
      headers: {
        Cookie: `om_selected_tenant=${scope.tenantId}; om_selected_org=${scope.organizationId}`,
        ...(updatedAt ? { [OPTIMISTIC_LOCK_HEADER_NAME]: updatedAt } : {}),
      },
    })
  return {
    scope,
    send,
    async entries(path = dictionaryPath) {
      const response = await send('GET', `${path}?labels=base`)
      return (await json(response, z.object({ items: entrySchema.array() }))).items
    },
    async create(value: string, label: string, path = dictionaryPath) {
      return json(await send('POST', path, { value, label }), entrySchema, 201)
    },
    async remove(entry: Entry, path = dictionaryPath) {
      await json(await send('DELETE', `${path}/${entry.id}`, undefined, entry.updatedAt), z.object({ success: z.literal(true) }))
    },
    async settings() {
      return (await json(await send('GET', settingsPath), z.object({ items: settingSchema.array() }))).items
    },
    async upgrade(status: 'completed' | 'already_completed' = 'completed') {
      await json(await send('POST', upgradePath, { actionId }), z.object({ status: z.literal(status) }))
    },
  }
}

type DictionaryApi = ReturnType<typeof scopedApi>

async function expectDefaults(api: DictionaryApi) {
  const entries = await api.entries()
  expect(entries.map(({ value }) => value).sort()).toEqual(['at_risk', 'healthy', 'monitor'])
  for (const entry of entries) {
    expect(entry).toMatchObject({ organizationId: api.scope.organizationId, isInherited: false })
  }
  const markers = (await api.settings()).filter(({ kind }) => kind === 'relationship_health')
  expect(markers).toMatchObject([{ selectionMode: 'single', visibleInTags: false }])
  expect(isReservedTagCategoryKind(markers[0].kind)).toBe(true)
  return entries
}

async function requireModule(request: APIRequestContext, token: string, moduleId: string) {
  const response = await apiRequest(request, 'GET', '/api/configs/modules', { token })
  const { modules } = await json(response, z.object({ modules: z.array(z.object({ id: z.string() })) }))
  base.skip(!modules.some(({ id }) => id === moduleId), `Requires the ${moduleId} module.`)
}

async function verificationPath(email: string, capturePath: string) {
  const capture = await readFile(capturePath, 'utf8')
  for (const line of capture.split('\n')) {
    if (!line.includes(email)) continue
    const message = z.object({ to: z.string(), links: z.string().array() }).parse(JSON.parse(line))
    if (message.to !== email) continue
    for (const link of message.links) {
      const url = new URL(link)
      if (url.pathname === '/api/onboarding/onboarding/verify' && url.searchParams.has('token')) {
        return url.pathname + url.search
      }
    }
  }
  throw new Error('[internal] Missing verification link for the relationship health fixture')
}

const test = base.extend<{
  superadmin: string
  provisioned: DictionaryApi
  upgradeOrg: (parent?: DictionaryApi) => Promise<DictionaryApi>
}>({
  superadmin: async ({}, provide) => {
    await provide(await withCredentialIsolatedRequest((login) => getAuthToken(login, 'superadmin')))
  },
  provisioned: [async ({ request, superadmin }, provide) => {
    await requireModule(request, superadmin, 'onboarding')
    const capturePath = process.env.OM_TEST_EMAIL_CAPTURE_PATH?.trim() ?? ''
    base.skip(!parseBooleanWithDefault(process.env.OM_TEST_MODE, false) || !capturePath, 'Requires the integration email capture.')
    base.skip(!parseBooleanWithDefault(process.env.SELF_SERVICE_ONBOARDING_ENABLED, false), 'Requires self-service onboarding.')
    const { purgeOnboardingFixture } = await import('@open-mercato/onboarding/modules/onboarding/__integration__/helpers/workspaceFixture')
    const { pollOnboardingStatus } = await import('@open-mercato/onboarding/modules/onboarding/__integration__/helpers/statusPolling')
    const email = `health-${randomUUID()}@example.test`
    const password = `Health!7${randomUUID()}`
    const organizationName = `Health ${randomUUID()}`
    let provisionedTenantId: string | null = null
    try {
      const start = await request.post('/api/onboarding/onboarding', {
        data: {
          email, firstName: 'Relationship', lastName: 'Health',
          organizationName, termsAccepted: true, marketingConsent: false, locale: 'en',
        },
      })
      await json(start, z.object({ ok: z.literal(true) }))
      let path = ''
      await expect(async () => {
        path = await verificationPath(email, capturePath)
      }).toPass({ timeout: 10_000 })
      const verifyRedirect = await request.get(path, { maxRedirects: 0 })
      expect(verifyRedirect.status()).toBe(307)
      const verifyLocation = new URL(verifyRedirect.headers().location, verifyRedirect.url())
      expect(verifyLocation.pathname).toBe('/onboarding/verify')
      const verifyToken = z.string().min(32).parse(verifyLocation.searchParams.get('token'))
      const verification = await request.post('/api/onboarding/verify', {
        data: {
          token: verifyToken,
          firstName: 'Relationship',
          lastName: 'Health',
          organizationName,
          password,
          confirmPassword: password,
          locale: 'en',
        },
        timeout: 120_000,
      })
      const verified = await json(verification, z.object({
        ok: z.literal(true),
        tenantId: z.string().uuid(),
        redirectUrl: z.string(),
      }))
      expect(verified.redirectUrl).toContain('/onboarding/preparing')
      const tenantId = verified.tenantId
      provisionedTenantId = tenantId
      await expect.poll(async () => {
        const status = await pollOnboardingStatus(request, tenantId)
        return (await json(status, z.object({ ready: z.boolean() }))).ready
      }, { intervals: [3_000], timeout: 180_000 }).toBe(true)
      const token = await withCredentialIsolatedRequest((login) => getAuthToken(login, email, password))
      const scope = getTokenContext(token)
      expect(scope.tenantId).toBe(tenantId)
      await provide(scopedApi(request, token, scope))
    } finally {
      await purgeOnboardingFixture(email, provisionedTenantId)
    }
  }, { timeout: 570_000 }],
  upgradeOrg: async ({ request, superadmin }, provide) => {
    await requireModule(request, superadmin, 'upgrade_actions')
    const probe = await apiRequest(request, 'POST', upgradePath, { token: superadmin, data: { actionId: '' } })
    if (probe.status() === 403) {
      expect(await readJsonSafe(probe)).toMatchObject({ error: 'Upgrade actions are disabled' })
      base.skip(true, 'Requires UPGRADE_ACTIONS_ENABLED=true on the app server.')
    }
    expect(probe.status()).toBe(400)
    const { tenantId } = getTokenContext(await withCredentialIsolatedRequest((login) => getAuthToken(login, 'admin')))
    const organizationIds: string[] = []
    try {
      await provide(async (parent) => {
        const organizationId = await createOrganizationFixture(request, superadmin, {
          name: `Health upgrade ${randomUUID()}`, tenantId, parentId: parent?.scope.organizationId,
        })
        organizationIds.push(organizationId)
        return scopedApi(request, superadmin, { tenantId, organizationId })
      })
    } finally {
      try {
        await withClient(async (client) => {
          const scope = [tenantId, organizationIds]
          const kinds = ['relationship_health', 'relationship-health']
          await client.query(
            'delete from upgrade_action_runs where tenant_id = $1 and organization_id = any($2::uuid[]) and action_id = $3',
            [...scope, actionId],
          )
          await client.query(
            'delete from customer_dictionary_entries where tenant_id = $1 and organization_id = any($2::uuid[]) and kind = any($3::text[])',
            [...scope, kinds],
          )
          await client.query(
            'delete from customer_dictionary_kind_settings where tenant_id = $1 and organization_id = any($2::uuid[]) and kind = any($3::text[])',
            [...scope, kinds],
          )
        })
      } finally {
        for (const id of organizationIds.reverse()) await deleteOrganizationIfExists(request, superadmin, id)
      }
    }
  },
})

test('TC-CRM-7700 provisions all three health defaults and reserves the built-in marker in a new tenant', async ({ provisioned }) => {
  await expectDefaults(provisioned)
})

test('TC-CRM-7700 exposes the active health hash rule in both existing and newly created tenants', async ({ request, superadmin }) => {
  const existing = getTokenContext(await withCredentialIsolatedRequest((login) => getAuthToken(login, 'admin')))
  const tenantsPath = '/api/directory/tenants'
  const tenant = await json(await apiRequest(request, 'POST', tenantsPath, {
    token: superadmin, data: { name: `Health maps ${randomUUID()}` }, retryTransport: false,
  }), z.object({ id: z.string().uuid() }), 201)
  let organizationId: string | null = null
  try {
    expect(tenant.id).not.toBe(existing.tenantId)
    organizationId = await createOrganizationFixture(request, superadmin, { tenantId: tenant.id, name: `Health maps ${randomUUID()}` })
    for (const scope of [existing, { tenantId: tenant.id, organizationId }]) {
      const response = await scopedApi(request, superadmin, scope).send('GET', '/api/entities/encryption?entityId=customers%3Acustomer_entity')
      expect(response.status(), await response.text()).toBe(200)
      expect(await readJsonSafe(response)).toMatchObject({
        ...scope, entityId: 'customers:customer_entity', isActive: true,
        fields: expect.arrayContaining([expect.objectContaining({ field: 'relationship_health', hashField: 'relationship_health_hash' })]),
      })
    }
  } finally {
    await deleteOrganizationIfExists(request, superadmin, organizationId)
    await deleteGeneralEntityIfExists(request, superadmin, tenantsPath, tenant.id)
  }
})

test('TC-CRM-7700 creates, edits and deletes a health option in the selected root and refreshes inherited child reads', async ({ request, superadmin }) => {
  const actor = await createMultiOrgAdmin(request, { label: 'health-dictionary', features: ['customers.settings.manage'] })
  let childId: string | null = null
  const cleanupPaths = new Set<string>()
  try {
    const organizationId = expectId(actor.otherOrgId, 'Selected root organization')
    expect(organizationId).not.toBe(actor.homeOrgId)
    const root = scopedApi(request, actor.token, { tenantId: actor.tenantId, organizationId })
    childId = await createOrganizationFixture(request, superadmin, {
      tenantId: actor.tenantId, parentId: organizationId, name: `Health child ${randomUUID()}`,
    })
    const child = scopedApi(request, superadmin, { tenantId: actor.tenantId, organizationId: childId })
    const value = `watch-${randomUUID()}`
    const custom = await root.create(value, 'Custom watch', customPath)
    cleanupPaths.add(`${customPath}/${custom.id}`)
    expect(isReservedTagCategoryKind('relationship_health')).toBe(true)
    expect(isReservedTagCategoryKind('relationship-health')).toBe(false)
    const created = await root.create(value, 'Watch')
    cleanupPaths.add(`${dictionaryPath}/${created.id}`)
    expect(created.id).not.toBe(custom.id)
    expect(created).toMatchObject({ value, label: 'Watch', organizationId, isInherited: false })
    expect(await root.entries()).toEqual([created])
    expect(await child.entries()).toEqual([{ ...created, isInherited: true }])
    const updated = await root.send('PATCH', `${dictionaryPath}/${created.id}`, { label: 'Watch closely' }, created.updatedAt)
    const renamed = await json(updated, entrySchema)
    expect(renamed).toMatchObject({ id: created.id, value, label: 'Watch closely' })
    expect(await root.entries()).toEqual([renamed])
    expect(await child.entries()).toEqual([{ ...renamed, isInherited: true }])
    await root.remove(renamed)
    cleanupPaths.delete(`${dictionaryPath}/${created.id}`)
    expect(await root.entries()).toEqual([])
    expect(await child.entries()).toEqual([])
    expect(await root.entries(customPath)).toContainEqual(custom)
    await root.remove(custom, customPath)
    cleanupPaths.delete(`${customPath}/${custom.id}`)
  } finally {
    try {
      for (const path of cleanupPaths) {
        await apiRequest(request, 'DELETE', path, { token: actor.token, headers: actor.selectedOrgHeaders })
      }
    } finally {
      await deleteOrganizationIfExists(request, superadmin, childId)
      await actor.cleanup()
    }
  }
})

test('TC-CRM-7700 upgrades an unseeded root without changing its custom relationship-health category or seeding its child', async ({ upgradeOrg }) => {
  const root = await upgradeOrg()
  const child = await upgradeOrg(root)
  const custom = await root.create(`legacy-${randomUUID()}`, 'Legacy health', customPath)
  const setting = await json(await root.send('PATCH', settingsPath, {
    kind: 'relationship-health', visibleInTags: true, selectionMode: 'multi', sortOrder: 17,
  }), settingSchema)
  expect(isReservedTagCategoryKind(setting.kind)).toBe(false)
  expect(await root.entries()).toEqual([])
  expect(await child.entries()).toEqual([])
  await root.upgrade()
  const seeded = await expectDefaults(root)
  const inherited = seeded.map((entry) => ({ ...entry, isInherited: true }))
  expect(await child.entries()).toEqual(inherited)
  await child.upgrade()
  expect(await child.entries()).toEqual(inherited)
  expect((await child.settings()).filter(({ kind }) => kind === 'relationship_health')).toEqual([])
  const localEntries = await withClient((client) => client.query(
    'select id from customer_dictionary_entries where tenant_id = $1 and organization_id = $2 and kind = $3',
    [child.scope.tenantId, child.scope.organizationId, 'relationship_health'],
  ))
  expect(localEntries.rows).toEqual([])
  await root.upgrade('already_completed')
  expect(await root.entries()).toEqual(seeded)
  expect(await root.entries(customPath)).toContainEqual(custom)
  expect(await root.settings()).toContainEqual(setting)
})

test('TC-CRM-7700 adopts a configured root and preserves its marker after the last health option is removed', async ({ upgradeOrg }) => {
  const root = await upgradeOrg()
  const configured = await root.create(`configured-${randomUUID()}`, 'Our own health scale')
  expect((await root.settings()).filter(({ kind }) => kind === 'relationship_health')).toEqual([])
  await root.upgrade()
  expect(await root.entries()).toEqual([configured])
  const markers = (await root.settings()).filter(({ kind }) => kind === 'relationship_health')
  expect(markers).toMatchObject([{ selectionMode: 'single', visibleInTags: false }])
  await root.remove(configured)
  expect(await root.entries()).toEqual([])
  const cleared = await withClient((client) => client.query(
    'delete from upgrade_action_runs where tenant_id = $1 and organization_id = $2 and action_id = $3',
    [root.scope.tenantId, root.scope.organizationId, actionId],
  ))
  expect(cleared.rowCount).toBe(1)
  await root.upgrade()
  expect(await root.entries()).toEqual([])
  expect((await root.settings()).filter(({ kind }) => kind === 'relationship_health')).toEqual(markers)
})
