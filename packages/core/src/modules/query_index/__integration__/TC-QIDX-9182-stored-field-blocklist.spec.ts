import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createUserFixture, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'

export const integrationMeta = { dependsOnModules: ['auth', 'query_index'] }

const entityType = 'auth:user'

test('credentials stay out of an auth user projection after create, reindex and update', async ({ request }) => {
  const token = await getAuthToken(request, 'superadmin')
  const { organizationId, tenantId } = getTokenContext(token)
  const email = `index-projection-${randomUUID()}@example.test`
  const password = 'QaValid1!Pass'
  let userId: string | null = null

  const projection = (id: string) => withClient(async (client) => {
    const result = await client.query<{ fields: string[] }>(
      `select array(select jsonb_object_keys(doc)) as fields
         from entity_indexes
        where entity_type = $1 and entity_id = $2
          and tenant_id = $3 and organization_id = $4 and deleted_at is null`,
      [entityType, id, tenantId, organizationId],
    )
    return result.rows[0]?.fields ?? []
  })

  const expectFilteredProjection = async (id: string) => {
    await drainIntegrationQueue('events')
    await expect.poll(async () => {
      const fields = await projection(id)
      return {
        exists: fields.includes('name') && fields.includes('email'),
        hasPasswordHash: fields.includes('password_hash'),
        hasEmailHash: fields.includes('email_hash'),
      }
    }).toEqual({ exists: true, hasPasswordHash: false, hasEmailHash: false })
  }

  const restoreStaleProjectionKey = async (id: string) => {
    await withClient((client) => client.query(
      `update entity_indexes set doc = doc || jsonb_build_object('password_hash', $5::text)
        where entity_type = $1 and entity_id = $2 and tenant_id = $3 and organization_id = $4`,
      [entityType, id, tenantId, organizationId, 'synthetic-old-projection-value'],
    ))
    expect(await projection(id)).toContain('password_hash')
  }

  try {
    userId = await createUserFixture(request, token, {
      organizationId,
      email,
      password,
      name: 'Index projection test',
      roles: ['employee'],
    })
    await expectFilteredProjection(userId)

    await restoreStaleProjectionKey(userId)
    const reindex = await apiRequest(request, 'POST', '/api/query_index/reindex', {
      token,
      data: { entityType },
    })
    expect(reindex.ok()).toBe(true)
    await expectFilteredProjection(userId)

    await restoreStaleProjectionKey(userId)
    const updated = await apiRequest(request, 'PUT', '/api/auth/users', {
      token,
      data: { id: userId, name: 'Updated index projection test' },
    })
    expect(updated.status()).toBe(200)
    await expectFilteredProjection(userId)

    const login = await request.post('/api/auth/login', { form: { email, password } })
    expect(login.ok()).toBe(true)
    const session = await readJsonSafe<{ token?: string }>(login)
    expect(typeof session?.token).toBe('string')
  } finally {
    if (userId) {
      await deleteUserIfExists(request, token, userId)
      await drainIntegrationQueue('events')
    }
  }
})
