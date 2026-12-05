import {
  handleBotRequest,
  sendConnectedCard,
  translateBotMessages,
  type InboundBotDeps,
  type SendActivityFn,
} from '../activity-handler'
import { ConnectorError, type SendActivityInput } from '../connector-client'
import type { TeamsCredentials } from '../credentials'
import { createBotJwksCache } from '../jwt-verify'
import { confirmLinkToken, hashLinkToken, type TeamsLinkScope } from '../link-tokens'
import { normalizeServiceUrl } from '../service-url'
import { getDefaultTestBotJwks, signFakeBotToken } from './fake-bot-token'
import { createInMemoryLinkRepo } from './in-memory-link-repo'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const USER_1 = 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1'

const CREDS_A: TeamsCredentials = {
  appId: 'a0a0a0a0-0000-4000-8000-00000000000a',
  clientSecret: 'secret-a',
  entraTenantId: 'e0e0e0e0-0000-4000-8000-00000000000a',
}
const CREDS_B: TeamsCredentials = {
  appId: 'b0b0b0b0-0000-4000-8000-00000000000b',
  clientSecret: 'secret-b',
  entraTenantId: 'e0e0e0e0-0000-4000-8000-00000000000b',
  publicBaseUrl: 'https://b.example.com',
}

const SERVICE_URL = 'https://smba.trafficmanager.net/emea/'
const SCOPE_A = { tenantId: TENANT_A, organizationId: ORG_A }
const SCOPE_B = { tenantId: TENANT_B, organizationId: ORG_B }

const messages = translateBotMessages((_key, fallback) => fallback)

function setup(options: { send?: SendActivityFn; credentials?: Record<string, TeamsCredentials> } = {}) {
  const store = createInMemoryLinkRepo()
  const sent: SendActivityInput[] = []
  const send: SendActivityFn =
    options.send ??
    (async (input) => {
      sent.push(input)
      return { activityId: 'act-1' }
    })
  const byTenant = options.credentials ?? { [TENANT_A]: CREDS_A, [TENANT_B]: CREDS_B }
  const loadCredentials = jest.fn(async (scope: TeamsLinkScope) => byTenant[scope.tenantId] ?? null)
  const deps: InboundBotDeps = {
    loadCredentials,
    getRepository: () => store.repo,
    sendActivity: send,
    getMessages: () => messages,
    connectBaseUrl: (credentials) => credentials.publicBaseUrl ?? 'https://app.example.com',
    verifyDeps: { jwks: createBotJwksCache({ fetchKeys: getDefaultTestBotJwks }) },
  }
  return { ...store, sent, deps, loadCredentials }
}

function activity(overrides: Record<string, unknown> = {}, creds: TeamsCredentials = CREDS_A) {
  return {
    type: 'installationUpdate',
    action: 'add',
    id: 'activity-1',
    channelId: 'msteams',
    serviceUrl: SERVICE_URL,
    from: { id: '29:user-1', aadObjectId: 'aad-1', name: 'Ada Lovelace' },
    recipient: { id: `28:${creds.appId}`, name: 'Bot' },
    conversation: { id: 'a:conv-1', conversationType: 'personal', tenantId: creds.entraTenantId },
    channelData: { tenant: { id: creds.entraTenantId } },
    ...overrides,
  }
}

async function request(body: unknown, options: { appId?: string; serviceUrl?: string; token?: string | null; contentType?: string; raw?: string } = {}) {
  const serviceUrl = options.serviceUrl ?? (body as { serviceUrl?: string } | null)?.serviceUrl ?? SERVICE_URL
  const token =
    options.token === undefined
      ? await signFakeBotToken({ appId: options.appId ?? CREDS_A.appId, serviceUrl })
      : options.token
  const headers: Record<string, string> = { 'content-type': options.contentType ?? 'application/json' }
  if (token) headers.authorization = `Bearer ${token}`
  return new Request('https://app.example.com/api/channel_teams/bot/x/y', {
    method: 'POST',
    headers,
    body: options.raw ?? JSON.stringify(body),
  })
}

function connectTokenFrom(input: SendActivityInput): string {
  const card = (input.activity.attachments as Array<{ content: { actions?: Array<{ url: string }> } }>)[0].content
  const url = new URL(card.actions![0].url)
  return url.searchParams.get('token')!
}

describe('bot endpoint: install captures the conversation reference and issues a one-time link', () => {
  it('creates a pending link with the normalized serviceUrl and sends the connect card to that chat', async () => {
    const ctx = setup()
    const result = await handleBotRequest(await request(activity()), SCOPE_A, ctx.deps)

    expect(result.status).toBe(200)
    expect(result.outcome).toBe('link_issued_on_install')
    expect(ctx.loadCredentials).toHaveBeenCalledWith(SCOPE_A)
    expect(ctx.rows).toHaveLength(1)
    const row = ctx.rows[0]
    expect(row).toMatchObject({
      tenantId: TENANT_A,
      organizationId: ORG_A,
      status: 'pending',
      userId: null,
      aadObjectId: 'aad-1',
      teamsUserId: '29:user-1',
      conversationId: 'a:conv-1',
      teamsTenantId: CREDS_A.entraTenantId,
      displayName: 'Ada Lovelace',
      serviceUrl: normalizeServiceUrl(SERVICE_URL),
    })
    expect(row.serviceUrl.endsWith('/')).toBe(false)

    expect(ctx.sent).toHaveLength(1)
    expect(ctx.sent[0]).toMatchObject({ conversationId: 'a:conv-1', serviceUrl: row.serviceUrl, scope: SCOPE_A })
    const token = connectTokenFrom(ctx.sent[0])
    expect(row.linkTokenHash).toBe(hashLinkToken(token))
    expect(row.linkTokenHash).not.toBe(token)
    expect(JSON.stringify(ctx.sent[0].activity)).toContain('https://app.example.com/backend/channel_teams/connect?token=')
  })

  it('also handles conversationUpdate with the bot in membersAdded', async () => {
    const ctx = setup()
    const body = activity({ type: 'conversationUpdate', action: undefined, membersAdded: [{ id: `28:${CREDS_A.appId}` }] })
    const result = await handleBotRequest(await request(body), SCOPE_A, ctx.deps)
    expect(result.outcome).toBe('link_issued_on_install')
    expect(ctx.rows).toHaveLength(1)
  })

  it('rejects a serviceUrl outside the allowlist and stores nothing', async () => {
    const ctx = setup()
    const evil = 'https://evil.example/teams'
    const result = await handleBotRequest(await request(activity({ serviceUrl: evil })), SCOPE_A, ctx.deps)
    expect(result.status).toBe(400)
    expect(ctx.rows).toHaveLength(0)
    expect(ctx.sent).toHaveLength(0)
  })

  it('ignores group conversations (a token there would be readable by every member)', async () => {
    const ctx = setup()
    const body = activity({ type: 'message', action: undefined, conversation: { id: '19:group', conversationType: 'groupChat', tenantId: CREDS_A.entraTenantId } })
    const result = await handleBotRequest(await request(body), SCOPE_A, ctx.deps)
    expect(result.status).toBe(200)
    expect(ctx.rows).toHaveLength(0)
    expect(ctx.sent).toHaveLength(0)
  })

  it('still answers 200 and records lastError when the connect card cannot be sent', async () => {
    const ctx = setup({
      send: async () => {
        throw new ConnectorError({ status: 503, category: 'retryable', reason: 'server_error' })
      },
    })
    const result = await handleBotRequest(await request(activity()), SCOPE_A, ctx.deps)
    expect(result.status).toBe(200)
    expect(ctx.rows[0]).toMatchObject({ status: 'pending', lastError: 'connect_card_send_failed' })
  })
})

describe('bot endpoint: authentication and tenant isolation', () => {
  async function expectGeneric401(result: { status: number; body: Record<string, unknown> }) {
    expect(result.status).toBe(401)
    expect(result.body).toEqual({ error: 'unauthorized' })
  }

  it('answers an unknown tenant exactly like a bad token', async () => {
    const ctx = setup()
    const unknownScope = { tenantId: '33333333-3333-4333-8333-333333333333', organizationId: ORG_A }
    const unknownTenant = await handleBotRequest(await request(activity()), unknownScope, ctx.deps)
    const badToken = await handleBotRequest(await request(activity(), { token: 'a.b.c' }), SCOPE_A, ctx.deps)
    const noToken = await handleBotRequest(await request(activity(), { token: null }), SCOPE_A, ctx.deps)
    const badParams = await handleBotRequest(await request(activity()), { tenantId: 'nope', organizationId: ORG_A }, ctx.deps)
    for (const result of [unknownTenant, badToken, noToken, badParams]) await expectGeneric401(result)
    expect(ctx.rows).toHaveLength(0)
  })

  it('derives the scope from the path only: tenant A\'s token cannot act on tenant B\'s path', async () => {
    const ctx = setup()
    const bodyClaimingB = activity({}, CREDS_B)
    const result = await handleBotRequest(await request(bodyClaimingB, { appId: CREDS_A.appId }), SCOPE_B, ctx.deps)
    await expectGeneric401(result)
    expect(ctx.loadCredentials).toHaveBeenCalledWith(SCOPE_B)
    expect(ctx.rows).toHaveLength(0)
  })

  it('rejects a body naming tenant B\'s Entra tenant on tenant A\'s path even with A\'s valid token', async () => {
    const ctx = setup()
    const result = await handleBotRequest(await request(activity({}, CREDS_B), { appId: CREDS_A.appId }), SCOPE_A, ctx.deps)
    await expectGeneric401(result)
    expect(ctx.rows).toHaveLength(0)
  })

  it('rejects a wrong channelData.tenant.id', async () => {
    const ctx = setup()
    const body = activity({ channelData: { tenant: { id: 'ffffffff-0000-4000-8000-000000000000' } } })
    await expectGeneric401(await handleBotRequest(await request(body), SCOPE_A, ctx.deps))
    const missing = activity({ channelData: {}, conversation: { id: 'a:conv-1', conversationType: 'personal' } })
    await expectGeneric401(await handleBotRequest(await request(missing), SCOPE_A, ctx.deps))
    expect(ctx.rows).toHaveLength(0)
  })

  it('rejects a non-Teams channel', async () => {
    const ctx = setup()
    await expectGeneric401(await handleBotRequest(await request(activity({ channelId: 'webchat' })), SCOPE_A, ctx.deps))
  })

  it('returns 413 for an oversized body, 415 for a non-JSON content type, 400 for a malformed activity', async () => {
    const ctx = setup()
    const huge = JSON.stringify(activity({ text: 'x'.repeat(300 * 1024) }))
    expect((await handleBotRequest(await request(null, { raw: huge }), SCOPE_A, ctx.deps)).status).toBe(413)
    expect((await handleBotRequest(await request(activity(), { contentType: 'text/plain' }), SCOPE_A, ctx.deps)).status).toBe(415)
    expect((await handleBotRequest(await request(null, { raw: '{nope' }), SCOPE_A, ctx.deps)).status).toBe(400)
    expect((await handleBotRequest(await request({ type: 'message' }), SCOPE_A, ctx.deps)).status).toBe(400)
    expect(ctx.loadCredentials).not.toHaveBeenCalled()
  })
})

describe('bot endpoint: message and removal', () => {
  it('replies to any message with a fresh link that invalidates the previous one', async () => {
    const ctx = setup()
    await handleBotRequest(await request(activity()), SCOPE_A, ctx.deps)
    const firstToken = connectTokenFrom(ctx.sent[0])
    const result = await handleBotRequest(await request(activity({ type: 'message', action: undefined, text: 'hi' })), SCOPE_A, ctx.deps)
    expect(result.outcome).toBe('link_issued_on_message')
    const secondToken = connectTokenFrom(ctx.sent[1])
    expect(secondToken).not.toBe(firstToken)
    expect(ctx.rows).toHaveLength(1)

    const scope = { ...SCOPE_A, userId: USER_1 }
    expect((await confirmLinkToken(ctx.repo, scope, firstToken)).ok).toBe(false)
    expect((await confirmLinkToken(ctx.repo, scope, secondToken)).ok).toBe(true)
  })

  it('answers "already connected" without issuing a token when the link is active', async () => {
    const ctx = setup()
    await handleBotRequest(await request(activity()), SCOPE_A, ctx.deps)
    await confirmLinkToken(ctx.repo, { ...SCOPE_A, userId: USER_1 }, connectTokenFrom(ctx.sent[0]))
    const result = await handleBotRequest(await request(activity({ type: 'message', action: undefined })), SCOPE_A, ctx.deps)
    expect(result.outcome).toBe('already_connected')
    expect(ctx.rows[0]).toMatchObject({ status: 'active', userId: USER_1, linkTokenHash: null })
    expect(JSON.stringify(ctx.sent[1].activity)).toContain(messages.alreadyConnectedTitle)
    expect(JSON.stringify(ctx.sent[1].activity)).not.toContain('token=')
  })

  it('marks the link uninstalled on installationUpdate remove and on conversationUpdate membersRemoved', async () => {
    for (const removal of [
      { type: 'installationUpdate', action: 'remove' },
      { type: 'conversationUpdate', action: undefined, membersRemoved: [{ id: `28:${CREDS_A.appId}` }] },
    ]) {
      const ctx = setup()
      await handleBotRequest(await request(activity()), SCOPE_A, ctx.deps)
      const token = connectTokenFrom(ctx.sent[0])
      await confirmLinkToken(ctx.repo, { ...SCOPE_A, userId: USER_1 }, token)
      const result = await handleBotRequest(await request(activity(removal)), SCOPE_A, ctx.deps)
      expect(result.outcome).toBe('removed')
      expect(ctx.rows[0]).toMatchObject({ status: 'uninstalled', linkTokenHash: null })
    }
  })

  it('reinstall after removal requires a fresh confirmation', async () => {
    const ctx = setup()
    await handleBotRequest(await request(activity()), SCOPE_A, ctx.deps)
    await confirmLinkToken(ctx.repo, { ...SCOPE_A, userId: USER_1 }, connectTokenFrom(ctx.sent[0]))
    await handleBotRequest(await request(activity({ action: 'remove' })), SCOPE_A, ctx.deps)
    await handleBotRequest(await request(activity()), SCOPE_A, ctx.deps)
    expect(ctx.rows[0]).toMatchObject({ status: 'pending', userId: null })
  })

  it('never moves a link that belongs to another organization of the same tenant', async () => {
    const ctx = setup()
    await handleBotRequest(await request(activity()), SCOPE_A, ctx.deps)
    const otherOrg = { tenantId: TENANT_A, organizationId: '44444444-4444-4444-8444-444444444444' }
    const result = await handleBotRequest(await request(activity({ type: 'message', action: undefined })), otherOrg, ctx.deps)
    expect(result.outcome).toBe('ignored_foreign_organization')
    expect(ctx.rows).toHaveLength(1)
    expect(ctx.rows[0].organizationId).toBe(ORG_A)
  })
})

describe('sendConnectedCard', () => {
  it('sends the confirmation card into the linked chat', async () => {
    const ctx = setup()
    await handleBotRequest(await request(activity()), SCOPE_A, ctx.deps)
    const confirmed = await confirmLinkToken(ctx.repo, { ...SCOPE_A, userId: USER_1 }, connectTokenFrom(ctx.sent[0]))
    if (!confirmed.ok) throw new Error('expected confirm')
    expect(await sendConnectedCard({ sendActivity: ctx.deps.sendActivity }, { scope: SCOPE_A, credentials: CREDS_A }, confirmed.link, messages)).toBe(true)
    expect(JSON.stringify(ctx.sent[1].activity)).toContain(messages.connectedTitle)
  })

  it('survives a connector failure without throwing (confirm must not fail)', async () => {
    const ctx = setup()
    await handleBotRequest(await request(activity()), SCOPE_A, ctx.deps)
    const confirmed = await confirmLinkToken(ctx.repo, { ...SCOPE_A, userId: USER_1 }, connectTokenFrom(ctx.sent[0]))
    if (!confirmed.ok) throw new Error('expected confirm')
    const failing: SendActivityFn = async () => {
      throw new ConnectorError({ status: 403, category: 'blocked', reason: 'message_writes_blocked' })
    }
    await expect(
      sendConnectedCard({ sendActivity: failing }, { scope: SCOPE_A, credentials: CREDS_A }, confirmed.link, messages),
    ).resolves.toBe(false)
    expect(ctx.rows[0]).toMatchObject({ status: 'active', userId: USER_1 })
  })
})
