/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import {
  MAX_SEND_AS_USER_HTML_BODY_CHARS,
  MAX_SEND_AS_USER_PLAIN_BODY_CHARS,
} from '../../../../lib/send-as-user'
import { POST } from '../route'

const CHANNEL_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'

function makeRequest(body: unknown): Request {
  return new Request('http://localhost/api/communication_channels/send-as-user', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('POST /api/communication_channels/send-as-user — body size limits', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
  })

  it('rejects body.html exceeding MAX_SEND_AS_USER_HTML_BODY_CHARS with 422 before creating a container', async () => {
    const res = await POST(
      makeRequest({
        userChannelId: CHANNEL_ID,
        to: ['recipient@example.com'],
        subject: 'Oversized HTML',
        body: { html: '<'.repeat(MAX_SEND_AS_USER_HTML_BODY_CHARS + 1) },
      }),
    )

    expect(res.status).toBe(422)
    expect(createRequestContainer).not.toHaveBeenCalled()
  })

  it('rejects body.plain exceeding MAX_SEND_AS_USER_PLAIN_BODY_CHARS with 422 before creating a container', async () => {
    const res = await POST(
      makeRequest({
        userChannelId: CHANNEL_ID,
        to: ['recipient@example.com'],
        subject: 'Oversized plain',
        body: { plain: 'x'.repeat(MAX_SEND_AS_USER_PLAIN_BODY_CHARS + 1) },
      }),
    )

    expect(res.status).toBe(422)
    expect(createRequestContainer).not.toHaveBeenCalled()
  })
})
