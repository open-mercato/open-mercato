import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { getTokenContext } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import { resolveAttachmentMultipartMaxBytes } from '@open-mercato/core/modules/attachments/lib/upload-limits'
import {
  createCustomerCompanyFixture,
  createCustomerRoleFixture,
  createCustomerUserFixture,
  deleteCustomerCompanyFixture,
  deleteCustomerRoleFixture,
  deleteCustomerUserFixture,
  portalLogin,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { uniqueLabel } from './helpers'
import { sendChunkedUpload, type UploadResult } from './uploadStreamProbe'

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const OVERSIZED_BODY_BYTES = 40 * 1024 * 1024

function parseUploadBody(raw: string): { ok?: boolean; error?: string } | null {
  try {
    return JSON.parse(raw) as { ok?: boolean; error?: string }
  } catch {
    return null
  }
}

function expectUploadTooLarge(method: 'POST' | 'PUT', result: Extract<UploadResult, { kind: 'response' }>) {
  expect(result.status, `${method} oversized chunked upload should be rejected while streaming`).toBe(413)
  const body = parseUploadBody(result.body)
  expect(body?.ok).toBe(false)
  expect(body?.error).toContain('exceeds the maximum upload size')
}

async function withPortalSession(
  request: APIRequestContext,
  stampPrefix: string,
  run: (cookieHeader: string) => Promise<void>,
) {
  const adminToken = await getAuthToken(request, 'admin')
  const { tenantId } = getTokenContext(adminToken)
  const stamp = uniqueLabel(stampPrefix)

  let roleId: string | null = null
  let companyId: string | null = null
  let userId: string | null = null

  try {
    roleId = (await createCustomerRoleFixture(request, adminToken, {
      features: ['portal.account.manage', 'portal.warranty_claims.view', 'portal.warranty_claims.manage', 'portal.orders.view'],
    })).id
    companyId = await createCustomerCompanyFixture(request, adminToken, `QA WC Stream Limit ${stamp}`)
    const user = await createCustomerUserFixture(request, adminToken, {
      roleIds: [roleId],
      customerEntityId: companyId,
      displayName: `QA WC Stream Limit User ${stamp}`,
    })
    userId = user.id
    const session = await portalLogin(request, { email: user.email, password: user.password, tenantId })
    await run(session.cookieHeader)
  } finally {
    await deleteCustomerUserFixture(request, adminToken, userId)
    await deleteCustomerRoleFixture(request, adminToken, roleId)
    await deleteCustomerCompanyFixture(request, adminToken, companyId)
  }
}

/**
 * TC-WC-037: portal attachment uploads (create and replace) are size-limited while the multipart body
 * streams in. A chunked request without Content-Length that exceeds the upload limit is answered with
 * 413 before the claim is looked up, so it never reaches the ownership check (which would answer 404).
 */
test.describe('TC-WC-037: portal attachment upload stream limit', () => {
  test('rejects a chunked upload one byte over the limit with 413 before resolving the claim', async ({ request }) => {
    const maxBytes = resolveAttachmentMultipartMaxBytes()
    await withPortalSession(request, 'tc-wc-037', async (cookieHeader) => {
      for (const method of ['POST', 'PUT'] as const) {
        const result = await sendChunkedUpload(method, cookieHeader, randomUUID(), {
          baseUrl: BASE_URL,
          maxBytes,
          bodyBytes: maxBytes + 1,
          finish: false,
        })
        expect(result.kind, `${method} upload one byte over the limit should get a response, not a reset`).toBe('response')
        if (result.kind === 'response') expectUploadTooLarge(method, result)
      }
    })
  })

  test('ends a fully streamed oversized upload with 413 or a reset past the limit, never another response', async ({ request }) => {
    const maxBytes = resolveAttachmentMultipartMaxBytes()
    const oversizedBodyBytes = Math.max(OVERSIZED_BODY_BYTES, maxBytes + 14 * 1024 * 1024)
    await withPortalSession(request, 'tc-wc-037-stream', async (cookieHeader) => {
      for (const method of ['POST', 'PUT'] as const) {
        const result = await sendChunkedUpload(method, cookieHeader, randomUUID(), {
          baseUrl: BASE_URL,
          maxBytes,
          bodyBytes: oversizedBodyBytes,
          finish: true,
        })
        if (result.kind === 'response') {
          expectUploadTooLarge(method, result)
          continue
        }
        if (result.kind === 'cut') {
          expect(result.status, `${method} upload was reset mid-response after a status other than 413`).toBe(413)
          continue
        }
        expect(result.bytesSent, `${method} upload was reset before it passed the upload limit`).toBeGreaterThan(maxBytes)
        expect(result.bytesSent, `${method} upload was reset only after the whole body was sent`).toBeLessThan(oversizedBodyBytes)
      }
    })
  })
})
