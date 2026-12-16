import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-CRM-100: a customer tag's nullable `color` and `description` accept `null` on create and
 * on update, clearing the stored value, and a tag read from GET can be written back unchanged.
 */
type TagRow = {
  id?: string
  label?: string
  color?: string | null
  description?: string | null
  [key: string]: unknown
}

async function readTag(request: APIRequestContext, token: string, label: string, id: string): Promise<TagRow | undefined> {
  const response = await apiRequest(request, 'GET', `/api/customers/tags?search=${encodeURIComponent(label)}&pageSize=100`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ items?: TagRow[] }>(response)
  return (body?.items ?? []).find((item) => item.id === id)
}

test.describe('TC-CRM-100: customer tag nullable fields accept null', () => {
  test('clears color and description with null and accepts a GET row written back unchanged', async ({ request }) => {
    let token: string | null = null
    let tagId: string | null = null
    const stamp = Date.now()
    const label = `QA TC-CRM-100 ${stamp}`

    try {
      token = await getAuthToken(request)

      const createResponse = await apiRequest(request, 'POST', '/api/customers/tags', {
        token,
        data: { slug: `qa-tc-crm-100-${stamp}`, label, color: 'blue', description: 'To be cleared' },
      })
      expect(createResponse.ok()).toBeTruthy()
      tagId = expectId((await readJsonSafe<{ id?: unknown }>(createResponse))?.id, 'Expected created tag id')

      const keepResponse = await apiRequest(request, 'PUT', '/api/customers/tags', {
        token,
        data: { id: tagId, label },
      })
      expect(keepResponse.status()).toBe(200)
      const kept = await readTag(request, token, label, tagId)
      expect(kept?.color).toBe('blue')
      expect(kept?.description).toBe('To be cleared')

      const clearResponse = await apiRequest(request, 'PUT', '/api/customers/tags', {
        token,
        data: { id: tagId, color: null, description: null },
      })
      expect(clearResponse.status()).toBe(200)

      const cleared = await readTag(request, token, label, tagId)
      expect(cleared).toBeDefined()
      expect(cleared?.color).toBeNull()
      expect(cleared?.description).toBeNull()

      const roundTripResponse = await apiRequest(request, 'PUT', '/api/customers/tags', {
        token,
        data: cleared,
      })
      expect(roundTripResponse.status()).toBe(200)
      const roundTripped = await readTag(request, token, label, tagId)
      expect(roundTripped?.color).toBeNull()
      expect(roundTripped?.description).toBeNull()
    } finally {
      if (token && tagId) {
        await apiRequest(request, 'DELETE', `/api/customers/tags?id=${encodeURIComponent(tagId)}`, { token }).catch(() => undefined)
      }
    }
  })

  test('creates a tag with null color and description', async ({ request }) => {
    let token: string | null = null
    let tagId: string | null = null
    const stamp = Date.now()
    const label = `QA TC-CRM-100 null ${stamp}`

    try {
      token = await getAuthToken(request)

      const createResponse = await apiRequest(request, 'POST', '/api/customers/tags', {
        token,
        data: { slug: `qa-tc-crm-100-null-${stamp}`, label, color: null, description: null },
      })
      expect(createResponse.status()).toBe(201)
      tagId = expectId((await readJsonSafe<{ id?: unknown }>(createResponse))?.id, 'Expected created tag id')

      const created = await readTag(request, token, label, tagId)
      expect(created).toBeDefined()
      expect(created?.color).toBeNull()
      expect(created?.description).toBeNull()
    } finally {
      if (token && tagId) {
        await apiRequest(request, 'DELETE', `/api/customers/tags?id=${encodeURIComponent(tagId)}`, { token }).catch(() => undefined)
      }
    }
  })
})
