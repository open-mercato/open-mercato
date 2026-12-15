import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-SALES-TAG-DESC-001: sales tag descriptions accept an explicit null
 *
 * `GET /api/sales/tags` returns `description: null` for a tag with no
 * description, but the write schemas rejected that same value with a 400.
 * An explicit null now clears the description.
 */
const tagsPath = '/api/sales/tags'

async function createTag(
  request: APIRequestContext,
  token: string,
  data: Record<string, unknown>,
): Promise<string> {
  const response = await apiRequest(request, 'POST', tagsPath, { token, data })
  expect(response.status(), `POST ${tagsPath} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(response)
  return expectId(body?.id, `POST ${tagsPath} should return an id`)
}

async function readDescription(
  request: APIRequestContext,
  token: string,
  tagId: string,
): Promise<string | null | undefined> {
  const response = await apiRequest(request, 'GET', `${tagsPath}?ids=${encodeURIComponent(tagId)}`, { token })
  expect(response.ok(), `GET ${tagsPath} should succeed: ${response.status()}`).toBeTruthy()
  const body = await readJsonSafe<{ items?: Array<{ id?: string; description?: string | null }> }>(response)
  const tag = (body?.items ?? []).find((item) => item.id === tagId)
  expect(tag, 'the tag should be listed').toBeTruthy()
  return tag?.description
}

test.describe('TC-SALES-TAG-DESC-001: sales tag descriptions accept an explicit null', () => {
  test('PUT /api/sales/tags clears the description on null', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const description = `QA TC-SALES-TAG-DESC-001 description ${stamp}`
    let tagId: string | null = null

    try {
      tagId = await createTag(request, token, {
        label: `QA TC-SALES-TAG-DESC-001 Clear ${stamp}`,
        description,
      })
      expect(await readDescription(request, token, tagId)).toBe(description)

      const clear = await apiRequest(request, 'PUT', tagsPath, {
        token,
        data: { id: tagId, description: null },
      })
      expect(clear.status(), `PUT ${tagsPath} with description null should succeed`).toBe(200)
      expect(await readDescription(request, token, tagId)).toBeNull()
    } finally {
      await deleteGeneralEntityIfExists(request, token, tagsPath, tagId)
    }
  })

  test('POST /api/sales/tags accepts a null description', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    let tagId: string | null = null

    try {
      tagId = await createTag(request, token, {
        label: `QA TC-SALES-TAG-DESC-001 Create ${stamp}`,
        description: null,
      })
      expect(await readDescription(request, token, tagId)).toBeNull()
    } finally {
      await deleteGeneralEntityIfExists(request, token, tagsPath, tagId)
    }
  })
})
