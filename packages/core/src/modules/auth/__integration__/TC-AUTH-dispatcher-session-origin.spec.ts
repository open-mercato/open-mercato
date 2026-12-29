import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, postForm, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { DEFAULT_CREDENTIALS } from '@open-mercato/core/helpers/integration/auth'
import { deleteRoleIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

const rolesPath = '/api/auth/roles'

test('the API dispatcher requires same-origin browser mutations for staff sessions', async () => {
  await withCredentialIsolatedRequest(async (session) => {
    const login = await postForm(session, '/api/auth/login', DEFAULT_CREDENTIALS.admin)
    expect(login.status()).toBe(200)
    const token = (await readJsonSafe<{ token?: string }>(login))?.token
    if (!token) throw new Error('[internal] Staff login must return a token')
    const cookies = (await session.storageState()).cookies
    const authCookie = cookies.find(({ name }) => name === 'auth_token')
    if (!authCookie?.value) throw new Error('[internal] Staff login must set a session cookie')
    const cookie = `auth_token=${authCookie.value}`

    const readRoles = await session.get(rolesPath, { headers: { cookie } })
    expect(readRoles.status()).toBe(200)
    const appOrigin = new URL(readRoles.url()).origin
    const roleIds: string[] = []

    try {
      for (const [site, origin] of [
        ['cross-site', 'https://external.example.test'],
        ['same-site', 'https://sibling.example.test'],
      ]) {
        const name = `QA dispatcher ${site} ${randomUUID()}`
        const response = await session.post(rolesPath, {
          headers: { cookie, origin, 'sec-fetch-site': site },
          data: { name },
        })
        const result = await readJsonSafe<{ id?: string }>(response)
        if (result?.id) roleIds.push(result.id)
        expect(response.status(), site).toBe(403)
        const persisted = await apiRequest(session, 'GET', `${rolesPath}?search=${encodeURIComponent(name)}`, { token })
        expect(persisted.status()).toBe(200)
        expect(await readJsonSafe(persisted)).toMatchObject({ items: [] })
      }

      const sameOrigin = await session.post(rolesPath, {
        headers: { cookie, origin: appOrigin, 'sec-fetch-site': 'same-origin' },
        data: { name: `QA dispatcher same-origin ${randomUUID()}` },
      })
      expect(sameOrigin.status()).toBe(201)
      roleIds.push(expectId((await readJsonSafe<{ id?: string }>(sameOrigin))?.id, 'Session-created role'))

      await withCredentialIsolatedRequest(async (bearer) => {
        expect((await bearer.storageState()).cookies).toHaveLength(0)
        const response = await bearer.post(rolesPath, {
          headers: {
            authorization: `Bearer ${token}`,
            origin: 'https://external.example.test',
            'sec-fetch-site': 'cross-site',
          },
          data: { name: `QA dispatcher bearer ${randomUUID()}` },
        })
        expect(response.status()).toBe(201)
        roleIds.push(expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'Bearer-created role'))
      })
    } finally {
      for (const id of roleIds) await deleteRoleIfExists(session, token, id)
    }
  })
})
