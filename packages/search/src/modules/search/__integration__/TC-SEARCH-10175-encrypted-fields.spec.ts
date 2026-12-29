import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  isolatedAppInstanceUnavailableReason,
  startIsolatedAppInstance,
  type IsolatedAppInstance,
} from '@open-mercato/core/helpers/integration/appInstance'
import { deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'search'] }

const unavailable = isolatedAppInstanceUnavailableReason()
const entityId = 'customers:customer_person_profile'
const apiKey = randomUUID()
let meili: StartedTestContainer
let host: string
let app: IsolatedAppInstance

test.skip(unavailable !== null, unavailable ?? '')

test.beforeAll(async () => {
  meili = await new GenericContainer('getmeili/meilisearch:v1.11')
    .withEnvironment({ MEILI_NO_ANALYTICS: 'true', MEILI_MASTER_KEY: apiKey })
    .withExposedPorts(7700)
    .withWaitStrategy(Wait.forHttp('/health', 7700))
    .start()
  host = `http://${meili.getHost()}:${meili.getMappedPort(7700)}`
  app = await startIsolatedAppInstance({
    env: {
      TENANT_DATA_ENCRYPTION: 'true',
      SEARCH_EXCLUDE_ENCRYPTED_FIELDS: '',
      FULLTEXT_DRIVER: 'open-mercato/meilisearch',
      MEILISEARCH_HOST: host,
      MEILISEARCH_API_KEY: apiKey,
      MEILISEARCH_INDEX_PREFIX: 'privacy',
    },
  })
})

test.afterAll(async () => {
  try {
    await app?.stop()
  } finally {
    await meili?.stop()
  }
})

test('TC-SEARCH-10175: encrypted person fields stay out of Meilisearch and name lookup returns the enriched result', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const { tenantId } = getTokenContext(token)
  const headers = { Authorization: `Bearer ${token}`, Origin: app.baseUrl }
  const settings = await request.get(`${app.baseUrl}/api/search/settings/fulltext`, { headers })
  expect(settings.status()).toBe(200)
  expect(await readJsonSafe(settings)).toMatchObject({
    optionalEnvVars: { SEARCH_EXCLUDE_ENCRYPTED_FIELDS: { set: false, value: true, default: true } },
  })

  const stamp = randomUUID().replaceAll('-', '').slice(0, 10)
  const firstName = `Given${stamp}`
  const lastName = `Surname${stamp}`
  const displayName = `${firstName} ${lastName}`
  const primaryEmail = `contact${stamp}@example.test`
  const primaryPhone = `+1555${Date.now().toString().slice(-7)}`
  const created = await apiRequest(request, 'POST', '/api/customers/people', {
    token, data: { displayName, firstName, lastName, primaryEmail, primaryPhone },
  })
  expect(created.status()).toBe(201)
  const person = await readJsonSafe<{ id: string; personId: string }>(created)
  const customerId = expectId(person?.id, 'customer id')
  try {
    const recordId = expectId(person?.personId, 'person profile id')
    const reindex = await request.post(`${app.baseUrl}/api/search/reindex`, {
      headers, data: { entityId, useQueue: false },
    })
    expect(reindex.status()).toBe(200)
    expect(await readJsonSafe(reindex)).toMatchObject({ ok: true })

    await expect(async () => {
      const response = await request.get(`${host}/indexes/privacy_${tenantId}/documents/${recordId}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      })
      expect(response.status()).toBe(200)
      const document = await readJsonSafe(response)
      expect(document).toMatchObject({ _id: recordId, _entityId: entityId, _presenter: { title: '' } })
      const stored = JSON.stringify(document)
      for (const value of [firstName, lastName, primaryEmail, primaryPhone]) expect(stored).not.toContain(value)
    }).toPass()

    const params = new URLSearchParams({ q: lastName, entityTypes: entityId, strategies: 'fulltext,tokens' })
    await expect.poll(async () => {
      const response = await request.get(`${app.baseUrl}/api/search/search?${params}`, { headers })
      expect(response.status()).toBe(200)
      return (await readJsonSafe<{ results: unknown[] }>(response))?.results
    }).toContainEqual(expect.objectContaining({
      recordId, entityId, source: 'tokens', presenter: expect.objectContaining({ title: displayName }),
    }))
  } finally {
    await deleteEntityIfExists(request, token, '/api/customers/people', customerId)
  }
})
