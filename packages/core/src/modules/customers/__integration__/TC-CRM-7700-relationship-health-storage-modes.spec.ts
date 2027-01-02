import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect } from '@playwright/test'
import { z } from 'zod'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { expectStatus, selectedScope, test, type HealthApi } from './helpers/relationshipHealth'

const messages = z.record(z.string(), z.string()).parse(JSON.parse(
  readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../i18n/en.json'), 'utf8'),
))

export const integrationMeta = { dependsOnModules: ['customers', 'directory', 'auth', 'entities'] }

const encryption = '/api/entities/encryption'
const entityId = 'customers:customer_entity'
const healthRule = { field: 'relationship_health', hashField: 'relationship_health_hash' }
const encryptionEnabled = parseBooleanWithDefault(process.env.TENANT_DATA_ENCRYPTION, true)
const mapSchema = z.object({
  entityId: z.literal(entityId),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid().nullable(),
  fields: z.array(z.looseObject({ field: z.string(), hashField: z.string().nullish() })),
  isActive: z.boolean(),
})

async function readMap(api: HealthApi, tenantId: string, organizationId: string | null) {
  const response = await api.send('GET', `${encryption}?entityId=${encodeURIComponent(entityId)}`)
  await expectStatus(response)
  const map = mapSchema.parse(await readJsonSafe(response))
  expect(map).toMatchObject({ tenantId, organizationId, isActive: true })
  expect(map.fields).toContainEqual(expect.objectContaining(healthRule))
  return map
}

async function setMap(api: HealthApi, initial: z.infer<typeof mapSchema>, isActive: boolean) {
  await expectStatus(await api.send('POST', encryption, { entityId, fields: initial.fields, isActive }))
  const response = await api.send('GET', `${encryption}?entityId=${encodeURIComponent(entityId)}`)
  await expectStatus(response)
  expect(mapSchema.parse(await readJsonSafe(response))).toEqual({ ...initial, isActive })
}

for (const resource of ['people', 'companies'] as const) {
  test(`TC-CRM-7700 ${resource} match current health through encrypted, plaintext and reactivated writes`, async ({ health }) => {
    const scope = await health.tenant()
    const { tenantId, organizationId, token } = scope
    const api = health.customers(resource, scope)
    const tenant = health.customers(resource, { token, headers: selectedScope(tenantId, '__all__') })
    const organizationMap = await readMap(api, tenantId, organizationId)
    const tenantMap = await readMap(tenant, tenantId, null)
    const current = new Map<string, string | null>()
    const tokens = new Set<string>()

    async function stored(id: string) {
      return withClient(async (client) => {
        const { rows } = await client.query<{ value: string | null; indexed: boolean }>(
          `select relationship_health as value, relationship_health_hash is not null as indexed
             from customer_entities where id = $1 and tenant_id = $2 and organization_id = $3 and deleted_at is null`,
          [id, tenantId, organizationId],
        )
        expect(rows).toHaveLength(1)
        return rows[0]
      })
    }

    async function checkFilters() {
      for (const value of current.values()) {
        if (value) tokens.add(value.toUpperCase())
      }
      await Promise.all([...tokens].map(async (relationshipHealth) => {
        const expected = [...current].filter(([, value]) => value?.toUpperCase() === relationshipHealth).map(([id]) => id)
        const { items, total } = await api.list({ relationshipHealth })
        expect(total).toBe(expected.length)
        expect(items.map(({ id }) => id).sort()).toEqual(expected.sort())
      }))
    }

    function expectActiveStorage(value: string | null, token: string) {
      if (encryptionEnabled) expect(looksLikeEncryptedPayload(value)).toBe(true)
      else expect(value).toBe(token)
    }

    const first = await api.create({ relationshipHealth: 'MiXeD' })
    current.set(first, 'MiXeD')
    const initial = await stored(first)
    expectActiveStorage(initial.value, 'MiXeD')
    if (encryptionEnabled && !initial.indexed) {
      const unavailable = await api.send('GET', `${api.path}?relationshipHealth=mixed`)
      await expectStatus(unavailable, 400)
      expect(await readJsonSafe(unavailable)).toMatchObject({ error: messages['customers.errors.relationship_health_filter_unavailable'] })
      test.skip(true, 'Tenant encryption is enabled without a keyed lookup pepper. Health filtering correctly returned 400.')
    }
    expect(initial.indexed).toBe(true)
    await checkFilters()
    const untouched = await api.create({ relationshipHealth: 'mIXed' })
    current.set(untouched, 'mIXed')
    expectActiveStorage((await stored(untouched)).value, 'mIXed')
    await checkFilters()

    try {
      // Module-declared encryption maps on customers:customer_entity are mandatory and cannot be disabled.
      const disableTenant = await tenant.send('POST', encryption, { entityId, fields: tenantMap.fields, isActive: false })
      await expectStatus(disableTenant, 400)
      const disableOrg = await api.send('POST', encryption, { entityId, fields: organizationMap.fields, isActive: false })
      await expectStatus(disableOrg, 400)

      await checkFilters()
      await api.update(first, { relationshipHealth: 'Updated' })
      current.set(first, 'Updated')
      const updatedFirst = await stored(first)
      expectActiveStorage(updatedFirst.value, 'Updated')
      expect(updatedFirst.indexed).toBe(true)
      await checkFilters()

      const second = await api.create({ relationshipHealth: 'uPdAtEd' })
      current.set(second, 'uPdAtEd')
      const storedSecond = await stored(second)
      expectActiveStorage(storedSecond.value, 'uPdAtEd')
      expect(storedSecond.indexed).toBe(true)
      await checkFilters()

      await api.update(second, { relationshipHealth: null })
      current.set(second, null)
      expect(await stored(second)).toEqual({ value: null, indexed: false })
      await checkFilters()
    } finally {
      try {
        await setMap(tenant, tenantMap, true)
      } finally {
        await setMap(api, organizationMap, true)
      }
    }
  })
}
