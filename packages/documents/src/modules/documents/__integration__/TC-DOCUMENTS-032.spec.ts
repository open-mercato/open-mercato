import { randomBytes } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { isolatedAppInstanceUnavailableReason, startIsolatedAppInstance } from '@open-mercato/core/helpers/integration/appInstance'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createDocument, deleteDocument } from './helpers/collaboration'

export const integrationMeta = {
  dependsOnModules: ['documents'],
}

const unavailable = isolatedAppInstanceUnavailableReason()
test.skip(unavailable !== null, unavailable ?? '')

test('TC-DOCUMENTS-032: runtime collaboration URL and CSP change together on the same production build', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const document = await createDocument(request, token, `TC-DOCUMENTS-032 ${Date.now()}`)
  const secret = randomBytes(32).toString('hex')
  const legacy = 'wss://legacy.example.test'
  const first = 'wss://first.example.test'
  const second = 'wss://second.example.test'
  try {
    for (const [mode, origin] of [['external', first], ['external', second], ['off', second]]) {
      const app = await startIsolatedAppInstance({
        env: {
          DOCUMENTS_COLLAB_MODE: mode,
          DOCUMENTS_COLLAB_JWT_SECRET_V2: secret,
          DOCUMENTS_COLLAB_URL: `${origin}/socket?region=local`,
          NEXT_PUBLIC_DOCUMENTS_COLLAB_URL: legacy,
        },
      })
      try {
        const response = await request.get(`${app.baseUrl}/api/documents/${document.id}/collab-token`, {
          headers: { Authorization: `Bearer ${token}` },
        })
        expect(response.status()).toBe(200)
        const body = await readJsonSafe<{ url?: string | null; collaborationStatus?: string }>(response)
        const page = await request.get(`${app.baseUrl}/login`)
        const policy = expectId(page.headers()['content-security-policy'], 'page CSP')
        const connect = policy.split(';').map((entry) => entry.trim()).find((entry) => entry.startsWith('connect-src '))
        expect(connect).toBeDefined()
        expect(connect).not.toContain(legacy)
        expect(connect).not.toContain(origin === first ? second : first)
        expect(connect).not.toContain('region=local')
        if (mode === 'off') {
          expect(body?.collaborationStatus).toBe('disabled')
          expect(body?.url).toBeNull()
          expect(connect).not.toContain(origin)
        } else {
          expect(body?.collaborationStatus).toBe('configured')
          const url = new URL(expectId(body?.url, 'collaboration URL'))
          expect(url.origin).toBe(origin)
          expect(url.pathname).toBe('/socket')
          expect(url.searchParams.get('region')).toBe('local')
          expect(url.searchParams.get('collaborationGeneration')).toMatch(/^[1-9]\d*$/)
          expect(connect?.split(/\s+/)).toContain(origin)
        }
      } finally {
        await app.stop()
      }
    }
  } finally {
    await deleteDocument(request, token, document)
  }
})
