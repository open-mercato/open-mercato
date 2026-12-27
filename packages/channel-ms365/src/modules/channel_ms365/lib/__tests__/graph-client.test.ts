import {
  GRAPH_MESSAGE_SELECT,
  GRAPH_MESSAGE_TOO_LARGE_CODE,
  GRAPH_NETWORK_ERROR_CODE,
  GraphApiError,
  escapeODataString,
  getGraphMailClient,
  isResyncRequiredError,
  resolveGraphPageSize,
  setGraphMailClient,
} from '../graph-client'

type FakeResponseInit = {
  status: number
  statusText?: string
  body?: string | Buffer
  /** Rejects `text()` / `arrayBuffer()`: headers arrived, then the body was lost. */
  bodyError?: unknown
  headers?: Record<string, string>
}

type RecordedRequest = { url: URL; method: string; headers: Record<string, string>; body?: string }

function fakeResponse(init: FakeResponseInit): Response {
  const headerMap = new Map(Object.entries(init.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]))
  const body = init.body ?? ''
  return {
    ok: init.status >= 200 && init.status < 300,
    status: init.status,
    statusText: init.statusText ?? '',
    headers: { get: (name: string) => headerMap.get(name.toLowerCase()) ?? null },
    text: async () => {
      if (init.bodyError) throw init.bodyError
      return Buffer.isBuffer(body) ? body.toString('utf-8') : body
    },
    arrayBuffer: async () => {
      if (init.bodyError) throw init.bodyError
      const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf-8')
      return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
    },
  } as unknown as Response
}

type FakeRejection = { reject: unknown }

function installFetch(responses: Array<FakeResponseInit | FakeRejection>): RecordedRequest[] {
  const recorded: RecordedRequest[] = []
  const queue = [...responses]
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    recorded.push({
      url: new URL(String(input)),
      method: init?.method ?? 'GET',
      headers: (init?.headers as Record<string, string>) ?? {},
      body: typeof init?.body === 'string' ? init.body : undefined,
    })
    const next = queue.shift()
    if (!next) throw new Error('no fake response queued')
    if ('reject' in next) throw next.reject
    return fakeResponse(next)
  }) as typeof fetch
  return recorded
}

/** What undici rejects with when the socket drops or DNS fails: the real cause sits on `.cause`. */
function nativeFetchFailure(code: string): TypeError {
  return new TypeError('fetch failed', { cause: Object.assign(new Error(`connect ${code} graph.microsoft.com`), { code }) })
}

/** What undici rejects a body read with when the socket drops after the headers arrived. */
function terminatedBody(code = 'UND_ERR_SOCKET'): TypeError {
  return new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code }) })
}

const originalFetch = globalThis.fetch
const auth = { accessToken: 'token' }

afterEach(() => {
  globalThis.fetch = originalFetch
  setGraphMailClient(null)
  delete process.env.OM_CHANNEL_MS365_DELTA_PAGE_SIZE
  delete process.env.OM_CHANNEL_MS365_MAX_MIME_BYTES
})

describe('GraphMailClient MIME size cap', () => {
  it('rejects a $value download whose Content-Length exceeds the cap without buffering it', async () => {
    process.env.OM_CHANNEL_MS365_MAX_MIME_BYTES = '16'
    installFetch([{ status: 200, body: 'x'.repeat(32), headers: { 'Content-Length': '32' } }])
    await expect(getGraphMailClient().getMessageMime(auth, 'm1')).rejects.toMatchObject({
      status: 413,
      code: GRAPH_MESSAGE_TOO_LARGE_CODE,
      transient: false,
    })
  })

  it('rejects a $value download that turns out larger than the cap when no Content-Length was sent', async () => {
    process.env.OM_CHANNEL_MS365_MAX_MIME_BYTES = '16'
    installFetch([{ status: 200, body: 'x'.repeat(32) }])
    await expect(getGraphMailClient().getMessageMime(auth, 'm1')).rejects.toMatchObject({ code: GRAPH_MESSAGE_TOO_LARGE_CODE })
  })

  it('returns the bytes when they fit under the cap', async () => {
    process.env.OM_CHANNEL_MS365_MAX_MIME_BYTES = '64'
    installFetch([{ status: 200, body: 'small', headers: { 'Content-Length': '5' } }])
    expect((await getGraphMailClient().getMessageMime(auth, 'm1')).toString('utf-8')).toBe('small')
  })
})

describe('helpers', () => {
  it('escapes OData string literals', () => {
    expect(escapeODataString("o'brien@example.com")).toBe("o''brien@example.com")
  })

  it('clamps the page size to 1..200 and honours the env default', () => {
    expect(resolveGraphPageSize()).toBe(50)
    expect(resolveGraphPageSize(5000)).toBe(200)
    expect(resolveGraphPageSize(0)).toBe(1)
    process.env.OM_CHANNEL_MS365_DELTA_PAGE_SIZE = '25'
    expect(resolveGraphPageSize()).toBe(25)
  })

  it('classifies resync errors by status or Graph code', () => {
    expect(isResyncRequiredError(new GraphApiError('gone', 410, 'gone'))).toBe(true)
    expect(isResyncRequiredError(new GraphApiError('bad', 400, 'bad', { code: 'SyncStateNotFound' }))).toBe(true)
    expect(isResyncRequiredError(new GraphApiError('bad', 400, 'bad', { code: 'InvalidRequest' }))).toBe(false)
    expect(isResyncRequiredError(new Error('gone'))).toBe(false)
  })

  it('marks 429/5xx/timeouts transient and everything else permanent', () => {
    expect(new GraphApiError('x', 429, 'x').transient).toBe(true)
    expect(new GraphApiError('x', 503, 'x').transient).toBe(true)
    expect(new GraphApiError('x', 599, 'x').transient).toBe(true)
    expect(new GraphApiError('x', 403, 'x').transient).toBe(false)
    expect(new GraphApiError('x', 401, 'x').transient).toBe(false)
  })
})

describe('FetchGraphMailClient', () => {
  it('starts an Inbox delta with the projection, filter, immutable ids and page size', async () => {
    const recorded = installFetch([
      {
        status: 200,
        body: JSON.stringify({
          value: [{ id: 'm1', receivedDateTime: '2026-09-04T10:00:00Z' }],
          '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=abc',
        }),
      },
    ])
    const page = await getGraphMailClient().startInboxDelta(auth, { receivedSince: new Date('2026-09-04T09:58:00.000Z'), pageSize: 20 })
    const request = recorded[0]
    expect(request.url.pathname).toBe('/v1.0/me/mailFolders/inbox/messages/delta')
    expect(request.url.searchParams.get('$select')).toBe(GRAPH_MESSAGE_SELECT)
    expect(request.url.searchParams.get('$filter')).toBe('receivedDateTime ge 2026-09-04T09:58:00.000Z')
    expect(request.headers.Authorization).toBe('Bearer token')
    expect(request.headers.Prefer).toBe('IdType="ImmutableId", odata.maxpagesize=20')
    expect(page.value).toHaveLength(1)
    expect(page.deltaLink).toContain('$deltatoken=abc')
    expect(page.nextLink).toBeUndefined()
  })

  it('refuses to follow a delta link that leaves the Graph origin', async () => {
    installFetch([])
    await expect(getGraphMailClient().continueDelta(auth, 'https://evil.example.com/v1.0/delta?x=1')).rejects.toMatchObject({
      name: 'GraphApiError',
      status: 400,
    })
  })

  it('follows a same-origin next link verbatim', async () => {
    const recorded = installFetch([{ status: 200, body: JSON.stringify({ value: [], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/x?$skiptoken=2' }) }])
    const page = await getGraphMailClient().continueDelta(auth, 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=1')
    expect(recorded[0].url.toString()).toBe('https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=1')
    expect(page.nextLink).toContain('$skiptoken=2')
  })

  it('returns raw MIME bytes for $value', async () => {
    const mime = Buffer.from('From: a@b.c\r\n\r\nhello', 'utf-8')
    const recorded = installFetch([{ status: 200, body: mime }])
    const result = await getGraphMailClient().getMessageMime(auth, 'AAMk=')
    expect(recorded[0].url.pathname).toBe('/v1.0/me/messages/AAMk%3D/$value')
    expect(result.equals(mime)).toBe(true)
  })

  it('creates a draft from base64 MIME with a text/plain body and sends it', async () => {
    const mime = Buffer.from('Subject: hi\r\n\r\nbody', 'utf-8')
    const recorded = installFetch([
      { status: 201, body: JSON.stringify({ id: 'draft-1', internetMessageId: '<abc@contoso.com>', conversationId: 'conv-1' }) },
      { status: 202 },
    ])
    const client = getGraphMailClient()
    const draft = await client.createDraftFromMime(auth, mime)
    await client.sendDraft(auth, draft.id)
    expect(recorded[0].method).toBe('POST')
    expect(recorded[0].url.pathname).toBe('/v1.0/me/messages')
    expect(recorded[0].headers['Content-Type']).toBe('text/plain')
    expect(recorded[0].body).toBe(mime.toString('base64'))
    expect(draft.internetMessageId).toBe('<abc@contoso.com>')
    expect(recorded[1].method).toBe('POST')
    expect(recorded[1].url.pathname).toBe('/v1.0/me/messages/draft-1/send')
  })

  it('looks a message up by internetMessageId with an escaped literal', async () => {
    const recorded = installFetch([{ status: 200, body: JSON.stringify({ value: [{ id: 'found' }] }) }, { status: 200, body: JSON.stringify({ value: [] }) }])
    const client = getGraphMailClient()
    expect(await client.findMessageIdByInternetMessageId(auth, "<o'brien@x.com>")).toBe('found')
    expect(recorded[0].url.searchParams.get('$filter')).toBe("internetMessageId eq '<o''brien@x.com>'")
    expect(await client.findMessageIdByInternetMessageId(auth, '<none@x.com>')).toBeNull()
  })

  it('moves and deletes messages', async () => {
    const recorded = installFetch([{ status: 201, body: JSON.stringify({ id: 'moved' }) }, { status: 204 }])
    const client = getGraphMailClient()
    await client.moveMessage(auth, 'm1', 'deleteditems')
    await client.deleteMessage(auth, 'd1')
    expect(recorded[0].url.pathname).toBe('/v1.0/me/messages/m1/move')
    expect(JSON.parse(recorded[0].body ?? '{}')).toEqual({ destinationId: 'deleteditems' })
    expect(recorded[1].method).toBe('DELETE')
    expect(recorded[1].url.pathname).toBe('/v1.0/me/messages/d1')
  })

  it('surfaces Graph error codes and never retries permanent failures', async () => {
    const recorded = installFetch([
      { status: 403, body: JSON.stringify({ error: { code: 'ErrorAccessDenied', message: 'Access is denied.' } }) },
    ])
    await expect(getGraphMailClient().startInboxDelta(auth, {})).rejects.toMatchObject({
      name: 'GraphApiError',
      status: 403,
      code: 'ErrorAccessDenied',
      detail: 'Access is denied.',
      transient: false,
    })
    expect(recorded).toHaveLength(1)
  })

  it.each([60, 300])('preserves the provider deadline on a throttled POST (%i seconds)', async (seconds) => {
    const now = Date.parse('2026-09-04T10:00:00Z')
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const recorded = installFetch([{ status: 429, body: '', headers: { 'Retry-After': String(seconds) } }])
      await expect(getGraphMailClient().createDraftFromMime(auth, Buffer.from('mail'))).rejects.toMatchObject({
        status: 429,
        transient: true,
        retryAfterMs: seconds * 1000,
        retryAt: new Date(now + seconds * 1000),
      })
      expect(recorded).toHaveLength(1)
    } finally {
      clock.mockRestore()
    }
  })

  it('retries a 429 honouring Retry-After and then succeeds', async () => {
    const recorded = installFetch([
      { status: 429, body: JSON.stringify({ error: { code: 'TooManyRequests', message: 'slow down' } }), headers: { 'Retry-After': '0' } },
      { status: 200, body: JSON.stringify({ value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/d?$deltatoken=1' }) },
    ])
    const page = await getGraphMailClient().startInboxDelta(auth, {})
    expect(recorded).toHaveLength(2)
    expect(page.deltaLink).toContain('$deltatoken=1')
  })

  it('retries a GET after a native connection reset and then succeeds', async () => {
    const recorded = installFetch([
      { reject: nativeFetchFailure('ECONNRESET') },
      { status: 200, body: JSON.stringify({ value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/d?$deltatoken=2' }) },
    ])
    const page = await getGraphMailClient().startInboxDelta(auth, {})
    expect(recorded).toHaveLength(2)
    expect(page.deltaLink).toContain('$deltatoken=2')
  })

  it('maps a native transport failure on a POST to one transient GraphApiError, never retried', async () => {
    const recorded = installFetch([
      { reject: nativeFetchFailure('ENOTFOUND') },
      { status: 201, body: JSON.stringify({ id: 'never-reached' }) },
    ])
    let caught: unknown
    try {
      await getGraphMailClient().createDraftFromMime(auth, Buffer.from('Subject: x\r\n\r\nbody'))
    } catch (error) {
      caught = error
    }
    expect(recorded).toHaveLength(1)
    expect(caught).toBeInstanceOf(GraphApiError)
    expect(caught).toMatchObject({ status: 599, transient: true, code: GRAPH_NETWORK_ERROR_CODE, detail: 'ENOTFOUND' })
  })

  it('classifies an undici "fetch failed" without a known cause code as transient', async () => {
    installFetch([{ reject: new TypeError('fetch failed') }])
    await expect(getGraphMailClient().createDraftFromMime(auth, Buffer.from('Subject: x\r\n\r\nbody'))).rejects.toMatchObject({
      status: 599,
      transient: true,
      code: GRAPH_NETWORK_ERROR_CODE,
    })
  })

  it('rethrows a programming TypeError unchanged', async () => {
    const programmingError = new TypeError('Headers.append: "bad\nvalue" is an invalid header value.')
    installFetch([{ reject: programmingError }])
    await expect(getGraphMailClient().createDraftFromMime(auth, Buffer.from('Subject: x\r\n\r\nbody'))).rejects.toBe(programmingError)
  })

  it('retries a GET whose response body was lost and then succeeds', async () => {
    const recorded = installFetch([
      { status: 200, bodyError: terminatedBody() },
      { status: 200, body: JSON.stringify({ value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/d?$deltatoken=3' }) },
    ])
    const page = await getGraphMailClient().startInboxDelta(auth, {})
    expect(recorded).toHaveLength(2)
    expect(page.deltaLink).toContain('$deltatoken=3')
  })

  it('retries a $value download whose body was lost and then returns the bytes', async () => {
    const recorded = installFetch([
      { status: 200, bodyError: terminatedBody('UND_ERR_BODY_TIMEOUT') },
      { status: 200, body: 'Subject: x\r\n\r\nbody' },
    ])
    const bytes = await getGraphMailClient().getMessageMime(auth, 'm1')
    expect(recorded).toHaveLength(2)
    expect(bytes.toString('utf-8')).toContain('Subject: x')
  })

  it('maps a lost response body on a POST to one transient GraphApiError, never retried', async () => {
    const recorded = installFetch([
      { status: 201, bodyError: terminatedBody() },
      { status: 201, body: JSON.stringify({ id: 'never-reached' }) },
    ])
    await expect(getGraphMailClient().createDraftFromMime(auth, Buffer.from('Subject: x\r\n\r\nbody'))).rejects.toMatchObject({
      status: 599,
      transient: true,
      code: GRAPH_NETWORK_ERROR_CODE,
      detail: 'UND_ERR_SOCKET',
    })
    expect(recorded).toHaveLength(1)
  })

  it('classifies an undici "terminated" without a cause code as transient', async () => {
    installFetch([{ status: 201, bodyError: new TypeError('terminated') }])
    await expect(getGraphMailClient().createDraftFromMime(auth, Buffer.from('Subject: x\r\n\r\nbody'))).rejects.toMatchObject({
      status: 599,
      transient: true,
    })
  })

  it('retries a 429 whose error body was lost, keeping its Retry-After', async () => {
    const recorded = installFetch([
      { status: 429, headers: { 'retry-after': '0' }, bodyError: terminatedBody() },
      { status: 200, body: JSON.stringify({ value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/d?$deltatoken=5' }) },
    ])
    const page = await getGraphMailClient().startInboxDelta(auth, {})
    expect(recorded).toHaveLength(2)
    expect(page.deltaLink).toContain('$deltatoken=5')
  })

  it.each([401, 403, 404, 410])('keeps the real status when the body of a %i error response is lost', async (status) => {
    const recorded = installFetch([{ status, statusText: 'Denied', bodyError: terminatedBody() }])
    await expect(getGraphMailClient().startInboxDelta(auth, {})).rejects.toMatchObject({ status, transient: false })
    expect(recorded).toHaveLength(1)
  })

  it('treats a 2xx without a used body as success and never reads that body', async () => {
    const recorded = installFetch([
      { status: 202, bodyError: terminatedBody() },
      { status: 201, bodyError: terminatedBody() },
    ])
    await expect(getGraphMailClient().sendDraft(auth, 'draft-1')).resolves.toBeUndefined()
    await expect(getGraphMailClient().moveMessage(auth, 'm1', 'deleteditems')).resolves.toBeUndefined()
    expect(recorded).toHaveLength(2)
  })

  it('maps a 2xx with a malformed JSON body to a transient error', async () => {
    const recorded = installFetch([{ status: 201, body: '<html>gateway</html>' }])
    await expect(getGraphMailClient().createDraftFromMime(auth, Buffer.from('Subject: x\r\n\r\nbody'))).rejects.toMatchObject({
      status: 502,
      transient: true,
    })
    expect(recorded).toHaveLength(1)
  })

  it('maps a 2xx with an empty JSON body to a transient error instead of an empty page', async () => {
    installFetch([{ status: 200 }, { status: 200 }, { status: 200 }, { status: 200 }])
    await expect(
      getGraphMailClient().continueList(auth, 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skip=50'),
    ).rejects.toMatchObject({ status: 502, transient: true })
  })

  it('retries a GET whose 2xx body is malformed JSON', async () => {
    const recorded = installFetch([
      { status: 200, body: '{"value": [' },
      { status: 200, body: JSON.stringify({ value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/d?$deltatoken=4' }) },
    ])
    const page = await getGraphMailClient().startInboxDelta(auth, {})
    expect(recorded).toHaveLength(2)
    expect(page.deltaLink).toContain('$deltatoken=4')
  })

  it('rethrows a programming TypeError from a body read unchanged', async () => {
    const programmingError = new TypeError('Body is unusable')
    installFetch([{ status: 200, bodyError: programmingError }])
    await expect(getGraphMailClient().startInboxDelta(auth, {})).rejects.toBe(programmingError)
  })

  it('maps 410 Gone to a resync-required error', async () => {
    installFetch([{ status: 410, body: JSON.stringify({ error: { code: 'syncStateNotFound', message: 'The sync state is not found.' } }) }])
    let caught: unknown
    try {
      await getGraphMailClient().continueDelta(auth, 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=old')
    } catch (error) {
      caught = error
    }
    expect(isResyncRequiredError(caught)).toBe(true)
  })

  it('lists inbox messages with filter, orderby, top and optional count', async () => {
    const recorded = installFetch([{ status: 200, body: JSON.stringify({ value: [], '@odata.count': 7 }) }])
    const page = await getGraphMailClient().listInboxMessages(auth, {
      filter: 'receivedDateTime ge 2026-09-01T00:00:00.000Z',
      top: 10,
      orderBy: 'receivedDateTime desc',
      includeCount: true,
    })
    const url = recorded[0].url
    expect(url.pathname).toBe('/v1.0/me/mailFolders/inbox/messages')
    expect(url.searchParams.get('$filter')).toBe('receivedDateTime ge 2026-09-01T00:00:00.000Z')
    expect(url.searchParams.get('$orderby')).toBe('receivedDateTime desc')
    expect(url.searchParams.get('$top')).toBe('10')
    expect(url.searchParams.get('$count')).toBe('true')
    expect(recorded[0].headers.ConsistencyLevel).toBe('eventual')
    expect(recorded[0].headers.Prefer).toBe('IdType="ImmutableId"')
    expect(page.count).toBe(7)
  })

  it('never retries a POST, even on a transient status', async () => {
    const recorded = installFetch([
      { status: 503, body: JSON.stringify({ error: { code: 'ServiceUnavailable', message: 'try later' } }) },
      { status: 201, body: JSON.stringify({ id: 'never-reached' }) },
    ])
    await expect(getGraphMailClient().createDraftFromMime(auth, Buffer.from('Subject: x\r\n\r\nbody'))).rejects.toMatchObject({
      status: 503,
      transient: true,
    })
    expect(recorded).toHaveLength(1)
  })

  it('reads a message state and maps 404 to null', async () => {
    const recorded = installFetch([
      { status: 200, body: JSON.stringify({ id: 'm1', isDraft: false, sentDateTime: '2026-09-04T20:00:00Z' }) },
      { status: 404, body: JSON.stringify({ error: { code: 'ErrorItemNotFound', message: 'gone' } }) },
    ])
    const client = getGraphMailClient()
    expect(await client.getMessageState(auth, 'm1')).toMatchObject({ id: 'm1', isDraft: false })
    expect(recorded[0].url.searchParams.get('$select')).toBe('id,isDraft,sentDateTime')
    expect(await client.getMessageState(auth, 'm2')).toBeNull()
  })
})
