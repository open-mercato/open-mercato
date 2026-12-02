import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { MAX_DYNAMIC_CODE_POOL_AMOUNT } from '../data/validators'
import { CODES_PATH, createCodeFixture, deleteCodeIfExists, uniqueStamp } from './helpers'

test.describe('TC-PROM-086: dynamic code pool amount cap', () => {
  test('rejects creating a pool above the configured maximum', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const response = await apiRequest(request, 'POST', CODES_PATH, {
      token,
      data: {
        name: `QA PROM 086 Oversized ${uniqueStamp()}`,
        type: 'dynamic',
        amount: MAX_DYNAMIC_CODE_POOL_AMOUNT + 1,
        usage: 'unlimited',
      },
    })

    expect(response.status()).toBe(400)
    const body = await readJsonSafe<{ details?: Array<{ code: string; path: string[] }> }>(response)
    expect(body?.details).toContainEqual(expect.objectContaining({ code: 'too_big', path: ['amount'] }))
  })

  test('validates a target update against the stored pool type', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const { id } = await createCodeFixture(request, token, { type: 'dynamic', amount: 2, active: false })
    try {
      const response = await apiRequest(request, 'PUT', CODES_PATH, {
        token,
        data: { id, amount: MAX_DYNAMIC_CODE_POOL_AMOUNT + 1 },
      })
      expect(response.status()).toBe(400)
      const body = await readJsonSafe<{ details?: Array<{ code: string; path: string[] }> }>(response)
      expect(body?.details).toContainEqual(expect.objectContaining({ code: 'too_big', path: ['amount'] }))

      const recovery = await apiRequest(request, 'PUT', CODES_PATH, { token, data: { id, amount: 3 } })
      expect(recovery.status(), await recovery.text()).toBe(200)
    } finally {
      await deleteCodeIfExists(request, token, id)
    }
  })
})
