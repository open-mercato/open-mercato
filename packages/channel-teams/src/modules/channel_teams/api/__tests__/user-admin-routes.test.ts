import JSZip from 'jszip'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { ConnectorError } from '../../lib/connector-client'
import { createInMemoryLinkRepo } from '../../lib/__tests__/in-memory-link-repo'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG = '33333333-3333-4333-8333-333333333333'
const USER = '44444444-4444-4444-8444-444444444444'
const OTHER_USER = '55555555-5555-4555-8555-555555555555'
const APP_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const SECRET = 'super-secret-value'

const state: {
  auth: Record<string, unknown> | null
  credentials: Record<string, unknown> | null
  enabled: boolean
  counts: Record<string, number>
  consumed: number
  rateLimit: number
} = { auth: null, credentials: null, enabled: true, counts: {}, consumed: 0, rateLimit: 5 }

const linkRepo = createInMemoryLinkRepo()
const sendActivityMock = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: async () => state.auth }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'em') {
        const em = { fork: () => em, count: async (_entity: unknown, where: { status: string }) => state.counts[where.status] ?? 0 }
        return em
      }
      if (name === 'integrationCredentialsService') return { resolve: async () => state.credentials }
      if (name === 'integrationStateService') return { isEnabled: async () => state.enabled }
      throw new Error(`unexpected ${name}`)
    },
  }),
}))
jest.mock('@open-mercato/core/bootstrap', () => ({
  getCachedRateLimiterService: () => ({
    consume: async () => {
      state.consumed += 1
      return { allowed: state.consumed <= state.rateLimit, remainingPoints: 0, msBeforeNext: 1000, consumedPoints: state.consumed }
    },
  }),
}))
jest.mock('../../lib/link-tokens', () => ({
  ...jest.requireActual('../../lib/link-tokens'),
  createOrmTeamsLinkRepository: () => linkRepo.repo,
}))
jest.mock('../../lib/connector-client', () => ({
  ...jest.requireActual('../../lib/connector-client'),
  sendActivity: (...args: unknown[]) => sendActivityMock(...args),
}))

import { GET as setupGet } from '../setup/route'
import { GET as packageGet } from '../app-package/route'
import { GET as meGet, DELETE as meDelete } from '../me/route'
import { POST as testPost } from '../me/test/route'

const request = (path: string, init: RequestInit = {}) => new Request(`https://om.example.com${path}`, init)

function seedLink(overrides: Record<string, unknown> = {}) {
  return linkRepo.repo.create({
    tenantId: TENANT,
    organizationId: ORG,
    userId: USER,
    status: 'active',
    teamsTenantId: 'entra',
    aadObjectId: `aad-${linkRepo.rows.length}`,
    teamsUserId: '29:abc',
    conversationId: 'conv-1',
    serviceUrl: 'https://smba.trafficmanager.net/emea/',
    displayName: 'Ada',
    linkedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  } as never)
}

beforeEach(() => {
  linkRepo.rows.length = 0
  sendActivityMock.mockReset()
  Object.assign(state, {
    auth: { sub: USER, tenantId: TENANT, orgId: ORG },
    credentials: { appId: APP_ID, clientSecret: SECRET, entraTenantId: APP_ID, botDisplayName: 'OM Bot' },
    enabled: true,
    counts: { active: 3, pending: 2, blocked: 1 },
    consumed: 0,
    rateLimit: 5,
  })
})

describe('GET /setup', () => {
  it('builds the scope-specific endpoint, reports counts and never leaks the secret', async () => {
    const response = await setupGet(request('/api/channel_teams/setup'))
    const text = await response.text()
    expect(text).not.toContain(SECRET)
    expect(JSON.parse(text)).toEqual({
      configured: true,
      enabled: true,
      messagingEndpoint: `https://om.example.com/api/channel_teams/bot/${TENANT}/${ORG}`,
      appPackageFileName: 'open-mercato-teams-app.zip',
      links: { active: 3, pending: 2, blocked: 1 },
    })
  })

  it('reports enabled=false while the integration is off so the admin sees why nothing is delivered', async () => {
    state.enabled = false
    const body = await (await setupGet(request('/api/channel_teams/setup'))).json()
    expect(body).toMatchObject({ configured: true, enabled: false })
  })

  it('prefers the configured public base URL and reports unconfigured credentials', async () => {
    state.credentials = { appId: APP_ID, clientSecret: SECRET, entraTenantId: APP_ID, publicBaseUrl: 'https://public.example.com/' }
    const configured = await (await setupGet(request('/api/channel_teams/setup'))).json()
    expect(configured.messagingEndpoint).toBe(`https://public.example.com/api/channel_teams/bot/${TENANT}/${ORG}`)
    state.credentials = null
    const missing = await (await setupGet(request('/api/channel_teams/setup'))).json()
    expect(missing.configured).toBe(false)
  })

  it('rejects unauthenticated callers', async () => {
    state.auth = null
    expect((await setupGet(request('/api/channel_teams/setup'))).status).toBe(401)
  })
})

describe('GET /app-package', () => {
  it('streams a zip whose manifest bot id is the app id', async () => {
    state.credentials = { appId: APP_ID, clientSecret: SECRET, entraTenantId: APP_ID, publicBaseUrl: 'https://public.example.com' }
    const response = await packageGet(request('/api/channel_teams/app-package'))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/zip')
    expect(response.headers.get('content-disposition')).toContain('attachment')
    const zip = await JSZip.loadAsync(Buffer.from(await response.arrayBuffer()))
    const manifest = JSON.parse(await zip.file('manifest.json')!.async('string'))
    expect(manifest.bots[0].botId).toBe(APP_ID)
    expect(JSON.stringify(manifest)).not.toContain(SECRET)
  })

  it('answers 409 without credentials', async () => {
    state.credentials = null
    const response = await packageGet(request('/api/channel_teams/app-package'))
    expect(response.status).toBe(409)
    expect((await response.json()).code).toBe('credentials_missing')
  })

  it('answers 400 when the manifest input is invalid (non-https base URL)', async () => {
    const original = process.env.NEXT_PUBLIC_APP_URL
    process.env.NEXT_PUBLIC_APP_URL = 'http://insecure.example.com'
    try {
      const response = await packageGet(request('/api/channel_teams/app-package'))
      expect(response.status).toBe(400)
      expect((await response.json()).field).toBe('publicBaseUrl')
    } finally {
      if (original === undefined) delete process.env.NEXT_PUBLIC_APP_URL
      else process.env.NEXT_PUBLIC_APP_URL = original
    }
  })
})

describe('/me', () => {
  it('GET returns the caller link status and bot chat url', async () => {
    const link = await seedLink()
    const body = await (await meGet(request('/api/channel_teams/me'))).json()
    expect(body).toMatchObject({
      configured: true,
      enabled: true,
      status: 'active',
      linkId: link.id,
      displayName: 'Ada',
      botChatUrl: `https://teams.microsoft.com/l/chat/0/0?users=28:${APP_ID}`,
    })
  })

  it('GET reports a disabled integration: configured but not enabled, and no bot chat url', async () => {
    await seedLink()
    state.enabled = false
    const body = await (await meGet(request('/api/channel_teams/me'))).json()
    expect(body).toMatchObject({ configured: true, enabled: false, status: 'active', botChatUrl: null })
  })

  it('GET reports none when the caller has no link', async () => {
    await seedLink({ userId: OTHER_USER })
    expect((await (await meGet(request('/api/channel_teams/me'))).json()).status).toBe('none')
  })

  it('DELETE disconnects only the caller link', async () => {
    const own = await seedLink()
    const other = await seedLink({ userId: OTHER_USER })
    const response = await meDelete(
      request('/api/channel_teams/me', { method: 'DELETE', headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: own.updatedAt.toISOString() } }),
    )
    expect(response.status).toBe(200)
    expect(linkRepo.rows.find((row) => row.id === own.id)?.deletedAt).toBeInstanceOf(Date)
    expect(linkRepo.rows.find((row) => row.id === other.id)?.deletedAt).toBeNull()
  })

  it('DELETE does not touch a link of another organization', async () => {
    const foreign = await seedLink({ organizationId: OTHER_ORG })
    const response = await meDelete(request('/api/channel_teams/me', { method: 'DELETE' }))
    expect(response.status).toBe(404)
    expect(linkRepo.rows.find((row) => row.id === foreign.id)?.deletedAt).toBeNull()
  })

  it('DELETE answers 409 on a stale updatedAt and keeps the link', async () => {
    const own = await seedLink()
    const response = await meDelete(
      request('/api/channel_teams/me', {
        method: 'DELETE',
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: new Date(own.updatedAt.getTime() - 60_000).toISOString() },
      }),
    )
    expect(response.status).toBe(409)
    expect(linkRepo.rows.find((row) => row.id === own.id)?.deletedAt).toBeNull()
  })
})

describe('POST /me/test', () => {
  const post = () => testPost(request('/api/channel_teams/me/test', { method: 'POST' }))

  it('sends an Adaptive Card to the active link', async () => {
    await seedLink()
    sendActivityMock.mockResolvedValue({ activityId: 'a1' })
    const response = await post()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    const input = sendActivityMock.mock.calls[0][0]
    expect(input.conversationId).toBe('conv-1')
    expect(input.scope).toEqual({ tenantId: TENANT, organizationId: ORG })
    expect(input.activity.attachments[0].contentType).toBe('application/vnd.microsoft.card.adaptive')
  })

  it('marks the link blocked and returns 409 when Teams blocks writes', async () => {
    const link = await seedLink()
    sendActivityMock.mockRejectedValue(
      new ConnectorError({ status: 403, category: 'blocked', reason: 'message_writes_blocked', code: 'MessageWritesBlocked' }),
    )
    const response = await post()
    expect(response.status).toBe(409)
    const text = await response.text()
    expect(JSON.parse(text)).toMatchObject({ ok: false, result: 'blocked' })
    expect(text).not.toContain('MessageWritesBlocked')
    expect(linkRepo.rows.find((row) => row.id === link.id)?.status).toBe('blocked')
  })

  it('maps retryable and permanent failures without touching the link', async () => {
    const link = await seedLink()
    sendActivityMock.mockRejectedValueOnce(new ConnectorError({ status: 429, category: 'retryable', reason: 'throttled' }))
    expect((await post()).status).toBe(503)
    sendActivityMock.mockRejectedValueOnce(new ConnectorError({ status: 400, category: 'permanent', reason: 'client_error' }))
    expect((await post()).status).toBe(502)
    expect(linkRepo.rows.find((row) => row.id === link.id)?.status).toBe('active')
  })

  it('answers 404 without a link and 409 when the link is not active', async () => {
    expect((await post()).status).toBe(404)
    await seedLink({ status: 'blocked' })
    expect((await post()).status).toBe(409)
    expect(sendActivityMock).not.toHaveBeenCalled()
  })

  it('answers 409 integration_disabled while the integration is off and never sends', async () => {
    await seedLink()
    state.enabled = false
    const response = await post()
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'integration_disabled' })
    expect(sendActivityMock).not.toHaveBeenCalled()
  })

  it('is rate limited per user', async () => {
    await seedLink()
    sendActivityMock.mockResolvedValue({ activityId: 'a1' })
    state.rateLimit = 1
    expect((await post()).status).toBe(200)
    expect((await post()).status).toBe(429)
    expect(sendActivityMock).toHaveBeenCalledTimes(1)
  })
})
