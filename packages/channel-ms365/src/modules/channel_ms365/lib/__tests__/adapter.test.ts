import { simpleParser, type AddressObject } from 'mailparser'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { classifyOutboundError, isReauthError } from '@open-mercato/core/modules/communication_channels/lib/error-classification'
import { parseReferences } from '@open-mercato/core/modules/communication_channels/lib/email-mime'
import { buildImportFilter, getMs365ChannelAdapter, parseFallbackGraphId } from '../adapter'
import { ms365Capabilities } from '../capabilities'
import {
  GRAPH_MESSAGE_TOO_LARGE_CODE,
  GraphApiError,
  setGraphMailClient,
  type GraphDeltaPage,
  type GraphListPage,
  type GraphMailClient,
} from '../graph-client'
import { normalizeInboundMs365Message } from '../normalize-inbound'
import { setMicrosoftOAuthClient, type MicrosoftOAuthClient } from '../oauth'

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

const loggerWarn = createLogger('channel_ms365').warn as jest.Mock

const scope = { tenantId: 't', organizationId: 'o' }

const userCredentials = {
  accessToken: 'access',
  refreshToken: 'refresh',
  expiresAt: '2026-09-04T10:00:00.000Z',
  email: 'alice@contoso.com',
  displayName: 'Alice Example',
  tenantId: 'home-tenant-guid',
}

const clientCredentials = {
  clientId: 'cid',
  clientSecret: 'secret',
  tenantId: 'organizations',
}

function buildRawMime(messageId: string, body = 'hello'): Buffer {
  return Buffer.from(
    [
      `Message-ID: <${messageId}>`,
      'From: bob@example.com',
      'To: alice@contoso.com',
      'Subject: Hello',
      'Date: Thu, 04 Sep 2026 10:00:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      body,
    ].join('\r\n'),
    'utf-8',
  )
}

function emptyGraph(): GraphMailClient {
  return {
    startInboxDelta: async () => ({ value: [], deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=seed' }),
    continueDelta: async () => ({ value: [], deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=next' }),
    listInboxMessages: async () => ({ value: [] }),
    continueList: async () => ({ value: [] }),
    getMessageMime: async (_auth, id) => buildRawMime(`${id}@example.com`),
    findMessageIdByInternetMessageId: async () => null,
    createDraftFromMime: async () => ({ id: 'draft-1', internetMessageId: '<sent-1@contoso.com>', conversationId: 'conv-1' }),
    sendDraft: async () => undefined,
    getMessageState: async (_auth, id) => ({ id, isDraft: true }),
    deleteMessage: async () => undefined,
    moveMessage: async () => undefined,
  }
}

function stubOAuth(overrides: Partial<MicrosoftOAuthClient>): MicrosoftOAuthClient {
  return {
    buildAuthorizeUrl: overrides.buildAuthorizeUrl ?? ((input) => `https://login.microsoftonline.com/${input.tenantId}/oauth2/v2.0/authorize?state=${input.state}`),
    exchangeCode: overrides.exchangeCode ?? (async () => ({ access_token: 'at', token_type: 'Bearer' })),
    refreshToken: overrides.refreshToken ?? (async () => ({ access_token: 'at', token_type: 'Bearer' })),
    fetchProfile: overrides.fetchProfile ?? (async () => ({})),
  }
}

function decodeCursor(cursor: string | undefined): Record<string, unknown> {
  return JSON.parse(Buffer.from(cursor ?? '', 'base64').toString('utf-8')) as Record<string, unknown>
}

function fakeJwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'RS256' })}.${encode(payload)}.sig`
}

afterEach(() => {
  setGraphMailClient(null)
  setMicrosoftOAuthClient(null)
  loggerWarn.mockClear()
  delete process.env.OM_IMPORT_HISTORY_MAX_SINCE_DAYS
})

describe('Ms365ChannelAdapter wiring', () => {
  it('exposes providerKey, channelType, and capabilities', () => {
    const adapter = getMs365ChannelAdapter()
    expect(adapter.providerKey).toBe('ms365')
    expect(adapter.channelType).toBe('email')
    expect(adapter.capabilities).toBe(ms365Capabilities)
    expect(adapter.capabilities.realtimePush).toBe(false)
    expect(adapter.capabilities.deleteMessage).toBe(true)
    expect(adapter.channelScope).toBeUndefined()
  })

  it('exports the OAuth, refresh, history, import and delete hooks but omits validateCredentials and push', () => {
    const adapter = getMs365ChannelAdapter()
    expect(typeof adapter.buildOAuthAuthorizeUrl).toBe('function')
    expect(typeof adapter.exchangeOAuthCode).toBe('function')
    expect(typeof adapter.refreshCredentials).toBe('function')
    expect(typeof adapter.fetchHistory).toBe('function')
    expect(typeof adapter.importHistory).toBe('function')
    expect(typeof adapter.deleteMessage).toBe('function')
    expect(typeof adapter.resolveContact).toBe('function')
    expect(adapter.validateCredentials).toBeUndefined()
    expect(adapter.registerPush).toBeUndefined()
    expect(adapter.sendReaction).toBeUndefined()
  })

  it('convertOutbound shapes the body without requiring recipients (the hub passes them to sendMessage)', async () => {
    const native = await getMs365ChannelAdapter().convertOutbound({ body: '<p>Hi <b>there</b></p>', bodyFormat: 'html' })
    expect(native.content.html).toContain('<b>there</b>')
    expect(native.content.text).toContain('Hi')
    expect(native.content.bodyFormat).toBe('html')
  })

  it('convertOutbound passes the hub channel metadata through as metadata for sendMessage', async () => {
    // deliver-outbound-message calls convertOutbound({ channelMetadata }) and then
    // sendMessage({ metadata: converted.metadata }); recipients must survive that hop.
    const channelMetadata = {
      to: ['bob@example.com'],
      cc: ['carol@example.com'],
      subject: 'Hello',
      references: ['<ref@example.com>'],
      omThreadToken: 'tok',
      thread_id: 'outbound:abc',
    }
    const native = await getMs365ChannelAdapter().convertOutbound({
      body: 'plain body',
      bodyFormat: 'text',
      channelMetadata,
    })
    expect(native.metadata).toEqual(channelMetadata)
    expect(native.content.raw).toEqual(channelMetadata)
  })

  it('verifyWebhook returns an unhandled event and getStatus a sent placeholder', async () => {
    const adapter = getMs365ChannelAdapter()
    const webhook = await adapter.verifyWebhook({ rawBody: '', headers: {}, credentials: {}, scope })
    expect(webhook.eventType).toBe('other')
    const status = await adapter.getStatus({ externalMessageId: 'x', credentials: userCredentials, scope })
    expect(status.status).toBe('sent')
  })
})

describe('Ms365ChannelAdapter OAuth flow', () => {
  it('buildOAuthAuthorizeUrl embeds the hub state and packs the PKCE verifier + scopes + tenant into extra', async () => {
    const seen: Array<{ tenantId: string; codeChallenge: string; scopes: string[] }> = []
    setMicrosoftOAuthClient(
      stubOAuth({
        buildAuthorizeUrl: (input) => {
          seen.push({ tenantId: input.tenantId, codeChallenge: input.codeChallenge, scopes: input.scopes })
          return `https://login.microsoftonline.com/${input.tenantId}/oauth2/v2.0/authorize?state=${input.state}`
        },
      }),
    )
    const result = await getMs365ChannelAdapter().buildOAuthAuthorizeUrl!({
      state: 'hub-state',
      nonce: 'n',
      redirectUri: 'https://app.example.com/api/communication_channels/oauth/ms365/callback',
      credentials: clientCredentials,
      scope,
    })
    expect(result.authorizeUrl).toContain('state=hub-state')
    expect(seen[0].tenantId).toBe('organizations')
    expect(seen[0].codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(seen[0].scopes).toContain('offline_access')
    expect(typeof result.extra?.codeVerifier).toBe('string')
    expect(result.extra?.tenantId).toBe('organizations')
    expect(Array.isArray(result.extra?.scopes)).toBe(true)
  })

  it('rejects a malformed client config with an actionable error', async () => {
    await expect(
      getMs365ChannelAdapter().buildOAuthAuthorizeUrl!({ state: 's', nonce: 'n', redirectUri: 'https://x/cb', credentials: { clientId: '' }, scope }),
    ).rejects.toThrow(/Microsoft 365 OAuth client credentials/)
  })

  it('exchangeOAuthCode sends the PKCE verifier, resolves the mailbox from Graph and keeps the home tenant', async () => {
    const exchanges: Array<{ codeVerifier: string; tenantId: string; scopes: string[] }> = []
    setMicrosoftOAuthClient(
      stubOAuth({
        exchangeCode: async (input) => {
          exchanges.push({ codeVerifier: input.codeVerifier, tenantId: input.tenantId, scopes: input.scopes })
          return {
            access_token: 'at',
            refresh_token: 'rt',
            expires_in: 3600,
            scope: 'Mail.ReadWrite Mail.Send User.Read openid profile email offline_access',
            id_token: fakeJwt({ preferred_username: 'alice.upn@contoso.com', name: 'Alice', tid: 'home-tenant-guid' }),
          }
        },
        fetchProfile: async () => ({ mail: 'Alice@Contoso.com', userPrincipalName: 'alice.upn@contoso.com', displayName: 'Alice Example' }),
      }),
    )
    const result = await getMs365ChannelAdapter().exchangeOAuthCode!({
      code: 'code',
      redirectUri: 'https://x/cb',
      credentials: clientCredentials,
      scope,
      stateExtra: { codeVerifier: 'verifier-123', scopes: ['offline_access', 'openid'], tenantId: 'organizations' },
    })
    expect(exchanges[0]).toEqual({ codeVerifier: 'verifier-123', tenantId: 'organizations', scopes: ['offline_access', 'openid'] })
    expect(result.externalIdentifier).toBe('alice@contoso.com')
    expect(result.displayName).toBe('Alice Example')
    expect(result.expiresAt).toBeInstanceOf(Date)
    expect(result.credentials).toMatchObject({
      accessToken: 'at',
      refreshToken: 'rt',
      email: 'alice@contoso.com',
      displayName: 'Alice Example',
      tenantId: 'home-tenant-guid',
    })
    expect(result.credentials.scopes).toContain('Mail.Send')
  })

  it('exchangeOAuthCode persists the full requested scope list so refreshes can replay it', async () => {
    const usScopes = ['offline_access', 'openid', 'https://graph.microsoft.us/Mail.ReadWrite', 'https://graph.microsoft.us/Mail.Send']
    setMicrosoftOAuthClient(
      stubOAuth({
        exchangeCode: async () => ({ access_token: 'at', refresh_token: 'rt', scope: 'Mail.ReadWrite Mail.Send openid' }),
        fetchProfile: async () => ({ mail: 'alice@contoso.us' }),
      }),
    )
    const result = await getMs365ChannelAdapter().exchangeOAuthCode!({
      code: 'code',
      redirectUri: 'https://x/cb',
      credentials: clientCredentials,
      scope,
      stateExtra: { codeVerifier: 'v', scopes: usScopes },
    })
    expect(result.credentials.requestedScopes).toEqual(usScopes)
    expect(result.credentials.scopes).toEqual(['Mail.ReadWrite', 'Mail.Send', 'openid'])
  })

  it('exchangeOAuthCode fails when no mailbox address can be resolved', async () => {
    setMicrosoftOAuthClient(
      stubOAuth({
        exchangeCode: async () => ({ access_token: 'at', refresh_token: 'rt', id_token: fakeJwt({ tid: 'tid-1' }) }),
        fetchProfile: async () => {
          throw new Error('Graph down')
        },
      }),
    )
    await expect(
      getMs365ChannelAdapter().exchangeOAuthCode!({
        code: 'code',
        redirectUri: 'https://x/cb',
        credentials: clientCredentials,
        scope,
        stateExtra: { codeVerifier: 'v' },
      }),
    ).rejects.toThrow(/could not resolve the mailbox address/)
  })

  it('exchangeOAuthCode falls back to id_token claims when the profile lookup fails', async () => {
    setMicrosoftOAuthClient(
      stubOAuth({
        exchangeCode: async () => ({
          access_token: 'at',
          refresh_token: 'rt',
          id_token: fakeJwt({ preferred_username: 'Alice@Contoso.com', name: 'Alice', tid: 'tid-1' }),
        }),
        fetchProfile: async () => {
          throw new Error('Graph down')
        },
      }),
    )
    const result = await getMs365ChannelAdapter().exchangeOAuthCode!({
      code: 'code',
      redirectUri: 'https://x/cb',
      credentials: clientCredentials,
      scope,
      stateExtra: { codeVerifier: 'v' },
    })
    expect(result.externalIdentifier).toBe('alice@contoso.com')
    expect(result.credentials.tenantId).toBe('tid-1')
    expect(loggerWarn).toHaveBeenCalled()
  })

  it('exchangeOAuthCode refuses to run without the PKCE verifier from initiate', async () => {
    setMicrosoftOAuthClient(stubOAuth({}))
    await expect(
      getMs365ChannelAdapter().exchangeOAuthCode!({ code: 'code', redirectUri: 'https://x/cb', credentials: clientCredentials, scope, stateExtra: {} }),
    ).rejects.toThrow(/PKCE verifier/)
  })
})

describe('Ms365ChannelAdapter.refreshCredentials', () => {
  it('refreshes at the home tenant with the hub-resolved client config and persists the rotated refresh token', async () => {
    const calls: Array<{ tenantId: string; refreshToken: string; clientId: string }> = []
    setMicrosoftOAuthClient(
      stubOAuth({
        refreshToken: async (input) => {
          calls.push({ tenantId: input.tenantId, refreshToken: input.refreshToken, clientId: input.clientId })
          return { access_token: 'at2', refresh_token: 'rt2', expires_in: 3600, scope: 'Mail.ReadWrite' }
        },
      }),
    )
    const result = await getMs365ChannelAdapter().refreshCredentials!({
      channelId: 'c1',
      credentials: userCredentials,
      scope,
      oauthClient: { clientId: 'hub-cid', clientSecret: 'hub-secret' },
    })
    expect(calls[0]).toEqual({ tenantId: 'home-tenant-guid', refreshToken: 'refresh', clientId: 'hub-cid' })
    expect(result.credentials).toMatchObject({ accessToken: 'at2', refreshToken: 'rt2', email: 'alice@contoso.com' })
    expect(result.expiresAt).toBeInstanceOf(Date)
  })

  it('refreshes with the scopes the consent was granted for, not the tenant defaults', async () => {
    const usScopes = ['offline_access', 'https://graph.microsoft.us/Mail.ReadWrite', 'https://graph.microsoft.us/Mail.Send']
    const requested: string[][] = []
    setMicrosoftOAuthClient(
      stubOAuth({
        refreshToken: async (input) => {
          requested.push(input.scopes)
          return { access_token: 'at2', refresh_token: 'rt2', expires_in: 3600 }
        },
      }),
    )
    const result = await getMs365ChannelAdapter().refreshCredentials!({
      channelId: 'c1',
      credentials: { ...userCredentials, requestedScopes: usScopes },
      scope,
      // A string `scopes` override on the tenant config (the shape the
      // Integrations form stores) must not replace the granted list.
      oauthClient: { clientId: 'cid', clientSecret: 'sec', scopes: ['https://graph.microsoft.com/Mail.ReadWrite'] },
    })
    expect(requested).toEqual([usScopes])
    expect(result.credentials.requestedScopes).toEqual(usScopes)
  })

  it('keeps the previous refresh token when the response omits one', async () => {
    setMicrosoftOAuthClient(stubOAuth({ refreshToken: async () => ({ access_token: 'at2', expires_in: 60 }) }))
    const result = await getMs365ChannelAdapter().refreshCredentials!({
      channelId: 'c1',
      credentials: userCredentials,
      scope,
      oauthClient: { clientId: 'cid', clientSecret: 'sec' },
    })
    expect(result.credentials.refreshToken).toBe('refresh')
  })

  it('surfaces requires_reauth when no refresh token is stored or the grant was revoked', async () => {
    setMicrosoftOAuthClient(stubOAuth({}))
    await expect(
      getMs365ChannelAdapter().refreshCredentials!({
        channelId: 'c1',
        credentials: { accessToken: 'a' },
        scope,
        oauthClient: { clientId: 'cid', clientSecret: 'sec' },
      }),
    ).rejects.toThrow('requires_reauth')

    setMicrosoftOAuthClient(
      stubOAuth({
        refreshToken: async () => {
          throw new Error('Microsoft 365 OAuth refresh failed: AADSTS70000: invalid_grant')
        },
      }),
    )
    await expect(
      getMs365ChannelAdapter().refreshCredentials!({
        channelId: 'c1',
        credentials: userCredentials,
        scope,
        oauthClient: { clientId: 'cid', clientSecret: 'sec' },
      }),
    ).rejects.toThrow('requires_reauth')
  })

  it('refuses to read the OAuth client from the per-user credentials blob (no credentials._client fallback)', async () => {
    const refreshes: unknown[] = []
    setMicrosoftOAuthClient(
      stubOAuth({
        refreshToken: async (input) => {
          refreshes.push(input)
          return { access_token: 'at', token_type: 'Bearer' }
        },
      }),
    )
    await expect(
      getMs365ChannelAdapter().refreshCredentials!({
        channelId: 'c1',
        credentials: { ...userCredentials, _client: clientCredentials },
        scope,
      }),
    ).rejects.toThrow(/oauthClient/)
    expect(refreshes).toHaveLength(0)
    expect(loggerWarn).not.toHaveBeenCalled()
  })

  it('requires a client secret from the hub config', async () => {
    setMicrosoftOAuthClient(stubOAuth({}))
    await expect(
      getMs365ChannelAdapter().refreshCredentials!({ channelId: 'c1', credentials: userCredentials, scope, oauthClient: { clientId: 'cid' } }),
    ).rejects.toThrow(/client secret required/)
  })
})

describe('Ms365ChannelAdapter.fetchHistory', () => {
  function fetchHistory(channelState: Record<string, unknown> | undefined, limit?: number) {
    return getMs365ChannelAdapter().fetchHistory!({
      conversationId: 'inbox',
      credentials: userCredentials,
      scope,
      channelState,
      limit,
    })
  }

  it('bootstrap: starts the delta from a 2-minute overlap floor and ingests only mail inside that window', async () => {
    const started: Array<{ receivedSince?: Date; pageSize?: number }> = []
    const mimeFetches: string[] = []
    const recent = new Date(Date.now() - 30_000).toISOString()
    setGraphMailClient({
      ...emptyGraph(),
      startInboxDelta: async (_auth, input) => {
        started.push(input)
        return {
          value: [
            { id: 'stale-1', receivedDateTime: '2026-01-01T00:00:00Z' },
            { id: 'recent-1', receivedDateTime: recent },
          ],
          deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=seed',
        }
      },
      getMessageMime: async (_auth, id) => {
        mimeFetches.push(id)
        return buildRawMime(`${id}@example.com`)
      },
    })
    const before = Date.now()
    const page = await fetchHistory({}, 25)
    expect(started[0].pageSize).toBe(25)
    expect(started[0].receivedSince).toBeUndefined()
    const since = Date.parse(String(decodeCursor(page.nextCursor).deltaFloor))
    expect(before - since).toBeGreaterThanOrEqual(2 * 60_000 - 1000)
    expect(before - since).toBeLessThan(2 * 60_000 + 5000)
    expect(mimeFetches).toEqual(['recent-1'])
    expect(page.messages.map((m) => m.externalMessageId)).toEqual(['recent-1@example.com'])
    expect(page.hasMore).toBe(false)
    const state = decodeCursor(page.nextCursor)
    expect(state.deltaLink).toContain('$deltatoken=seed')
    expect(state.nextLink).toBeUndefined()
    expect(new Date(String(state.receivedWatermark)).getTime()).toBe(new Date(recent).getTime())
  })

  it('bootstrap: ingests mail received after the connect when the first successful poll is late', async () => {
    const connectedAt = Date.parse('2026-09-04T10:00:00.000Z')
    const minutesAfterConnect = (minutes: number) => connectedAt + minutes * 60_000
    const inbox = [{ id: 'after-connect-1', receivedDateTime: new Date(minutesAfterConnect(1)).toISOString() }]
    jest.useFakeTimers({
      now: connectedAt,
      doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'setTimeout', 'setInterval', 'clearImmediate', 'clearTimeout', 'clearInterval'],
    })
    try {
      setMicrosoftOAuthClient(stubOAuth({ fetchProfile: async () => ({ mail: 'alice@contoso.com' }) }))
      const exchange = await getMs365ChannelAdapter().exchangeOAuthCode!({
        code: 'code',
        redirectUri: 'https://x/cb',
        credentials: clientCredentials,
        scope,
        stateExtra: { codeVerifier: 'verifier-123' },
      })
      let graphAvailable = false
      setGraphMailClient({
        ...emptyGraph(),
        startInboxDelta: async (_auth, input) => {
          if (!graphAvailable) throw new GraphApiError('unavailable', 503, 'serviceNotAvailable')
          expect(input.receivedSince).toBeUndefined()
          return {
            value: inbox,
            deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=seed',
          }
        },
      })

      jest.setSystemTime(minutesAfterConnect(5))
      await expect(fetchHistory(exchange.initialChannelState ?? {})).rejects.toThrow()

      graphAvailable = true
      jest.setSystemTime(minutesAfterConnect(10))
      const page = await fetchHistory(exchange.initialChannelState ?? {})

      expect(page.messages.map((message) => message.externalMessageId)).toEqual(['after-connect-1@example.com'])
    } finally {
      jest.useRealTimers()
    }
  })

  it('keeps the fixed floor across bootstrap pages, retries, and incremental changes', async () => {
    const floor = '2026-09-04T10:00:00.000Z'
    const nextLink = 'https://graph.microsoft.com/v1.0/next?boot=2'
    const deltaLink = 'https://graph.microsoft.com/v1.0/delta?$deltatoken=seed'
    const old = { id: 'old', receivedDateTime: '2026-09-04T09:00:00Z' }
    const mimeFetches: string[] = []
    let mimeAvailable = false
    setGraphMailClient({
      ...emptyGraph(),
      startInboxDelta: async () => ({ value: [old], nextLink }),
      continueDelta: async (_auth, link) => ({
        value: [
          old,
          link === nextLink
            ? { id: 'recent', receivedDateTime: '2026-09-04T12:00:00Z' }
            : { id: 'moved', receivedDateTime: '2026-09-04T11:00:00Z' },
        ],
        deltaLink,
      }),
      getMessageMime: async (_auth, id) => {
        mimeFetches.push(id)
        if (!mimeAvailable) throw new GraphApiError('unavailable', 503, 'serviceNotAvailable')
        return buildRawMime(`${id}@example.com`)
      },
    })
    const first = await fetchHistory({ receivedWatermark: floor })
    expect(first.hasMore).toBe(true)
    const firstState = decodeCursor(first.nextCursor)
    expect(firstState).toMatchObject({ nextLink, deltaFloor: floor, receivedWatermark: floor })
    expect(firstState.deltaLink).toBeUndefined()

    const failed = await fetchHistory(firstState)
    expect(failed.messages).toEqual([])
    expect(decodeCursor(failed.nextCursor)).toMatchObject({ nextLink, deltaFloor: floor })

    mimeAvailable = true
    const retried = await fetchHistory(decodeCursor(failed.nextCursor))
    expect(retried.messages.map((message) => message.externalMessageId)).toEqual(['recent@example.com'])
    const synced = decodeCursor(retried.nextCursor)
    expect(synced).toMatchObject({ deltaLink, deltaFloor: floor, receivedWatermark: '2026-09-04T12:00:00.000Z' })
    expect(synced.nextLink).toBeUndefined()

    const incremental = await fetchHistory(synced)
    expect(incremental.messages.map((message) => message.externalMessageId)).toEqual(['moved@example.com'])
    expect(mimeFetches).toEqual(['recent', 'recent', 'moved'])
  })

  it('incremental: ingests every non-draft, non-removed item the delta reports — no client-side receivedDateTime cutoff (mail moved back into the Inbox) — and advances the cursor', async () => {
    const mimeFetches: string[] = []
    setGraphMailClient({
      ...emptyGraph(),
      continueDelta: async () =>
        ({
          value: [
            { id: 'new-1', receivedDateTime: '2026-09-04T10:05:00Z', internetMessageId: '<new-1@example.com>', conversationId: 'conv-a' },
            // Rescued from Junk / moved by a rule after the watermark advanced:
            // the delta reports it as a new Inbox item with its original timestamp.
            { id: 'rescued-from-junk', receivedDateTime: '2026-09-04T09:00:00Z' },
            { id: 'draft-1', receivedDateTime: '2026-09-04T10:06:00Z', isDraft: true },
            { id: 'gone-1', '@removed': { reason: 'deleted' } },
            { id: 'boundary', receivedDateTime: '2026-09-04T10:00:00Z' },
          ],
          deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=advanced',
        }) satisfies GraphDeltaPage,
      getMessageMime: async (_auth, id) => {
        mimeFetches.push(id)
        return buildRawMime(`${id}@example.com`)
      },
    })
    const page = await fetchHistory({
      deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=current',
      receivedWatermark: '2026-09-04T10:00:00.000Z',
    })
    expect(mimeFetches).toEqual(['new-1', 'rescued-from-junk', 'boundary'])
    expect(page.messages.map((m) => m.externalMessageId)).toEqual(['new-1@example.com', 'rescued-from-junk@example.com', 'boundary@example.com'])
    expect(page.messages[0].channelMetadata).toMatchObject({ graphMessageId: 'new-1', graphConversationId: 'conv-a' })
    expect(page.hasMore).toBe(false)
    const state = decodeCursor(page.nextCursor)
    expect(state.deltaLink).toContain('$deltatoken=advanced')
    expect(state.nextLink).toBeUndefined()
    expect(state.receivedWatermark).toBe('2026-09-04T10:05:00.000Z')
  })

  it('mid-drain: keeps the terminal delta link, stores the next link and a pending watermark', async () => {
    const followed: string[] = []
    setGraphMailClient({
      ...emptyGraph(),
      continueDelta: async (_auth, link) => {
        followed.push(link)
        return {
          value: [{ id: 'p1', receivedDateTime: '2026-09-04T10:10:00Z' }],
          nextLink: 'https://graph.microsoft.com/v1.0/next?page=2',
        }
      },
    })
    const page = await fetchHistory({
      deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=current',
      receivedWatermark: '2026-09-04T10:00:00.000Z',
    })
    expect(followed).toEqual(['https://graph.microsoft.com/v1.0/delta?$deltatoken=current'])
    expect(page.hasMore).toBe(true)
    const state = decodeCursor(page.nextCursor)
    expect(state.deltaLink).toContain('$deltatoken=current')
    expect(state.nextLink).toContain('page=2')
    expect(state.receivedWatermark).toBe('2026-09-04T10:00:00.000Z')
    expect(state.pendingWatermark).toBe('2026-09-04T10:10:00.000Z')

    const secondFollowed: string[] = []
    setGraphMailClient({
      ...emptyGraph(),
      continueDelta: async (_auth, link) => {
        secondFollowed.push(link)
        return { value: [], deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=done' }
      },
    })
    const finalPage = await fetchHistory(state)
    expect(secondFollowed).toEqual(['https://graph.microsoft.com/v1.0/next?page=2'])
    const finalState = decodeCursor(finalPage.nextCursor)
    expect(finalState.deltaLink).toContain('$deltatoken=done')
    expect(finalState.receivedWatermark).toBe('2026-09-04T10:10:00.000Z')
    expect(finalState.pendingWatermark).toBeUndefined()
    expect(finalState.nextLink).toBeUndefined()
  })

  it('re-bootstraps from the watermark and ingests when the delta token expired (410)', async () => {
    const started: Array<{ receivedSince?: Date }> = []
    setGraphMailClient({
      ...emptyGraph(),
      continueDelta: async () => {
        throw new GraphApiError('gone', 410, 'gone', { code: 'syncStateNotFound' })
      },
      startInboxDelta: async (_auth, input) => {
        started.push(input)
        return { value: [{ id: 'missed-1', receivedDateTime: '2026-09-04T10:30:00Z' }], deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=fresh' }
      },
    })
    const page = await fetchHistory({
      deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=expired',
      receivedWatermark: '2026-09-04T10:00:00.000Z',
    })
    expect(started[0].receivedSince).toBeUndefined()
    expect(page.messages.map((m) => m.externalMessageId)).toEqual(['missed-1@example.com'])
    const state = decodeCursor(page.nextCursor)
    expect(state.deltaLink).toContain('$deltatoken=fresh')
    expect(state.deltaFloor).toBe('2026-09-04T10:00:00.000Z')
    expect(state.receivedWatermark).toBe('2026-09-04T10:30:00.000Z')
    expect(loggerWarn).toHaveBeenCalled()
  })

  it('skips messages that vanished (404) and defers the pinned page to the next scheduled poll on a transient fetch failure', async () => {
    setGraphMailClient({
      ...emptyGraph(),
      continueDelta: async () => ({
        value: [
          { id: 'ok-1', receivedDateTime: '2026-09-04T10:05:00Z' },
          { id: 'vanished', receivedDateTime: '2026-09-04T10:06:00Z' },
          { id: 'flaky', receivedDateTime: '2026-09-04T10:07:00Z' },
          { id: 'never-reached', receivedDateTime: '2026-09-04T10:08:00Z' },
        ],
        deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=advanced',
      }),
      getMessageMime: async (_auth, id) => {
        if (id === 'vanished') throw new GraphApiError('nf', 404, 'not found')
        if (id === 'flaky') throw new GraphApiError('boom', 503, 'unavailable')
        return buildRawMime(`${id}@example.com`)
      },
    })
    const incoming = {
      deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=current',
      receivedWatermark: '2026-09-04T10:00:00.000Z',
    }
    const page = await fetchHistory(incoming)
    expect(page.messages.map((m) => m.externalMessageId)).toEqual(['ok-1@example.com'])
    expect(page.hasMore).toBe(false)
    const state = decodeCursor(page.nextCursor)
    expect(state.deltaLink).toContain('$deltatoken=current')
    expect(state.receivedWatermark).toBe('2026-09-04T10:00:00.000Z')
  })

  it('skips a message over the MIME size cap with a warning and still advances the cursor', async () => {
    setGraphMailClient({
      ...emptyGraph(),
      continueDelta: async () => ({
        value: [
          { id: 'huge', receivedDateTime: '2026-09-04T10:05:00Z' },
          { id: 'after-huge', receivedDateTime: '2026-09-04T10:06:00Z' },
        ],
        deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=advanced',
      }),
      getMessageMime: async (_auth, id) => {
        if (id === 'huge') throw new GraphApiError('too large', 413, 'declared 200000000 bytes, cap 52428800', { code: GRAPH_MESSAGE_TOO_LARGE_CODE })
        return buildRawMime(`${id}@example.com`)
      },
    })
    const page = await fetchHistory({ deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=current' })
    expect(page.messages.map((m) => m.externalMessageId)).toEqual(['after-huge@example.com'])
    expect(page.hasMore).toBe(false)
    expect(decodeCursor(page.nextCursor).deltaLink).toContain('$deltatoken=advanced')
    expect(loggerWarn).toHaveBeenCalledWith(expect.stringContaining('size cap'), expect.objectContaining({ graphMessageId: 'huge' }))
  })

  it('surfaces a permanent per-message fetch failure instead of pinning the cursor forever', async () => {
    setGraphMailClient({
      ...emptyGraph(),
      continueDelta: async () => ({
        value: [{ id: 'blocked', receivedDateTime: '2026-09-04T10:05:00Z' }],
        deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=advanced',
      }),
      getMessageMime: async () => {
        throw new GraphApiError('denied', 403, 'Access is denied', { code: 'ErrorAccessDenied' })
      },
    })
    await expect(
      fetchHistory({ deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=current', receivedWatermark: '2026-09-04T10:00:00.000Z' }),
    ).rejects.toMatchObject({ status: 403, transient: false })
  })

  it('surfaces requires_reauth on a 401 from Graph', async () => {
    setGraphMailClient({
      ...emptyGraph(),
      continueDelta: async () => {
        throw new GraphApiError('unauthorized', 401, 'InvalidAuthenticationToken')
      },
    })
    await expect(fetchHistory({ deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=x' })).rejects.toThrow('requires_reauth')
  })

  it('translates a permanent mailbox-access 403 into an actionable non-transient error', async () => {
    setGraphMailClient({
      ...emptyGraph(),
      continueDelta: async () => {
        throw new GraphApiError('denied', 403, 'Access is denied', { code: 'MailboxNotEnabledForRESTAPI' })
      },
    })
    await expect(fetchHistory({ deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=x' })).rejects.toMatchObject({
      status: 403,
      transient: false,
      message: expect.stringContaining('licensed for Exchange Online'),
    })
  })
})

describe('Ms365ChannelAdapter.importHistory', () => {
  it('builds the Graph filter with the date floor first and OR-ed senders', () => {
    const filter = buildImportFilter(new Date('2026-08-01T00:00:00.000Z'), ["bob@example.com", "o'brien@example.com"])
    expect(filter).toBe(
      "receivedDateTime ge 2026-08-01T00:00:00.000Z and (from/emailAddress/address eq 'bob@example.com' or from/emailAddress/address eq 'o''brien@example.com')",
    )
    expect(buildImportFilter(new Date('2026-08-01T00:00:00.000Z'), undefined)).toBe('receivedDateTime ge 2026-08-01T00:00:00.000Z')
    expect(buildImportFilter(new Date('2026-08-01T00:00:00.000Z'), ['bob@example.com'], new Date('2026-09-01T00:00:00.000Z'))).toBe(
      "receivedDateTime ge 2026-08-01T00:00:00.000Z and receivedDateTime le 2026-09-01T00:00:00.000Z and (from/emailAddress/address eq 'bob@example.com')",
    )
  })

  it('pages through the inbox list via the next link cursor and reports the candidate count', async () => {
    const lists: Array<{ filter: string; includeCount?: boolean }> = []
    const continued: string[] = []
    setGraphMailClient({
      ...emptyGraph(),
      listInboxMessages: async (_auth, input) => {
        lists.push({ filter: input.filter, includeCount: input.includeCount })
        return { value: [{ id: 'h1' }, { id: 'draft', isDraft: true }], nextLink: 'https://graph.microsoft.com/v1.0/next?p=2', count: 3 } satisfies GraphListPage
      },
      continueList: async (_auth, link) => {
        continued.push(link)
        return { value: [{ id: 'h2' }] }
      },
    })
    const adapter = getMs365ChannelAdapter()
    const first = await adapter.importHistory!({ credentials: userCredentials, scope, sinceDays: 30, contactEmails: ['bob@example.com'] })
    expect(lists[0].filter).toContain("from/emailAddress/address eq 'bob@example.com'")
    expect(lists[0].includeCount).toBe(true)
    expect(first.messages.map((m) => m.externalMessageId)).toEqual(['h1@example.com'])
    expect(first.hasMore).toBe(true)
    expect(first.totalCandidates).toBe(3)

    const second = await adapter.importHistory!({ credentials: userCredentials, scope, sinceDays: 30, contactEmails: ['bob@example.com'], cursor: first.nextCursor })
    expect(continued).toEqual(['https://graph.microsoft.com/v1.0/next?p=2'])
    expect(second.messages.map((m) => m.externalMessageId)).toEqual(['h2@example.com'])
    expect(second.hasMore).toBe(false)
  })

  it('splits long sender lists into chunks and walks them across pages', async () => {
    const filters: string[] = []
    setGraphMailClient({
      ...emptyGraph(),
      listInboxMessages: async (_auth, input) => {
        filters.push(input.filter)
        return { value: [{ id: `chunk-${filters.length}` }] }
      },
    })
    const contactEmails = Array.from({ length: 17 }, (_, index) => `person${index}@example.com`)
    const adapter = getMs365ChannelAdapter()
    const first = await adapter.importHistory!({ credentials: userCredentials, scope, sinceDays: 7, contactEmails })
    expect(first.hasMore).toBe(true)
    const second = await adapter.importHistory!({ credentials: userCredentials, scope, sinceDays: 7, contactEmails, cursor: first.nextCursor })
    expect(second.hasMore).toBe(false)
    expect(filters).toHaveLength(2)
    expect(filters[0]).toContain('person0@example.com')
    expect(filters[0]).not.toContain('person16@example.com')
    expect(filters[1]).toContain('person16@example.com')
  })

  it('resumes a page after a transient failure without counting replayed messages against maxMessages', async () => {
    let failOnce = true
    const fetchedIds: string[] = []
    setGraphMailClient({
      ...emptyGraph(),
      listInboxMessages: async () => ({ value: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }),
      getMessageMime: async (_auth, id) => {
        if (id === 'b' && failOnce) {
          failOnce = false
          throw new GraphApiError('boom', 503, 'unavailable')
        }
        fetchedIds.push(id)
        return buildRawMime(`${id}@example.com`)
      },
    })
    const adapter = getMs365ChannelAdapter()
    const first = await adapter.importHistory!({ credentials: userCredentials, scope, sinceDays: 7, maxMessages: 3 })
    expect(first.messages.map((m) => m.externalMessageId)).toEqual(['a@example.com'])
    expect(first.hasMore).toBe(true)
    const second = await adapter.importHistory!({ credentials: userCredentials, scope, sinceDays: 7, maxMessages: 3, cursor: first.nextCursor })
    expect(second.messages.map((m) => m.externalMessageId)).toEqual(['b@example.com', 'c@example.com'])
    expect(second.hasMore).toBe(false)
    expect(fetchedIds).toEqual(['a', 'b', 'c'])
  })

  it('resumes after the consumed prefix when a vanished (404) message precedes the transient failure', async () => {
    let failOnce = true
    const fetchedIds: string[] = []
    setGraphMailClient({
      ...emptyGraph(),
      listInboxMessages: async () => ({ value: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }),
      getMessageMime: async (_auth, id) => {
        if (id === 'a') throw new GraphApiError('nf', 404, 'not found')
        if (id === 'c' && failOnce) {
          failOnce = false
          throw new GraphApiError('boom', 503, 'unavailable')
        }
        fetchedIds.push(id)
        return buildRawMime(`${id}@example.com`)
      },
    })
    const adapter = getMs365ChannelAdapter()
    const first = await adapter.importHistory!({ credentials: userCredentials, scope, sinceDays: 7, maxMessages: 2 })
    expect(first.messages.map((m) => m.externalMessageId)).toEqual(['b@example.com'])
    expect(first.hasMore).toBe(true)
    const resumeCursor = decodeCursor(first.nextCursor) as { fetched: number; doneKeys: string[] }
    expect(resumeCursor.fetched).toBe(1)
    expect(resumeCursor.doneKeys).toHaveLength(2)
    const second = await adapter.importHistory!({ credentials: userCredentials, scope, sinceDays: 7, maxMessages: 2, cursor: first.nextCursor })
    // `b` is neither re-fetched nor counted a second time, so the cap of two still admits `c`.
    expect(second.messages.map((m) => m.externalMessageId)).toEqual(['c@example.com'])
    expect(second.hasMore).toBe(false)
    expect(fetchedIds).toEqual(['b', 'c'])
  })

  it('never replays or double-counts an imported message when the re-listed first page shifted', async () => {
    let failOnce = true
    let listing = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
    const filters: string[] = []
    const fetchedIds: string[] = []
    setGraphMailClient({
      ...emptyGraph(),
      listInboxMessages: async (_auth, input) => {
        filters.push(input.filter)
        return { value: listing }
      },
      getMessageMime: async (_auth, id) => {
        if (id === 'b' && failOnce) {
          failOnce = false
          throw new GraphApiError('boom', 503, 'unavailable')
        }
        fetchedIds.push(id)
        return buildRawMime(`${id}@example.com`)
      },
    })
    const adapter = getMs365ChannelAdapter()
    const first = await adapter.importHistory!({ credentials: userCredentials, scope, sinceDays: 7, maxMessages: 3 })
    expect(first.messages.map((m) => m.externalMessageId)).toEqual(['a@example.com'])
    // Even if the listing shifts (here: a stub the stub client returns despite
    // the pinned bound), the replay skips `a` by id instead of by position:
    // three unique messages fill the cap of three, none imported twice.
    listing = [{ id: 'x' }, { id: 'a' }, { id: 'b' }, { id: 'c' }]
    const second = await adapter.importHistory!({ credentials: userCredentials, scope, sinceDays: 7, maxMessages: 3, cursor: first.nextCursor })
    expect(second.messages.map((m) => m.externalMessageId)).toEqual(['x@example.com', 'b@example.com'])
    expect(fetchedIds).toEqual(['a', 'x', 'b'])
    const resumeCursor = decodeCursor(first.nextCursor) as { fetched: number; doneKeys: string[] }
    expect(resumeCursor.fetched).toBe(1)
    expect(resumeCursor.doneKeys).toHaveLength(1)

    const until = (decodeCursor(first.nextCursor) as { until: string }).until
    expect(filters[0]).toContain(`receivedDateTime le ${until}`)
    expect(filters[1]).toContain(`receivedDateTime le ${until}`)
  })

  it('pins the import upper bound so a re-listed first page keeps its original contents', async () => {
    let failOnce = true
    const fetchedIds: string[] = []
    const inbox = [
      { id: 'x', receivedDateTime: '2099-01-01T00:00:00.000Z' },
      { id: 'a', receivedDateTime: '2026-09-03T00:00:00.000Z' },
      { id: 'b', receivedDateTime: '2026-09-02T00:00:00.000Z' },
      { id: 'c', receivedDateTime: '2026-09-01T00:00:00.000Z' },
    ]
    let calls = 0
    setGraphMailClient({
      ...emptyGraph(),
      listInboxMessages: async (_auth, input) => {
        calls += 1
        const until = new Date(input.filter.match(/receivedDateTime le (\S+)/)![1]).getTime()
        const visible = inbox.filter((item) => new Date(item.receivedDateTime).getTime() <= until)
        // `x` arrives only after the first listing.
        return { value: calls === 1 ? visible.filter((item) => item.id !== 'x') : visible }
      },
      getMessageMime: async (_auth, id) => {
        if (id === 'b' && failOnce) {
          failOnce = false
          throw new GraphApiError('boom', 503, 'unavailable')
        }
        fetchedIds.push(id)
        return buildRawMime(`${id}@example.com`)
      },
    })
    const adapter = getMs365ChannelAdapter()
    const first = await adapter.importHistory!({ credentials: userCredentials, scope, sinceDays: 3650, maxMessages: 3 })
    const second = await adapter.importHistory!({ credentials: userCredentials, scope, sinceDays: 3650, maxMessages: 3, cursor: first.nextCursor })
    expect([...first.messages, ...second.messages].map((m) => m.externalMessageId)).toEqual([
      'a@example.com',
      'b@example.com',
      'c@example.com',
    ])
    expect(fetchedIds).toEqual(['a', 'b', 'c'])
    expect(second.hasMore).toBe(false)
  })

  it('does not skip the next message when an imported one vanished from the re-listed page', async () => {
    let failOnce = true
    let listing = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
    setGraphMailClient({
      ...emptyGraph(),
      listInboxMessages: async () => ({ value: listing }),
      getMessageMime: async (_auth, id) => {
        if (id === 'b' && failOnce) {
          failOnce = false
          throw new GraphApiError('boom', 503, 'unavailable')
        }
        return buildRawMime(`${id}@example.com`)
      },
    })
    const adapter = getMs365ChannelAdapter()
    const first = await adapter.importHistory!({ credentials: userCredentials, scope, sinceDays: 7, maxMessages: 3 })
    listing = [{ id: 'b' }, { id: 'c' }]
    const second = await adapter.importHistory!({ credentials: userCredentials, scope, sinceDays: 7, maxMessages: 3, cursor: first.nextCursor })
    expect(second.messages.map((m) => m.externalMessageId)).toEqual(['b@example.com', 'c@example.com'])
  })

  it('keeps consumed messages when a replay pushes them onto a later page', async () => {
    let failOnce = true
    const fetchedIds: string[] = []
    // `x` and `y` are older mail moved into the Inbox between attempts: the
    // pinned `until` does not exclude them, and they displace `a` and `b`.
    let listing = { value: [{ id: 'a' }, { id: 'b' }] as Array<{ id: string }>, nextLink: undefined as string | undefined }
    setGraphMailClient({
      ...emptyGraph(),
      listInboxMessages: async () => listing,
      continueList: async () => ({ value: [{ id: 'a' }, { id: 'b' }] }),
      getMessageMime: async (_auth, id) => {
        if (id === 'b' && failOnce) {
          failOnce = false
          throw new GraphApiError('boom', 503, 'unavailable')
        }
        fetchedIds.push(id)
        return buildRawMime(`${id}@example.com`)
      },
    })
    const adapter = getMs365ChannelAdapter()
    const input = { credentials: userCredentials, scope, sinceDays: 7, maxMessages: 4 }
    const first = await adapter.importHistory!(input)
    expect(first.hasMore).toBe(true)
    listing = { value: [{ id: 'x' }, { id: 'y' }], nextLink: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skip=2' }
    const second = await adapter.importHistory!({ ...input, cursor: first.nextCursor })
    expect(second.hasMore).toBe(true)
    const third = await adapter.importHistory!({ ...input, cursor: second.nextCursor })
    expect(third.messages.map((m) => m.externalMessageId)).toEqual(['b@example.com'])
    expect(third.hasMore).toBe(false)
    // Four unique messages fill the cap of four: `a` is neither re-fetched nor counted again.
    expect(fetchedIds).toEqual(['a', 'x', 'y', 'b'])
  })

  it('does not double-count a message displaced onto the next page without any failure', async () => {
    const fetchedIds: string[] = []
    setGraphMailClient({
      ...emptyGraph(),
      listInboxMessages: async () => ({
        value: [{ id: 'a' }, { id: 'b' }],
        nextLink: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skip=2',
      }),
      continueList: async () => ({ value: [{ id: 'b' }, { id: 'c' }] }),
      getMessageMime: async (_auth, id) => {
        fetchedIds.push(id)
        return buildRawMime(`${id}@example.com`)
      },
    })
    const adapter = getMs365ChannelAdapter()
    const first = await adapter.importHistory!({ credentials: userCredentials, scope, sinceDays: 7, maxMessages: 3 })
    const second = await adapter.importHistory!({ credentials: userCredentials, scope, sinceDays: 7, maxMessages: 3, cursor: first.nextCursor })
    expect(second.messages.map((m) => m.externalMessageId)).toEqual(['c@example.com'])
    expect(second.hasMore).toBe(false)
    expect(fetchedIds).toEqual(['a', 'b', 'c'])
  })

  it('surfaces the real error when a replay makes no progress, instead of repeating its cursor', async () => {
    let failing = false
    setGraphMailClient({
      ...emptyGraph(),
      listInboxMessages: async () => ({ value: [{ id: 'a' }, { id: 'b' }] }),
      getMessageMime: async (_auth, id) => {
        if (id === 'b') failing = true
        if (failing) throw new GraphApiError('boom', 503, 'unavailable')
        return buildRawMime(`${id}@example.com`)
      },
    })
    const adapter = getMs365ChannelAdapter()
    const input = { credentials: userCredentials, scope, sinceDays: 7, maxMessages: 5 }
    const first = await adapter.importHistory!(input)
    expect(first.hasMore).toBe(true)
    await expect(adapter.importHistory!({ ...input, cursor: first.nextCursor })).rejects.toMatchObject({ status: 503, transient: true })
  })

  it('moves past senders without mail in one call, so they do not count as empty pages', async () => {
    const filters: string[] = []
    setGraphMailClient({
      ...emptyGraph(),
      listInboxMessages: async (_auth, input) => {
        filters.push(input.filter)
        return { value: input.filter.includes('person195@example.com') ? [{ id: 'late' }] : [] }
      },
      getMessageMime: async (_auth, id) => buildRawMime(`${id}@example.com`),
    })
    const contactEmails = Array.from({ length: 200 }, (_, index) => `person${index}@example.com`)
    const page = await getMs365ChannelAdapter().importHistory!({ credentials: userCredentials, scope, sinceDays: 7, contactEmails })
    expect(page.messages.map((m) => m.externalMessageId)).toEqual(['late@example.com'])
    expect(page.hasMore).toBe(false)
    expect(filters).toHaveLength(14)
  })

  it('keeps the same look-back start across sender chunks of a long import', async () => {
    const filters: string[] = []
    setGraphMailClient({
      ...emptyGraph(),
      listInboxMessages: async (_auth, input) => {
        filters.push(input.filter)
        return { value: [{ id: `m${filters.length}` }] }
      },
      getMessageMime: async (_auth, id) => buildRawMime(`${id}@example.com`),
    })
    const contactEmails = Array.from({ length: 17 }, (_, index) => `person${index}@example.com`)
    const adapter = getMs365ChannelAdapter()
    const now = jest.spyOn(Date, 'now')
    try {
      now.mockReturnValue(Date.UTC(2026, 8, 1))
      const first = await adapter.importHistory!({ credentials: userCredentials, scope, sinceDays: 7, contactEmails })
      now.mockReturnValue(Date.UTC(2026, 8, 1, 2))
      await adapter.importHistory!({ credentials: userCredentials, scope, sinceDays: 7, contactEmails, cursor: first.nextCursor })
    } finally {
      now.mockRestore()
    }
    const lookBackStart = (filter: string) => filter.match(/receivedDateTime ge (\S+)/)![1]
    expect(filters).toHaveLength(2)
    expect(lookBackStart(filters[1])).toBe(lookBackStart(filters[0]))
  })

  it('clamps the look-back to the hub-wide ceiling instead of a fixed 365 days', async () => {
    const filters: string[] = []
    setGraphMailClient({
      ...emptyGraph(),
      listInboxMessages: async (_auth, input) => {
        filters.push(input.filter)
        return { value: [] }
      },
    })
    const adapter = getMs365ChannelAdapter()
    await adapter.importHistory!({ credentials: userCredentials, scope, sinceDays: 730 })
    const floor = new Date(filters[0].match(/receivedDateTime ge (\S+)/)![1]).getTime()
    const daysBack = (Date.now() - floor) / (24 * 60 * 60 * 1000)
    expect(daysBack).toBeGreaterThan(729)
    expect(daysBack).toBeLessThan(731)

    process.env.OM_IMPORT_HISTORY_MAX_SINCE_DAYS = '400'
    await adapter.importHistory!({ credentials: userCredentials, scope, sinceDays: 730 })
    const cappedFloor = new Date(filters[1].match(/receivedDateTime ge (\S+)/)![1]).getTime()
    expect((Date.now() - cappedFloor) / (24 * 60 * 60 * 1000)).toBeLessThan(401)
  })

  it('surfaces a permanent MIME failure during import', async () => {
    setGraphMailClient({
      ...emptyGraph(),
      listInboxMessages: async () => ({ value: [{ id: 'a' }] }),
      getMessageMime: async () => {
        throw new GraphApiError('denied', 403, 'Access is denied', { code: 'ErrorAccessDenied' })
      },
    })
    await expect(getMs365ChannelAdapter().importHistory!({ credentials: userCredentials, scope, sinceDays: 7 })).rejects.toMatchObject({ status: 403 })
  })

  it('respects maxMessages across pages', async () => {
    setGraphMailClient({
      ...emptyGraph(),
      listInboxMessages: async () => ({ value: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], nextLink: 'https://graph.microsoft.com/v1.0/next?p=2' }),
    })
    const page = await getMs365ChannelAdapter().importHistory!({ credentials: userCredentials, scope, sinceDays: 7, maxMessages: 2 })
    expect(page.messages).toHaveLength(2)
    expect(page.hasMore).toBe(false)
  })
})

describe('Ms365ChannelAdapter.sendMessage', () => {
  function send(overrides: Partial<GraphMailClient>) {
    setGraphMailClient({ ...emptyGraph(), ...overrides })
    return getMs365ChannelAdapter().sendMessage({
      conversationId: 'thread-1',
      content: { html: '<p>Hi</p>', bodyFormat: 'html' },
      credentials: userCredentials,
      scope,
      metadata: { to: ['bob@example.com'], subject: 'Hello', inReplyTo: 'orig@example.com' },
    })
  }

  // Mirrors the hub's `deliver-outbound-message` boundary: a `failed` result is
  // rethrown as `new Error(result.error)`, every failure goes through the real
  // `classifyOutboundError`, and the outbound worker re-enqueues only when
  // `transient` is true.
  async function deliverViaHub(overrides: Partial<GraphMailClient>) {
    try {
      const result = await send(overrides)
      if (result.status === 'failed') throw new Error(result.error ?? 'send failure')
      return { result, classification: null, requiresReauth: false }
    } catch (error) {
      const classification = classifyOutboundError(error)
      return { result: null, classification, requiresReauth: isReauthError(classification) }
    }
  }

  it('creates a draft from MIME, sends it, and reports the authoritative internetMessageId', async () => {
    const drafts: Buffer[] = []
    const sent: string[] = []
    const result = await send({
      createDraftFromMime: async (_auth, mime) => {
        drafts.push(mime)
        return { id: 'draft-9', internetMessageId: '<exchange-assigned@contoso.com>', conversationId: 'conv-9' }
      },
      sendDraft: async (_auth, id) => {
        sent.push(id)
      },
    })
    const mime = drafts[0].toString('utf-8')
    expect(mime).toContain('From: Alice Example <alice@contoso.com>')
    expect(mime).toContain('To: bob@example.com')
    expect(mime).toContain('Subject: Hello')
    expect(mime).toContain('In-Reply-To: <orig@example.com>')
    expect(sent).toEqual(['draft-9'])
    expect(result.status).toBe('sent')
    expect(result.externalMessageId).toBe('exchange-assigned@contoso.com')
    expect(result.conversationId).toBe('thread-1')
    expect(result.metadata).toMatchObject({ graphMessageId: 'draft-9', graphConversationId: 'conv-9' })
  })

  it('sends a reply through the real Graph client with folded threading headers, recipients, and multipart body intact', async () => {
    setGraphMailClient(null)
    const originalFetch = globalThis.fetch
    const recorded: Array<{ method: string; url: string; headers: Record<string, string>; body: string | undefined }> = []
    const referencesChain = [
      'root-thread-2026-0001@example.com',
      'orig-message-2026-0002@example.com',
      'om-thread-token-2026-0003@example.com',
    ]

    const extractAddresses = (field: AddressObject | AddressObject[] | undefined) =>
      (Array.isArray(field) ? field : field ? [field] : []).flatMap((group) =>
        group.value.map((entry) => ({ address: entry.address, name: entry.name || undefined })),
      )

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const pathname = new URL(url).pathname
      const headers = (init?.headers as Record<string, string>) ?? {}
      const body = typeof init?.body === 'string' ? init.body : undefined
      recorded.push({ method: init?.method ?? 'GET', url, headers, body })

      if (pathname === '/v1.0/me/messages') {
        return new Response(
          JSON.stringify({
            id: 'draft-reply-1',
            internetMessageId: '<exchange-reply-1@contoso.com>',
            conversationId: 'conv-reply-1',
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (pathname === '/v1.0/me/messages/draft-reply-1/send') {
        return new Response(null, { status: 202 })
      }
      throw new Error(`Unexpected Graph request: ${init?.method ?? 'GET'} ${url}`)
    }) as typeof fetch

    try {
      const adapter = getMs365ChannelAdapter()
      const converted = await adapter.convertOutbound({
        body: '<p>Hi <b>Bob</b> — confirming the 120 € quote for Michał.</p>',
        bodyFormat: 'html',
        channelMetadata: {
          to: ['bob@example.com', 'Dave Example <dave@example.com>'],
          cc: ['carol@example.com'],
          bcc: ['audit@example.com'],
          subject: 'Re: Quarterly quote — Michał',
          messageId: '<reply-42@contoso.com>',
          inReplyTo: 'ignored-caller-parent@example.com',
          replyToExternalId: 'orig-message-2026-0002@example.com',
          references: referencesChain,
          omThreadToken: 'token-reply-1',
        },
      })

      const result = await adapter.sendMessage({
        conversationId: 'thread-reply-1',
        content: converted.content,
        credentials: userCredentials,
        scope,
        metadata: converted.metadata,
      })

      expect(result).toEqual({
        externalMessageId: 'exchange-reply-1@contoso.com',
        conversationId: 'thread-reply-1',
        status: 'sent',
        metadata: {
          graphMessageId: 'draft-reply-1',
          graphConversationId: 'conv-reply-1',
          internetMessageId: '<exchange-reply-1@contoso.com>',
        },
      })

      expect(recorded).toHaveLength(2)
      expect(recorded[0].method).toBe('POST')
      expect(recorded[0].url).toBe('https://graph.microsoft.com/v1.0/me/messages')
      expect(recorded[0].headers.Authorization).toBe('Bearer access')
      expect(recorded[0].headers['Content-Type']).toBe('text/plain')
      expect(recorded[0].headers.Prefer).toBe('IdType="ImmutableId"')
      expect(typeof recorded[0].body).toBe('string')

      expect(recorded[1].method).toBe('POST')
      expect(recorded[1].url).toBe('https://graph.microsoft.com/v1.0/me/messages/draft-reply-1/send')
      expect(recorded[1].headers.Authorization).toBe('Bearer access')
      expect(recorded[1].headers.Prefer).toBe('IdType="ImmutableId"')

      const rawMime = Buffer.from(recorded[0].body!, 'base64')
      const rawText = rawMime.toString('utf-8')
      expect(rawText).toMatch(/^References:[^\r\n]*\r\n[ \t]+/im)
      expect(rawText).toMatch(/^Content-Type:\s*multipart\/alternative/im)

      const parsed = await simpleParser(rawMime)
      expect(extractAddresses(parsed.from)).toEqual([{ address: 'alice@contoso.com', name: 'Alice Example' }])
      expect(extractAddresses(parsed.to)).toEqual([
        { address: 'bob@example.com', name: undefined },
        { address: 'dave@example.com', name: 'Dave Example' },
      ])
      expect(extractAddresses(parsed.cc)).toEqual([{ address: 'carol@example.com', name: undefined }])
      expect(extractAddresses(parsed.bcc)).toEqual([{ address: 'audit@example.com', name: undefined }])
      expect(parsed.subject).toBe('Re: Quarterly quote — Michał')
      expect(parsed.messageId).toBe('<reply-42@contoso.com>')
      expect(parsed.inReplyTo).toBe('<orig-message-2026-0002@example.com>')
      expect(parseReferences(parsed.references)).toEqual(referencesChain)
      expect(parsed.text).toContain('Hi Bob — confirming the 120 € quote for Michał.')
      expect(parsed.html).toContain('<p>Hi <b>Bob</b> — confirming the 120 € quote for Michał.</p>')

      const roundTripped = await normalizeInboundMs365Message({
        rawMessage: rawMime,
        graphMessageId: 'draft-reply-1',
        graphConversationId: 'conv-reply-1',
        internetMessageId: '<exchange-reply-1@contoso.com>',
        accountIdentifier: 'alice@contoso.com',
      })
      expect(roundTripped.externalMessageId).toBe('reply-42@contoso.com')
      expect(roundTripped.replyToExternalId).toBe('orig-message-2026-0002@example.com')
      expect(roundTripped.externalConversationId).toBe('root-thread-2026-0001@example.com')
      expect(roundTripped.bodyFormat).toBe('html')
      expect(roundTripped.body).toContain('<b>Bob</b>')
      expect(roundTripped.body).toContain('confirming the 120 € quote for Michał.')
      expect(roundTripped.channelMetadata).toMatchObject({
        messageId: 'reply-42@contoso.com',
        inReplyTo: 'orig-message-2026-0002@example.com',
        references: referencesChain,
      })
      expect(roundTripped.channelPayload).toMatchObject({
        subject: 'Re: Quarterly quote — Michał',
        text: expect.stringContaining('Hi Bob — confirming the 120 € quote for Michał.'),
        html: expect.stringContaining('<p>Hi <b>Bob</b> — confirming the 120 € quote for Michał.</p>'),
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('surfaces the requires_reauth sentinel on a 401 without deleting the draft', async () => {
    const deleted: string[] = []
    const outcome = await deliverViaHub({
      sendDraft: async () => {
        throw new GraphApiError('unauthorized', 401, 'InvalidAuthenticationToken')
      },
      deleteMessage: async (_auth, id) => {
        deleted.push(id)
      },
    })
    expect(outcome.classification).toMatchObject({ transient: false, status: 401, message: 'requires_reauth' })
    expect(outcome.requiresReauth).toBe(true)
    expect(deleted).toHaveLength(0)
  })

  it('reports sent when the /send response was lost but Graph shows the draft as sent', async () => {
    const deleted: string[] = []
    const result = await send({
      sendDraft: async () => {
        throw new GraphApiError('timed out', 599, 'request timed out')
      },
      getMessageState: async (_auth, id) => ({ id, isDraft: false, sentDateTime: '2026-09-04T20:00:00Z' }),
      deleteMessage: async (_auth, id) => {
        deleted.push(id)
      },
    })
    expect(result.status).toBe('sent')
    expect(result.externalMessageId).toBe('sent-1@contoso.com')
    expect(deleted).toHaveLength(0)
    expect(loggerWarn).toHaveBeenCalled()
  })

  it('throws the transient error for a confirmed-unsent draft so the hub retries, and removes the draft', async () => {
    const deleted: string[] = []
    await expect(
      send({
        sendDraft: async () => {
          throw new GraphApiError('throttled', 429, 'TooManyRequests')
        },
        getMessageState: async (_auth, id) => ({ id, isDraft: true }),
        deleteMessage: async (_auth, id) => {
          deleted.push(id)
        },
      }),
    ).rejects.toMatchObject({ status: 429, transient: true })
    expect(deleted).toEqual(['draft-1'])
  })

  // A response whose headers arrived and whose socket then dropped: what undici
  // surfaces as `TypeError('terminated')` from the body read.
  function responseWithLostBody(status: number): Response {
    const lost = async () => {
      throw new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) })
    }
    return { ok: true, status, statusText: '', headers: { get: () => null }, text: lost, arrayBuffer: lost } as unknown as Response
  }

  it('lets the hub retry a draft creation whose response body was lost, without sending (real Graph client)', async () => {
    setGraphMailClient(null)
    const originalFetch = globalThis.fetch
    const calls: string[] = []
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`)
      return responseWithLostBody(201)
    }) as typeof fetch
    let classification
    try {
      await getMs365ChannelAdapter().sendMessage({
        conversationId: 'thread-1',
        content: { text: 'Hi' },
        credentials: userCredentials,
        scope,
        metadata: { to: ['bob@example.com'], subject: 'Hello' },
      })
    } catch (error) {
      classification = classifyOutboundError(error)
    } finally {
      globalThis.fetch = originalFetch
    }
    expect(calls).toEqual(['POST /v1.0/me/messages'])
    expect(classification).toMatchObject({ transient: true, status: 599 })
  })

  it('reports a send as sent when only the body of the 2xx /send response was lost (real Graph client)', async () => {
    setGraphMailClient(null)
    const originalFetch = globalThis.fetch
    const calls: string[] = []
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const pathname = new URL(String(input)).pathname
      calls.push(`${init?.method ?? 'GET'} ${pathname}`)
      if (pathname.endsWith('/send')) return responseWithLostBody(202)
      return new Response(JSON.stringify({ id: 'draft-1', internetMessageId: '<id-1@example.com>' }), { status: 201 })
    }) as typeof fetch
    try {
      const result = await getMs365ChannelAdapter().sendMessage({
        conversationId: 'thread-1',
        content: { text: 'Hi' },
        credentials: userCredentials,
        scope,
        metadata: { to: ['bob@example.com'], subject: 'Hello' },
      })
      expect(result.status).toBe('sent')
    } finally {
      globalThis.fetch = originalFetch
    }
    expect(calls).toEqual(['POST /v1.0/me/messages', 'POST /v1.0/me/messages/draft-1/send'])
  })

  it('lets the hub retry a native network failure during draft creation (real Graph client)', async () => {
    setGraphMailClient(null)
    const originalFetch = globalThis.fetch
    const calls: string[] = []
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`)
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) })
    }) as typeof fetch
    let classification
    try {
      await getMs365ChannelAdapter().sendMessage({
        conversationId: 'thread-1',
        content: { text: 'Hi' },
        credentials: userCredentials,
        scope,
        metadata: { to: ['bob@example.com'], subject: 'Hello' },
      })
    } catch (error) {
      classification = classifyOutboundError(error)
    } finally {
      globalThis.fetch = originalFetch
    }
    expect(calls).toEqual(['POST /v1.0/me/messages'])
    expect(classification).toMatchObject({ transient: true, status: 599 })
  })

  it.each([
    ['a timeout', new GraphApiError('Microsoft Graph POST /me/messages/draft-1/send timed out', 599, 'request timed out')],
    ['a 503', new GraphApiError('unavailable', 503, 'unavailable')],
  ])('neither retries nor deletes a draft that still reads as a draft after %s (the send may be in flight)', async (_label, sendError) => {
    const deleted: string[] = []
    const outcome = await deliverViaHub({
      sendDraft: async () => {
        throw sendError
      },
      getMessageState: async (_auth, id) => ({ id, isDraft: true }),
      deleteMessage: async (_auth, id) => {
        deleted.push(id)
      },
    })
    expect(outcome.classification).toMatchObject({ transient: false })
    expect(deleted).toHaveLength(0)
  })

  it('lets the hub retry a confirmed-unsent draft', async () => {
    const outcome = await deliverViaHub({
      sendDraft: async () => {
        throw new GraphApiError('throttled', 429, 'TooManyRequests')
      },
      getMessageState: async (_auth, id) => ({ id, isDraft: true }),
    })
    expect(outcome.classification).toMatchObject({ transient: true, status: 429 })
  })

  it.each([
    ['the state lookup fails', async () => {
      throw new GraphApiError('boom', 503, 'unavailable')
    }],
    ['the draft is gone (404)', async () => null],
  ])('fails without a hub retry when the send outcome cannot be confirmed because %s', async (_label, getMessageState) => {
    const deleted: string[] = []
    const outcome = await deliverViaHub({
      sendDraft: async () => {
        throw new GraphApiError('Microsoft Graph POST /me/messages/draft-1/send timed out', 599, 'request timed out')
      },
      getMessageState,
      deleteMessage: async (_auth, id) => {
        deleted.push(id)
      },
    })
    expect(outcome.result).toBeNull()
    expect(outcome.classification).toMatchObject({ transient: false })
    expect(outcome.classification?.message).toMatch(/timed out/)
    expect(outcome.requiresReauth).toBe(false)
    expect(deleted).toHaveLength(0)
  })

  it('fails without a hub retry when an ambiguous send was throttled', async () => {
    const outcome = await deliverViaHub({
      sendDraft: async () => {
        throw new GraphApiError('Too Many Requests', 429, 'TooManyRequests', { code: 'TooManyRequests' })
      },
      getMessageState: async () => {
        throw new GraphApiError('boom', 503, 'unavailable')
      },
    })
    expect(outcome.classification).toMatchObject({ transient: false })
  })

  it('throws the transient error when draft creation fails temporarily', async () => {
    await expect(
      send({
        createDraftFromMime: async () => {
          throw new GraphApiError('internal', 500, 'ErrorInternalServerError', { code: 'ErrorInternalServerError' })
        },
      }),
    ).rejects.toMatchObject({ status: 500, transient: true })
  })

  it('fails a permanent draft-creation error without a hub retry', async () => {
    const outcome = await deliverViaHub({
      createDraftFromMime: async () => {
        throw new GraphApiError('too big', 413, 'ErrorMessageSizeExceeded', { code: 'ErrorMessageSizeExceeded' })
      },
    })
    expect(outcome.classification).toMatchObject({ transient: false, status: 413 })
    expect(outcome.classification?.message).toContain('ErrorMessageSizeExceeded')
  })

  it('cleans up the orphan draft after a permanent send failure', async () => {
    const deleted: string[] = []
    const outcome = await deliverViaHub({
      sendDraft: async () => {
        throw new GraphApiError('denied', 403, 'ErrorSendAsDenied', { code: 'ErrorSendAsDenied' })
      },
      deleteMessage: async (_auth, id) => {
        deleted.push(id)
      },
    })
    expect(outcome.classification).toMatchObject({ transient: false, status: 403 })
    expect(outcome.classification?.message).toContain('ErrorSendAsDenied')
    expect(deleted).toEqual(['draft-1'])
  })

  it('reports requires_reauth (translated by the hub) when the channel has no mailbox address', async () => {
    setGraphMailClient(emptyGraph())
    const result = await getMs365ChannelAdapter().sendMessage({
      content: { text: 'x' },
      credentials: { accessToken: 'a' },
      scope,
      metadata: { to: ['bob@example.com'] },
    })
    expect(result.status).toBe('failed')
    expect(result.error).toBe('requires_reauth')
    expect(loggerWarn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ code: 'ms365.missing_mailbox_identity' }))
  })
})

describe('Ms365ChannelAdapter.deleteMessage', () => {
  it('looks the Graph id up by bracketed internetMessageId and moves it to Deleted Items', async () => {
    const lookups: string[] = []
    const moves: Array<{ id: string; destination: string }> = []
    setGraphMailClient({
      ...emptyGraph(),
      findMessageIdByInternetMessageId: async (_auth, internetMessageId) => {
        lookups.push(internetMessageId)
        return 'graph-42'
      },
      moveMessage: async (_auth, id, destination) => {
        moves.push({ id, destination })
      },
    })
    await getMs365ChannelAdapter().deleteMessage!({ externalMessageId: 'msg-42@example.com', conversationId: 'c', credentials: userCredentials, scope })
    expect(lookups).toEqual(['<msg-42@example.com>'])
    expect(moves).toEqual([{ id: 'graph-42', destination: 'deleteditems' }])
  })

  it('moves a message stored under the ms365:<graphId>@<account> fallback id without a lookup', async () => {
    const lookups: string[] = []
    const moves: Array<{ id: string; destination: string }> = []
    setGraphMailClient({
      ...emptyGraph(),
      findMessageIdByInternetMessageId: async (_auth, internetMessageId) => {
        lookups.push(internetMessageId)
        return null
      },
      moveMessage: async (_auth, id, destination) => {
        moves.push({ id, destination })
      },
    })
    await getMs365ChannelAdapter().deleteMessage!({ externalMessageId: 'ms365:AAMkAGI2@alice@contoso.com', conversationId: 'c', credentials: userCredentials, scope })
    expect(lookups).toEqual([])
    expect(moves).toEqual([{ id: 'AAMkAGI2', destination: 'deleteditems' }])
    expect(parseFallbackGraphId('<ms365:AAMkAGI2@alice@contoso.com>')).toBe('AAMkAGI2')
    expect(parseFallbackGraphId('msg-42@example.com')).toBeNull()
    expect(parseFallbackGraphId('ms365:')).toBeNull()
  })

  it('is a no-op when the message is already gone', async () => {
    const moves: string[] = []
    setGraphMailClient({
      ...emptyGraph(),
      findMessageIdByInternetMessageId: async () => null,
      moveMessage: async (_auth, id) => {
        moves.push(id)
      },
    })
    await getMs365ChannelAdapter().deleteMessage!({ externalMessageId: 'x', conversationId: 'c', credentials: userCredentials, scope })
    expect(moves).toHaveLength(0)
  })
})

describe('Ms365ChannelAdapter.resolveContact + normalizeInbound', () => {
  it('passes email senders through as contact hints', async () => {
    const hint = await getMs365ChannelAdapter().resolveContact!({ senderIdentifier: 'bob@example.com', senderDisplayName: 'Bob', credentials: userCredentials, scope })
    expect(hint).toEqual({ email: 'bob@example.com', displayName: 'Bob' })
  })

  it('normalizes a raw MIME payload handed back by the hub', async () => {
    const normalized = await getMs365ChannelAdapter().normalizeInbound({
      raw: { rawBase64: buildRawMime('abc@example.com').toString('base64'), graphMessageId: 'g1', accountIdentifier: 'alice@contoso.com' },
    })
    expect(normalized.externalMessageId).toBe('abc@example.com')
    expect(normalized.channelMetadata).toMatchObject({ graphMessageId: 'g1' })
  })
})

describe('Ms365ChannelAdapter page byte budget', () => {
  const largeBody = 'x'.repeat(1000)

  beforeEach(() => {
    process.env.OM_CHANNEL_MS365_MAX_PAGE_BYTES = '1500'
  })

  afterEach(() => {
    delete process.env.OM_CHANNEL_MS365_MAX_PAGE_BYTES
  })

  function fetchHistory(channelState: Record<string, unknown> | undefined) {
    return getMs365ChannelAdapter().fetchHistory!({ conversationId: 'inbox', credentials: userCredentials, scope, channelState })
  }

  it('AC-1: a delta page stops at the byte budget and the next call resumes after the consumed messages', async () => {
    const mimeFetches: string[] = []
    const followed: string[] = []
    setGraphMailClient({
      ...emptyGraph(),
      continueDelta: async (_auth, link) => {
        followed.push(link)
        return {
          value: [
            { id: 'a', receivedDateTime: '2026-09-04T10:01:00Z' },
            { id: 'b', receivedDateTime: '2026-09-04T10:04:00Z' },
            { id: 'c', receivedDateTime: '2026-09-04T10:02:00Z' },
            { id: 'd', receivedDateTime: '2026-09-04T10:03:00Z' },
          ],
          deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=advanced',
        }
      },
      getMessageMime: async (_auth, id) => {
        mimeFetches.push(id)
        return buildRawMime(`${id}@example.com`, largeBody)
      },
    })
    const first = await fetchHistory({
      deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=current',
      receivedWatermark: '2026-09-04T10:00:00.000Z',
    })
    expect(first.messages.map((m) => m.externalMessageId)).toEqual(['a@example.com', 'b@example.com'])
    expect(first.hasMore).toBe(true)
    const pinned = decodeCursor(first.nextCursor)
    expect(pinned.deltaLink).toContain('$deltatoken=current')
    expect(pinned.receivedWatermark).toBe('2026-09-04T10:00:00.000Z')

    const second = await fetchHistory(pinned)
    expect(second.messages.map((m) => m.externalMessageId)).toEqual(['c@example.com', 'd@example.com'])
    expect(second.hasMore).toBe(false)
    const finalState = decodeCursor(second.nextCursor)
    expect(finalState.deltaLink).toContain('$deltatoken=advanced')
    expect(finalState.receivedWatermark).toBe('2026-09-04T10:04:00.000Z')
    expect(finalState.pageConsumedIds).toBeUndefined()
    expect(followed).toEqual([
      'https://graph.microsoft.com/v1.0/delta?$deltatoken=current',
      'https://graph.microsoft.com/v1.0/delta?$deltatoken=current',
    ])
    expect(mimeFetches).toEqual(['a', 'b', 'c', 'd'])
  })

  it('AC-2: a bootstrap delta page stopped at the byte budget resumes after the consumed messages', async () => {
    const mimeFetches: string[] = []
    const recent = new Date(Date.now() - 30_000).toISOString()
    setGraphMailClient({
      ...emptyGraph(),
      startInboxDelta: async () => ({
        value: [
          { id: 'a', receivedDateTime: recent },
          { id: 'b', receivedDateTime: recent },
          { id: 'c', receivedDateTime: recent },
        ],
        nextLink: 'https://graph.microsoft.com/v1.0/next?page=2',
      }),
      getMessageMime: async (_auth, id) => {
        mimeFetches.push(id)
        return buildRawMime(`${id}@example.com`, largeBody)
      },
    })
    const first = await fetchHistory({})
    expect(first.messages.map((m) => m.externalMessageId)).toEqual(['a@example.com', 'b@example.com'])
    expect(first.hasMore).toBe(true)
    const second = await fetchHistory(decodeCursor(first.nextCursor))
    expect(second.messages.map((m) => m.externalMessageId)).toEqual(['c@example.com'])
    expect(decodeCursor(second.nextCursor).nextLink).toContain('page=2')
    expect(mimeFetches).toEqual(['a', 'b', 'c'])
  })

  it('AC-3: an import list page stops at the byte budget and the next call resumes after the consumed messages', async () => {
    const mimeFetches: string[] = []
    setGraphMailClient({
      ...emptyGraph(),
      listInboxMessages: async () => ({ value: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }),
      getMessageMime: async (_auth, id) => {
        mimeFetches.push(id)
        return buildRawMime(`${id}@example.com`, largeBody)
      },
    })
    const adapter = getMs365ChannelAdapter()
    const first = await adapter.importHistory!({ credentials: userCredentials, scope, sinceDays: 7, maxMessages: 10 })
    expect(first.messages.map((m) => m.externalMessageId)).toEqual(['a@example.com', 'b@example.com'])
    expect(first.hasMore).toBe(true)
    const second = await adapter.importHistory!({ credentials: userCredentials, scope, sinceDays: 7, maxMessages: 10, cursor: first.nextCursor })
    expect(second.messages.map((m) => m.externalMessageId)).toEqual(['c@example.com'])
    expect(second.hasMore).toBe(false)
    expect(mimeFetches).toEqual(['a', 'b', 'c'])
  })
})

function buildPoisonMs365Mime(partCount = 1100): Buffer {
  const lines: string[] = [
    'Message-ID: <poison-ms365-14650@example.com>',
    'From: attacker@example.com',
    'To: alice@contoso.com',
    'Subject: Poison parts',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="b"',
    '',
  ]
  for (let index = 0; index < partCount; index += 1) {
    lines.push('--b', 'Content-Type: image/png', `Content-ID: <i${index}@example.com>`, '', 'x')
  }
  lines.push('--b--', '')
  return Buffer.from(lines.join('\r\n'), 'utf-8')
}

describe('Ms365ChannelAdapter permanent MIME parse failure recovery (#14650)', () => {
  afterEach(() => {
    delete process.env.OM_CHANNEL_MIME_PARSE_TIMEOUT_MS
  })

  it('skips a hanging 1,100 image/png email in fetchHistory, returns subsequent normal mail, and advances deltaLink', async () => {
    process.env.OM_CHANNEL_MIME_PARSE_TIMEOUT_MS = '250'
    const poison = buildPoisonMs365Mime()
    const normal = buildRawMime('normal-ms365@example.com', 'Normal MS365 body')
    setGraphMailClient({
      ...emptyGraph(),
      continueDelta: async () => ({
        value: [
          { id: 'ms-poison', receivedDateTime: '2026-09-04T10:01:00.000Z' },
          { id: 'ms-good', receivedDateTime: '2026-09-04T10:02:00.000Z' },
        ],
        deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=advanced',
      }),
      getMessageMime: async (_auth, id) => (id === 'ms-poison' ? poison : normal),
    })

    const page = await getMs365ChannelAdapter().fetchHistory!({
      conversationId: 'alice@contoso.com',
      credentials: userCredentials,
      channelState: {
        deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=current',
        deltaFloor: '2026-09-04T10:00:00.000Z',
        receivedWatermark: '2026-09-04T10:00:00.000Z',
      },
      scope,
    })

    expect(page.messages.map((m) => m.externalMessageId)).toEqual(['normal-ms365@example.com'])
    expect(page.failedMessages).toHaveLength(1)
    expect(page.failedMessages![0]).toMatchObject({
      externalMessageId: 'ms365:ms-poison@alice@contoso.com',
      externalUid: 'ms-poison',
      errorClass: 'MimeParseError',
    })
    expect(page.hasMore).toBe(false)
    expect(decodeCursor(page.nextCursor).deltaLink).toContain('$deltatoken=advanced')
  })

  it('skips a hanging email during importHistory and returns normal mail plus failedMessages', async () => {
    process.env.OM_CHANNEL_MIME_PARSE_TIMEOUT_MS = '250'
    const poison = buildPoisonMs365Mime()
    const normal = buildRawMime('normal-ms365-import@example.com', 'Normal MS365 import')
    setGraphMailClient({
      ...emptyGraph(),
      listInboxMessages: async () => ({
        value: [
          { id: 'ms-poison', receivedDateTime: '2026-09-04T10:01:00.000Z' },
          { id: 'ms-good', receivedDateTime: '2026-09-04T10:02:00.000Z' },
        ],
      }),
      getMessageMime: async (_auth, id) => (id === 'ms-poison' ? poison : normal),
    })

    const page = await getMs365ChannelAdapter().importHistory!({
      credentials: userCredentials,
      scope,
      sinceDays: 7,
      maxMessages: 10,
    })

    expect(page.messages.map((m) => m.externalMessageId)).toEqual(['normal-ms365-import@example.com'])
    expect(page.failedMessages).toHaveLength(1)
    expect(page.failedMessages![0].externalUid).toBe('ms-poison')
    expect(page.hasMore).toBe(false)
  })

  it('persists pageConsumedIds on hardFailed so a poison email is not re-parsed on the retry tick', async () => {
    process.env.OM_CHANNEL_MIME_PARSE_TIMEOUT_MS = '250'
    const poison = buildPoisonMs365Mime()
    const normal = buildRawMime('after-503@example.com', 'Recovered body')
    let transient = true
    const fetchedIds: string[] = []
    setGraphMailClient({
      ...emptyGraph(),
      continueDelta: async () => ({
        value: [
          { id: 'ms-poison', receivedDateTime: '2026-09-04T10:01:00.000Z' },
          { id: 'ms-flaky', receivedDateTime: '2026-09-04T10:02:00.000Z' },
        ],
        deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=advanced',
      }),
      getMessageMime: async (_auth, id) => {
        fetchedIds.push(id)
        if (id === 'ms-poison') return poison
        if (transient) {
          transient = false
          throw new GraphApiError('unavailable', 503, 'unavailable')
        }
        return normal
      },
    })

    const initialState = {
      deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=current',
      deltaFloor: '2026-09-04T10:00:00.000Z',
      receivedWatermark: '2026-09-04T10:00:00.000Z',
    }
    const first = await getMs365ChannelAdapter().fetchHistory!({
      conversationId: 'alice@contoso.com',
      credentials: userCredentials,
      channelState: initialState,
      scope,
    })
    expect(first.failedMessages).toHaveLength(1)
    expect(first.hasMore).toBe(false)
    const pinnedState = decodeCursor(first.nextCursor)
    expect(pinnedState.pageConsumedIds).toEqual(['ms-poison'])

    const second = await getMs365ChannelAdapter().fetchHistory!({
      conversationId: 'alice@contoso.com',
      credentials: userCredentials,
      channelState: pinnedState,
      scope,
    })
    expect(second.messages.map((m) => m.externalMessageId)).toEqual(['after-503@example.com'])
    expect(second.failedMessages).toBeUndefined()
    expect(fetchedIds).toEqual(['ms-poison', 'ms-flaky', 'ms-flaky'])
  })

  it('yields mid-page in fetchHistory when page parse budget expires and resumes without re-fetching consumed messages', async () => {
    process.env.OM_CHANNEL_PAGE_PARSE_BUDGET_MS = '10'
    let now = 1_000_000
    let tick = 0
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => {
      tick += 1
      return tick >= 2 ? now + 25 : now
    })
    const fetchedIds: string[] = []
    try {
      setGraphMailClient({
        ...emptyGraph(),
        continueDelta: async () => ({
          value: [
            { id: 'ms-1', receivedDateTime: '2026-09-04T10:01:00.000Z' },
            { id: 'ms-2', receivedDateTime: '2026-09-04T10:02:00.000Z' },
          ],
          deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=done',
        }),
        getMessageMime: async (_auth, id) => {
          fetchedIds.push(id)
          return buildRawMime(`${id}@example.com`, `Body ${id}`)
        },
      })

      const first = await getMs365ChannelAdapter().fetchHistory!({
        conversationId: 'alice@contoso.com',
        credentials: userCredentials,
        channelState: {
          deltaLink: 'https://graph.microsoft.com/v1.0/delta?$deltatoken=start',
          deltaFloor: '2026-09-04T10:00:00.000Z',
          receivedWatermark: '2026-09-04T10:00:00.000Z',
        },
        scope,
      })
      expect(first.messages.map((m) => m.externalMessageId)).toEqual(['ms-1@example.com'])
      expect(first.hasMore).toBe(true)
      const firstState = decodeCursor(first.nextCursor)
      expect(firstState.pageConsumedIds).toEqual(['ms-1'])

      now = 2_000_000
      tick = 0
      const second = await getMs365ChannelAdapter().fetchHistory!({
        conversationId: 'alice@contoso.com',
        credentials: userCredentials,
        channelState: firstState,
        scope,
      })
      expect(second.messages.map((m) => m.externalMessageId)).toEqual(['ms-2@example.com'])
      expect(second.hasMore).toBe(false)
      expect(fetchedIds).toEqual(['ms-1', 'ms-2'])
      expect(decodeCursor(second.nextCursor).deltaLink).toContain('$deltatoken=done')
    } finally {
      delete process.env.OM_CHANNEL_PAGE_PARSE_BUDGET_MS
      nowSpy.mockRestore()
    }
  })
})
