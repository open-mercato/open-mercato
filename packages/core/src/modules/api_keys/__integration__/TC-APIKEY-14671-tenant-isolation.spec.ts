import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

type IsolatedTenantFixture = {
  tenantId: string | null
  orgId: string | null
  roleId: string | null
  userId: string | null
  token: string | null
  keyIds: string[]
  keys: Array<{ id: string; secret: string; prefix: string }>
}

function createEmptyTenantFixture(): IsolatedTenantFixture {
  return {
    tenantId: null,
    orgId: null,
    roleId: null,
    userId: null,
    token: null,
    keyIds: [],
    keys: [],
  }
}

async function createTenantFixture(
  request: APIRequestContext,
  token: string,
  name: string,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/directory/tenants', {
    token,
    data: { name },
  })
  const body = await readJsonSafe<{ id?: string }>(response)
  expect(response.status(), 'POST /api/directory/tenants should return 201').toBe(201)
  return expectId(body?.id, 'Tenant creation response should include id')
}

async function populateIsolatedTenantWithApiKeys(
  request: APIRequestContext,
  superadminToken: string,
  fixture: IsolatedTenantFixture,
  label: string,
  stamp: string,
  keyCount: number,
): Promise<void> {
  const password = `Qa!${randomUUID()}1`
  fixture.tenantId = await createTenantFixture(request, superadminToken, `QA APIKEY-14671 ${label} ${stamp}`)
  fixture.orgId = await createOrganizationFixture(request, superadminToken, {
    name: `QA APIKEY-14671 Org ${label} ${stamp}`,
    tenantId: fixture.tenantId,
  })
  fixture.roleId = await createRoleFixture(request, superadminToken, {
    name: `qa-14671-${label}-${stamp}`,
    tenantId: fixture.tenantId,
  })
  await setRoleAclFeatures(request, superadminToken, {
    roleId: fixture.roleId,
    features: ['api_keys.create', 'api_keys.view', 'api_keys.delete'],
    organizations: null,
  })
  const email = `qa-14671-${label}-${stamp}@example.com`
  fixture.userId = await createUserFixture(request, superadminToken, {
    email,
    password,
    organizationId: fixture.orgId,
    roles: [fixture.roleId],
  })
  fixture.token = await getAuthToken(request, email, password)

  for (let index = 0; index < keyCount; index++) {
    const created = await apiRequest(request, 'POST', '/api/api_keys/keys', {
      token: fixture.token,
      data: { name: `qa-14671-${label}-${index}-${stamp}`, roles: [fixture.roleId], organizationId: null },
    })
    expect(created.status()).toBe(201)
    const body = await readJsonSafe<{ id?: string; secret?: string; keyPrefix?: string }>(created)
    const id = expectId(body?.id, `${label} key ${index} id`)
    const secret = expectId(body?.secret, `${label} key ${index} secret`)
    const prefix = expectId(body?.keyPrefix, `${label} key ${index} prefix`)
    fixture.keyIds.push(id)
    fixture.keys.push({ id, secret, prefix })
  }
}

async function cleanupIsolatedTenant(
  request: APIRequestContext,
  superadminToken: string,
  fixture: IsolatedTenantFixture,
): Promise<void> {
  if (fixture.token) {
    for (const keyId of fixture.keyIds) {
      await apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${encodeURIComponent(keyId)}`, {
        token: fixture.token,
      }).catch(() => undefined)
    }
  }
  await deleteUserIfExists(request, superadminToken, fixture.userId)
  await deleteRoleIfExists(request, superadminToken, fixture.roleId)
  await deleteOrganizationIfExists(request, superadminToken, fixture.orgId)
  await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', fixture.tenantId)
}

test('TC-APIKEY-14671: wrong guesses on tenant A API keys do not cause 429 for valid API keys of tenant B', async ({ request }) => {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const stamp = randomUUID().slice(0, 8)
  const tenantA = createEmptyTenantFixture()
  const tenantB = createEmptyTenantFixture()

  try {
    await populateIsolatedTenantWithApiKeys(request, superadminToken, tenantA, 'a', stamp, 3)
    await populateIsolatedTenantWithApiKeys(request, superadminToken, tenantB, 'b', stamp, 2)

    await withCredentialIsolatedRequest(async (keyRequest) => {
      // Flood all 3 prefixes of Tenant A concurrently with varied wrong guesses.
      const attackResponses = await Promise.all(
        Array.from({ length: 18 }, (_, attempt) => {
          const targetPrefix = tenantA.keys[attempt % tenantA.keys.length].prefix
          return keyRequest.get('/api/api_keys/keys', {
            headers: { 'x-api-key': `${targetPrefix}.wrong-${stamp}-${attempt}` },
          })
        }),
      )

      expect(
        attackResponses.some((res) => res.status() === 429 && res.headers()['x-om-api-key-verification-throttled'] === '1'),
        'Tenant A wrong-guess flood must still be throttled with 429',
      ).toBe(true)
      for (const res of attackResponses) {
        expect([401, 429]).toContain(res.status())
      }

      // Immediately after Tenant A exhausts its tenant debt, Tenant B's cold valid key must authenticate without 429.
      const firstValidB = await keyRequest.get('/api/api_keys/keys', {
        headers: { 'x-api-key': tenantB.keys[0].secret },
      })
      expect(
        firstValidB.status(),
        'Valid API key of Tenant B must not fail with 429 immediately after Tenant A wrong guesses',
      ).toBe(200)

      // Allow Tenant B's own per-tenant debt to drain, then re-attack Tenant A and verify a second cold key of Tenant B.
      await new Promise((resolve) => setTimeout(resolve, 2500))

      const secondBurst = await Promise.all(
        Array.from({ length: 12 }, (_, attempt) => {
          const targetPrefix = tenantA.keys[attempt % tenantA.keys.length].prefix
          return keyRequest.get('/api/api_keys/keys', {
            headers: { 'x-api-key': `${targetPrefix}.wrong-round2-${stamp}-${attempt}` },
          })
        }),
      )
      expect(secondBurst.some((res) => res.status() === 429)).toBe(true)

      const secondValidB = await keyRequest.get('/api/api_keys/keys', {
        headers: { 'x-api-key': tenantB.keys[1].secret },
      })
      expect(
        secondValidB.status(),
        'Second cold valid API key of Tenant B must also succeed without 429 during Tenant A attack',
      ).toBe(200)
    })
  } finally {
    await cleanupIsolatedTenant(request, superadminToken, tenantB)
    await cleanupIsolatedTenant(request, superadminToken, tenantA)
  }
})
