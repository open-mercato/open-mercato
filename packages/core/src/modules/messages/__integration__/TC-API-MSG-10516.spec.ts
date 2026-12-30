import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'

export const integrationMeta = { dependsOnModules: ['messages'] }

const NON_UUID_MESSAGE_ID = 'not-a-uuid'
const DUMMY_UUID = '550e8400-e29b-41d4-a716-446655440000'

type NonUuidCase = {
  method: string
  path: string
  data?: Record<string, unknown>
}

const NON_UUID_ROUTES: NonUuidCase[] = [
  { method: 'GET', path: `/api/messages/${NON_UUID_MESSAGE_ID}/attachments` },
  {
    method: 'POST',
    path: `/api/messages/${NON_UUID_MESSAGE_ID}/attachments`,
    data: { attachmentIds: [DUMMY_UUID] },
  },
  {
    method: 'DELETE',
    path: `/api/messages/${NON_UUID_MESSAGE_ID}/attachments`,
    data: { attachmentId: DUMMY_UUID },
  },
  { method: 'GET', path: `/api/messages/${NON_UUID_MESSAGE_ID}` },
  {
    method: 'PATCH',
    path: `/api/messages/${NON_UUID_MESSAGE_ID}`,
    data: { subject: 'Updated subject' },
  },
  { method: 'DELETE', path: `/api/messages/${NON_UUID_MESSAGE_ID}` },
  {
    method: 'POST',
    path: `/api/messages/${NON_UUID_MESSAGE_ID}/reply`,
    data: { body: 'Reply body' },
  },
  {
    method: 'POST',
    path: `/api/messages/${NON_UUID_MESSAGE_ID}/forward`,
    data: { recipients: [{ userId: DUMMY_UUID, type: 'to' }] },
  },
  {
    method: 'POST',
    path: `/api/messages/${NON_UUID_MESSAGE_ID}/resend-failed`,
    data: {},
  },
  { method: 'GET', path: `/api/messages/${NON_UUID_MESSAGE_ID}/confirmation` },
  { method: 'GET', path: `/api/messages/${NON_UUID_MESSAGE_ID}/forward-preview` },
  { method: 'PUT', path: `/api/messages/${NON_UUID_MESSAGE_ID}/read` },
  { method: 'DELETE', path: `/api/messages/${NON_UUID_MESSAGE_ID}/read` },
  { method: 'PUT', path: `/api/messages/${NON_UUID_MESSAGE_ID}/archive` },
  { method: 'DELETE', path: `/api/messages/${NON_UUID_MESSAGE_ID}/archive` },
  { method: 'DELETE', path: `/api/messages/${NON_UUID_MESSAGE_ID}/conversation` },
  { method: 'PUT', path: `/api/messages/${NON_UUID_MESSAGE_ID}/conversation/read` },
  { method: 'DELETE', path: `/api/messages/${NON_UUID_MESSAGE_ID}/conversation/read` },
  { method: 'PUT', path: `/api/messages/${NON_UUID_MESSAGE_ID}/conversation/archive` },
  { method: 'DELETE', path: `/api/messages/${NON_UUID_MESSAGE_ID}/conversation/archive` },
  {
    method: 'POST',
    path: `/api/messages/${NON_UUID_MESSAGE_ID}/actions/confirmation`,
    data: {},
  },
]

/**
 * TC-API-MSG-10516: Non-UUID message route IDs return 404 instead of 500
 * Regression test for https://github.com/open-mercato/open-mercato/issues/10516
 */
test.describe('TC-API-MSG-10516: non-UUID message id returns 404 across message routes', () => {
  test('returns 404 (never 500) for malformed non-UUID message ids on all /api/messages/[id] routes', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')

    for (const entry of NON_UUID_ROUTES) {
      const response = await apiRequest(request, entry.method, entry.path, {
        token,
        ...(entry.data ? { data: entry.data } : {}),
      })
      expect(
        response.status(),
        `${entry.method} ${entry.path} responded ${response.status()}: ${await response.text()}`,
      ).toBe(404)
    }
  })
})
