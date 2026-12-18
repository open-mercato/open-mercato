import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

type RoleListResponse = {
  items: Array<{ id: string; name: string }>
  total: number
  totalPages: number
}

test.describe('TC-AUTH-076: roles list pages in a stable order', () => {
  test('pages through every role exactly once, oldest first, after a role is renamed', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID()
    const roleName = (letter: string) => `QA 076 ${stamp} ${letter}`
    const letters = ['e', 'd', 'c', 'b', 'a']
    const roleIds: string[] = []

    try {
      for (const letter of letters) {
        const response = await apiRequest(request, 'POST', '/api/auth/roles', {
          token,
          data: { name: roleName(letter) },
        })
        expect(response.status()).toBe(201)
        const body = await readJsonSafe<{ id?: string }>(response)
        roleIds.push(expectId(body?.id, 'role id'))
      }

      const renameResponse = await apiRequest(request, 'PUT', '/api/auth/roles', {
        token,
        data: { id: roleIds[0], name: roleName('f') },
      })
      expect(renameResponse.status(), await renameResponse.text()).toBe(200)

      const seen: Array<{ id: string; name: string }> = []
      for (let page = 1; page <= 3; page += 1) {
        const response = await apiRequest(
          request,
          'GET',
          `/api/auth/roles?search=${encodeURIComponent(stamp)}&page=${page}&pageSize=2`,
          { token },
        )
        expect(response.status()).toBe(200)
        const body = await readJsonSafe<RoleListResponse>(response)
        expect(body?.total).toBe(letters.length)
        expect(body?.totalPages).toBe(3)
        seen.push(...(body?.items ?? []).map((item) => ({ id: item.id, name: item.name })))
      }

      expect(seen.map((item) => item.id)).toEqual(roleIds)
      expect(seen.map((item) => item.name)).toEqual(['f', 'd', 'c', 'b', 'a'].map(roleName))
    } finally {
      for (const roleId of [...roleIds].reverse()) {
        await deleteGeneralEntityIfExists(request, token, '/api/auth/roles', roleId)
      }
    }
  })
})
