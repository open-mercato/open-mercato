/** @jest-environment node */

const credentialsResolveMock = jest.fn()

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: async ({ auth }: { auth: { orgId: string } }) => auth.orgId,
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ tenantId: 'tenant-1', orgId: 'org-1', sub: 'user-1' }),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (key: string) => `translated:${key}` }),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (key: string) => key === 'attachmentRawObjectGuard' ? null : { resolve: credentialsResolveMock },
  }),
}))

import { GET as download } from '../api/get/storage-providers/s3/download'
import { GET as list } from '../api/get/storage-providers/s3/list'
import { POST as signedUrl } from '../api/post/storage-providers/s3/signed-url'
import { POST as upload } from '../api/post/storage-providers/s3/upload'
import { DELETE as remove } from '../api/delete/storage-providers/s3/delete'

const key = 'uploads/org_org-1/tenant_tenant-1/file.txt'
const base = 'http://localhost/api/storage-providers/s3'

function uploadRequest(): Request {
  const form = new FormData()
  form.set('file', new File(['hello'], 'file.txt', { type: 'text/plain' }))
  const request = new Request(`${base}/upload`, { method: 'POST', body: form })
  request.headers.set('content-length', '512')
  return request
}

function jsonRequest(url: string, method: string, body: unknown): Request {
  return new Request(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
}

const routes: Array<[string, () => Promise<Response>]> = [
  ['download', () => download(new Request(`${base}/download?key=${encodeURIComponent(key)}`))],
  ['list', () => list(new Request(`${base}/list`))],
  ['signed-url', () => signedUrl(jsonRequest(`${base}/signed-url`, 'POST', { key, operation: 'download' }))],
  ['upload', () => upload(uploadRequest())],
  ['delete', () => remove(jsonRequest(`${base}/delete`, 'DELETE', { key }))],
]

function credentialsError(reason: string): Error {
  return Object.assign(new Error('[internal] unavailable'), { code: 'CREDENTIALS_ENCRYPTION_UNAVAILABLE', reason })
}

describe.each(routes)('storage_s3 %s route with unreadable credentials', (_name, call) => {
  it('answers 503 with Retry-After during a key outage', async () => {
    credentialsResolveMock.mockRejectedValue(credentialsError('no-dek'))
    const response = await call()
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('30')
    await expect(response.json()).resolves.toEqual({ error: 'translated:storage_s3.errors.credentialsUnavailable' })
  })

  it('answers 409 with its own code for credentials sealed before encryption was turned off', async () => {
    credentialsResolveMock.mockRejectedValue(credentialsError('sealed-while-disabled'))
    const response = await call()
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({
      error: 'translated:storage_s3.errors.credentialsSealedWhileDisabled',
      code: 'CREDENTIALS_SEALED_WHILE_DISABLED',
    })
  })

  it('answers 409 when no key opens the credentials', async () => {
    credentialsResolveMock.mockRejectedValue(credentialsError('undecryptable'))
    const response = await call()
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({
      error: 'translated:storage_s3.errors.credentialsUndecryptable',
      code: 'CREDENTIALS_UNDECRYPTABLE',
    })
  })

  it('rethrows unrelated errors', async () => {
    credentialsResolveMock.mockRejectedValue(new Error('[internal] database down'))
    await expect(call()).rejects.toThrow('database down')
  })
})
