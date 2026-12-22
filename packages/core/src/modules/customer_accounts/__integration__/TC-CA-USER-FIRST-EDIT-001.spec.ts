import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { z } from 'zod'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { customerTestPassword, uniqueSuffix } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['customer_accounts'],
}

const VERSION_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'
const userVersionSchema = z.object({ updatedAt: z.string().datetime() })
const userDetailSchema = userVersionSchema.extend({
  id: z.string().uuid(),
  email: z.string().email(),
  displayName: z.string(),
  isActive: z.boolean(),
  createdAt: z.string().datetime(),
}).passthrough()
const createdUserSchema = z.object({ user: z.object({ id: z.string().uuid() }) })
const userListSchema = z.object({
  items: z.array(userVersionSchema.extend({ id: z.string().uuid() })),
})

for (const legacy of [false, true]) {
  test(`TC-CA-USER-FIRST-EDIT-001: ${legacy ? 'legacy' : 'new'} portal user versions protect the first edit, email change, and delete`, async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const scope = getTokenScope(token)
    const suffix = uniqueSuffix()
    const email = `qa-first-edit-${suffix}@test.local`
    const displayName = `QA first edit ${randomUUID()}`
    let userId: string | null = null

    try {
      const created = await apiRequest(request, 'POST', '/api/customer_accounts/admin/users', {
        token,
        data: { email, password: customerTestPassword(), displayName },
      })
      expect(created.status()).toBe(201)
      const createdBody = createdUserSchema.parse(await readJsonSafe(created))
      userId = createdBody.user.id
      const path = `/api/customer_accounts/admin/users/${userId}`

      if (legacy) {
        await withClient(async (client) => {
          const result = await client.query(
            'update customer_users set updated_at = null where id = $1 and tenant_id = $2 and organization_id = $3',
            [userId, scope.tenantId, scope.organizationId],
          )
          expect(result.rowCount).toBe(1)
        })
      }

      const opened = await apiRequest(request, 'GET', path, { token })
      expect(opened.status()).toBe(200)
      const before = userDetailSchema.parse(await readJsonSafe(opened))
      expect(typeof before.updatedAt).toBe('string')
      if (legacy) expect(before.updatedAt).toBe(before.createdAt)

      const listed = await apiRequest(
        request,
        'GET',
        `/api/customer_accounts/admin/users?search=${encodeURIComponent(email)}`,
        { token },
      )
      expect(listed.status()).toBe(200)
      const listBody = userListSchema.parse(await readJsonSafe(listed))
      expect(listBody.items.find((item) => item.id === userId)?.updatedAt).toBe(before.updatedAt)

      const staleHeaders = { [VERSION_HEADER]: before.updatedAt }
      const newerDisplayName = `${displayName} newer`
      const newer = await apiRequest(request, 'PUT', path, {
        token,
        headers: staleHeaders,
        data: { displayName: newerDisplayName },
      })
      expect(newer.status()).toBe(200)
      const newerBody = userVersionSchema.parse(await readJsonSafe(newer))
      expect(newerBody.updatedAt).not.toBe(before.updatedAt)

      const staleUpdate = await apiRequest(request, 'PUT', path, {
        token,
        headers: staleHeaders,
        data: { displayName: `${displayName} stale` },
      })
      expect(staleUpdate.status()).toBe(409)
      expect(z.object({ code: z.string() }).parse(await readJsonSafe(staleUpdate)).code).toBe('optimistic_lock_conflict')

      const staleEmailChange = await apiRequest(request, 'POST', `${path}/change-email`, {
        token,
        headers: staleHeaders,
        data: { email: `qa-stale-email-${suffix}@test.local` },
      })
      expect(staleEmailChange.status()).toBe(409)
      expect(z.object({ code: z.string() }).parse(await readJsonSafe(staleEmailChange)).code).toBe('optimistic_lock_conflict')

      const staleDelete = await apiRequest(request, 'DELETE', path, { token, headers: staleHeaders })
      expect(staleDelete.status()).toBe(409)
      expect(z.object({ code: z.string() }).parse(await readJsonSafe(staleDelete)).code).toBe('optimistic_lock_conflict')

      const current = await apiRequest(request, 'GET', path, { token })
      expect(current.status()).toBe(200)
      const after = userDetailSchema.parse(await readJsonSafe(current))
      expect(after.displayName).toBe(newerDisplayName)
      expect(after.email).toBe(email)
      expect(after.updatedAt).toBe(newerBody.updatedAt)
    } finally {
      if (userId) {
        const path = `/api/customer_accounts/admin/users/${userId}`
        const current = await apiRequest(request, 'GET', path, { token })
        if (current.ok()) {
          const body = userVersionSchema.parse(await readJsonSafe(current))
          const removed = await apiRequest(request, 'DELETE', path, {
            token,
            headers: { [VERSION_HEADER]: body.updatedAt },
          })
          expect(removed.status()).toBe(200)
        }
      }
    }
  })
}
