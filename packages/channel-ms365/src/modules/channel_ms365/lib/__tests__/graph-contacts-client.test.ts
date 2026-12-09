import {
  GRAPH_CONTACT_SELECT,
  GraphContactsScopeMissingError,
  createInMemoryGraphContactsClient,
  getGraphContactsClient,
  graphContactSchema,
  isGraphContactsScopeMissingError,
  setGraphContactsClient,
  type GraphContactsClient,
} from '../graph-contacts-client'
import { GRAPH_REQUEST_RETRY_PROFILE, GRAPH_WORKER_RETRY_PROFILE, GraphApiError, graphRequest } from '../graph-request'

type FakeResponseInit = { status: number; body?: string; headers?: Record<string, string> }
type RecordedRequest = { url: URL; method: string; headers: Record<string, string> }

function fakeResponse(init: FakeResponseInit): Response {
  const headerMap = new Map(Object.entries(init.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]))
  return {
    ok: init.status >= 200 && init.status < 300,
    status: init.status,
    statusText: '',
    headers: { get: (name: string) => headerMap.get(name.toLowerCase()) ?? null },
    text: async () => init.body ?? '',
  } as unknown as Response
}

function installFetch(responses: FakeResponseInit[]): RecordedRequest[] {
  const recorded: RecordedRequest[] = []
  const queue = [...responses]
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    recorded.push({
      url: new URL(String(input)),
      method: init?.method ?? 'GET',
      headers: (init?.headers as Record<string, string>) ?? {},
    })
    const next = queue.shift()
    if (!next) throw new Error('no fake response queued')
    return fakeResponse(next)
  }) as typeof fetch
  return recorded
}

const originalFetch = globalThis.fetch
const credentials = { accessToken: 'token' }

const graphContact = {
  id: 'AAMk-1',
  displayName: 'Jan Kowalski',
  givenName: 'Jan',
  surname: 'Kowalski',
  emailAddresses: [{ address: 'jan@acme.com', name: 'Jan' }, { name: 'no address' }],
  companyName: 'Acme',
  jobTitle: 'CTO',
  department: null,
  mobilePhone: '+48 600 100 200',
  businessPhones: ['+48 22 100 20 30'],
  categories: ['Customers'],
  parentFolderId: 'folder-1',
  homeAddress: { street: 'never kept' },
  birthday: '1980-01-01',
}

function listBody(values: unknown[], nextLink?: string): string {
  return JSON.stringify({ value: values, ...(nextLink ? { '@odata.nextLink': nextLink } : {}) })
}

afterEach(() => {
  globalThis.fetch = originalFetch
  setGraphContactsClient(null)
  delete process.env.OM_ENABLE_TEST_CHANNEL_SEEDING
  delete process.env.OM_CHANNEL_MS365_GRAPH_BASE_URL
})

describe('graphContactSchema', () => {
  it('keeps only the selected fields and tolerates unknown or malformed ones', () => {
    const parsed = graphContactSchema.parse(graphContact)
    expect(parsed).toEqual({
      id: 'AAMk-1',
      displayName: 'Jan Kowalski',
      givenName: 'Jan',
      surname: 'Kowalski',
      emailAddresses: [{ address: 'jan@acme.com', name: 'Jan' }],
      companyName: 'Acme',
      jobTitle: 'CTO',
      department: null,
      mobilePhone: '+48 600 100 200',
      businessPhones: ['+48 22 100 20 30'],
      categories: ['Customers'],
      parentFolderId: 'folder-1',
    })
    expect(graphContactSchema.parse({ id: 'x', businessPhones: [null, 3, ' +1 555 0100 '], emailAddresses: 'nope' })).toMatchObject({
      businessPhones: ['+1 555 0100'],
      emailAddresses: [],
      displayName: null,
    })
  })
})

describe('FetchGraphContactsClient', () => {
  it('lists the default folder with $select, $orderby, $top, immutable ids and no $skip on the first page', async () => {
    const recorded = installFetch([{ status: 200, body: listBody([graphContact, { noId: true }], 'https://graph.microsoft.com/v1.0/me/contacts?$skip=2') }])
    const page = await getGraphContactsClient(credentials).listContacts({ skip: 0, top: 51 })
    expect(recorded).toHaveLength(1)
    const [request] = recorded
    expect(request.method).toBe('GET')
    expect(request.url.origin + request.url.pathname).toBe('https://graph.microsoft.com/v1.0/me/contacts')
    expect(request.url.searchParams.get('$select')).toBe(GRAPH_CONTACT_SELECT)
    expect(GRAPH_CONTACT_SELECT).toBe(
      'id,displayName,givenName,surname,emailAddresses,companyName,jobTitle,department,mobilePhone,businessPhones,categories,parentFolderId',
    )
    expect(request.url.searchParams.get('$orderby')).toBe('displayName')
    expect(request.url.searchParams.get('$top')).toBe('51')
    expect(request.url.searchParams.has('$skip')).toBe(false)
    expect(request.headers.Prefer).toBe('IdType="ImmutableId"')
    expect(request.headers.Authorization).toBe('Bearer token')
    expect(page.contacts.map((contact) => contact.id)).toEqual(['AAMk-1'])
    expect(page.hasMoreFromGraph).toBe(true)
  })

  it('pages with $skip from the raw offset and reads a folder by its encoded id', async () => {
    const recorded = installFetch([{ status: 200, body: listBody([]) }])
    const page = await getGraphContactsClient(credentials).listContacts({ skip: 150, top: 51, folderId: 'a/b=' })
    expect(recorded[0].url.pathname).toBe('/v1.0/me/contactFolders/a%2Fb%3D/contacts')
    expect(recorded[0].url.searchParams.get('$skip')).toBe('150')
    expect(page).toEqual({ contacts: [], hasMoreFromGraph: false })
  })

  it('clamps $top and $skip to safe integers', async () => {
    const recorded = installFetch([{ status: 200, body: listBody([]) }])
    await getGraphContactsClient(credentials).listContacts({ skip: -4.5, top: 5000 })
    expect(recorded[0].url.searchParams.get('$top')).toBe('1000')
    expect(recorded[0].url.searchParams.has('$skip')).toBe(false)
  })

  it('maps a 403 to the typed scope-missing error', async () => {
    installFetch([{ status: 403, body: JSON.stringify({ error: { code: 'ErrorAccessDenied', message: 'Access is denied.' } }) }])
    const error = await getGraphContactsClient(credentials).listContacts({ skip: 0, top: 10 }).catch((err: unknown) => err)
    expect(isGraphContactsScopeMissingError(error)).toBe(true)
    expect(error).toBeInstanceOf(GraphContactsScopeMissingError)
    expect(error).toBeInstanceOf(GraphApiError)
    expect((error as GraphContactsScopeMissingError).reason).toBe('scope_missing')
    expect((error as GraphApiError).transient).toBe(false)
  })

  it('never retries or sleeps on the request path, surfacing Retry-After instead', async () => {
    const recorded = installFetch([
      { status: 429, body: JSON.stringify({ error: { code: 'TooManyRequests' } }), headers: { 'Retry-After': '30' } },
    ])
    const started = Date.now()
    const error = await getGraphContactsClient(credentials).listContacts({ skip: 0, top: 10 }).catch((err: unknown) => err)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(recorded).toHaveLength(1)
    expect(error).toBeInstanceOf(GraphApiError)
    expect((error as GraphApiError).status).toBe(429)
    expect((error as GraphApiError).retryAfterMs).toBe(30_000)
  })

  it('reads one contact with the worker profile, retrying a 429 that honours Retry-After', async () => {
    const recorded = installFetch([
      { status: 429, body: '{}', headers: { 'Retry-After': '0' } },
      { status: 200, body: JSON.stringify(graphContact) },
    ])
    const contact = await getGraphContactsClient(credentials).getContact('AAMk/1')
    expect(recorded).toHaveLength(2)
    expect(recorded[1].url.pathname).toBe('/v1.0/me/contacts/AAMk%2F1')
    expect(recorded[1].url.searchParams.get('$select')).toBe(GRAPH_CONTACT_SELECT)
    expect(contact?.id).toBe('AAMk-1')
  })

  it('maps a missing contact to null', async () => {
    installFetch([{ status: 404, body: JSON.stringify({ error: { code: 'ErrorItemNotFound' } }) }])
    await expect(getGraphContactsClient(credentials).getContact('gone')).resolves.toBeNull()
  })

  it('surfaces a 401 unchanged so the caller can force a token refresh', async () => {
    installFetch([{ status: 401, body: '{}' }])
    const error = await getGraphContactsClient(credentials).getContact('x').catch((err: unknown) => err)
    expect(error).toBeInstanceOf(GraphApiError)
    expect((error as GraphApiError).status).toBe(401)
    expect(isGraphContactsScopeMissingError(error)).toBe(false)
  })

  it('keeps the contact id out of a malformed-response error message', async () => {
    installFetch([{ status: 200, body: 'not json' }])
    const url = new URL('https://graph.microsoft.com/v1.0/me/contacts/AAMk-secret')
    const error = await graphRequest({ accessToken: 't' }, url, { method: 'GET', retry: GRAPH_REQUEST_RETRY_PROFILE })
      .catch((err: unknown) => err)
    expect(error).toBeInstanceOf(GraphApiError)
    expect((error as GraphApiError).message).toContain('/me/contacts/{id}')
    expect((error as GraphApiError).message).not.toContain('AAMk-secret')
  })

  it('keeps the contact id out of the Graph error message', async () => {
    installFetch([{ status: 401, body: '{}' }])
    const error = await getGraphContactsClient(credentials).getContact('AAMk-secret').catch((err: unknown) => err)
    expect((error as GraphApiError).message).toContain('/me/contacts/{id}')
    expect((error as GraphApiError).message).not.toContain('AAMk-secret')
  })

  it('lists contact folders following a same-origin next link and refuses a foreign one', async () => {
    const recorded = installFetch([
      { status: 200, body: listBody([{ id: 'f1', displayName: 'Customers' }], 'https://graph.microsoft.com/v1.0/me/contactFolders?$skip=100') },
      { status: 200, body: listBody([{ id: 'f2', displayName: 'Suppliers', parentFolderId: 'root' }]) },
    ])
    const folders = await getGraphContactsClient(credentials).listContactFolders()
    expect(folders).toEqual([
      { id: 'f1', displayName: 'Customers', parentFolderId: null },
      { id: 'f2', displayName: 'Suppliers', parentFolderId: 'root' },
    ])
    expect(recorded[0].url.searchParams.get('$select')).toBe('id,displayName,parentFolderId')

    installFetch([{ status: 200, body: listBody([], 'https://evil.example.com/me/contactFolders') }])
    await expect(getGraphContactsClient(credentials).listContactFolders()).rejects.toThrow(/outside/)
  })

  it('issues only GET requests', async () => {
    const recorded = installFetch([
      { status: 200, body: listBody([graphContact]) },
      { status: 200, body: JSON.stringify(graphContact) },
      { status: 200, body: listBody([]) },
    ])
    const client = getGraphContactsClient(credentials)
    await client.listContacts({ skip: 0, top: 5 })
    await client.getContact('AAMk-1')
    await client.listContactFolders()
    expect(recorded.map((request) => request.method)).toEqual(['GET', 'GET', 'GET'])
    expect(Object.getOwnPropertyNames(Object.getPrototypeOf(client)).sort()).toEqual(
      ['baseUrl', 'constructor', 'get', 'getContact', 'listContactFolders', 'listContacts'].sort(),
    )
  })
})

describe('graphRequest retry profiles', () => {
  it('the request profile has a short timeout and no retries; the worker profile retries', () => {
    expect(GRAPH_REQUEST_RETRY_PROFILE).toEqual({ maxRetries: 0, timeoutMs: 10_000 })
    expect(GRAPH_WORKER_RETRY_PROFILE.maxRetries).toBeGreaterThan(0)
  })

  it('retries a 503 on the worker profile and gives up immediately on the request profile', async () => {
    const workerCalls = installFetch([
      { status: 503, body: '{}', headers: { 'Retry-After': '0' } },
      { status: 200, body: '{"ok":true}' },
    ])
    const url = new URL('https://graph.microsoft.com/v1.0/me/contacts')
    await expect(graphRequest({ accessToken: 't' }, url, { method: 'GET', retry: GRAPH_WORKER_RETRY_PROFILE })).resolves.toEqual({ ok: true })
    expect(workerCalls).toHaveLength(2)

    const requestCalls = installFetch([{ status: 503, body: '{}', headers: { 'Retry-After': '0' } }])
    await expect(graphRequest({ accessToken: 't' }, url, { method: 'GET', retry: GRAPH_REQUEST_RETRY_PROFILE })).rejects.toMatchObject({
      status: 503,
      transient: true,
    })
    expect(requestCalls).toHaveLength(1)
  })
})

describe('client selection', () => {
  const stub: GraphContactsClient = {
    listContacts: async () => ({ contacts: [], hasMoreFromGraph: false }),
    getContact: async () => null,
    listContactFolders: async () => [],
  }

  it('returns the swapped client when one is set', () => {
    setGraphContactsClient(stub)
    expect(getGraphContactsClient(credentials)).toBe(stub)
  })

  it('serves testContacts in memory only when test seeding is enabled', async () => {
    const withTestContacts = { accessToken: 'fake', testContacts: [graphContact, { ...graphContact, id: 'AAMk-2', parentFolderId: 'folder-2' }] }
    setGraphContactsClient(stub)
    expect(getGraphContactsClient(withTestContacts)).toBe(stub)

    process.env.OM_ENABLE_TEST_CHANNEL_SEEDING = 'true'
    const client = getGraphContactsClient(withTestContacts)
    expect(client).not.toBe(stub)
    const page = await client.listContacts({ skip: 0, top: 1 })
    expect(page.contacts.map((contact) => contact.id)).toEqual(['AAMk-1'])
    expect(page.hasMoreFromGraph).toBe(true)
    expect((await client.listContacts({ skip: 1, top: 1 })).hasMoreFromGraph).toBe(false)
    expect((await client.listContacts({ skip: 0, top: 10, folderId: 'folder-2' })).contacts.map((contact) => contact.id)).toEqual(['AAMk-2'])
    expect((await client.getContact('AAMk-2'))?.id).toBe('AAMk-2')
    expect(await client.getContact('missing')).toBeNull()
    expect(await client.listContactFolders()).toEqual([
      { id: 'folder-1', displayName: 'folder-1', parentFolderId: null },
      { id: 'folder-2', displayName: 'folder-2', parentFolderId: null },
    ])
  })

  it('answers every in-memory call with the seeded testGraphStatus', async () => {
    process.env.OM_ENABLE_TEST_CHANNEL_SEEDING = 'true'
    const unauthorized = getGraphContactsClient({ accessToken: 'fake', testContacts: [graphContact], testGraphStatus: 401 })
    await expect(unauthorized.listContacts({ skip: 0, top: 1 })).rejects.toMatchObject({ status: 401 })
    await expect(unauthorized.getContact('AAMk-1')).rejects.toMatchObject({ status: 401 })
    const forbidden = getGraphContactsClient({ accessToken: 'fake', testContacts: [graphContact], testGraphStatus: 403 })
    await expect(forbidden.listContacts({ skip: 0, top: 1 })).rejects.toBeInstanceOf(GraphContactsScopeMissingError)
    const gone = getGraphContactsClient({ accessToken: 'fake', testContacts: [graphContact], testGraphStatus: 404 })
    expect(await gone.getContact('AAMk-1')).toBeNull()
  })

  it('waits testGraphDelayMs before every in-memory call', async () => {
    jest.useFakeTimers()
    try {
      const client = createInMemoryGraphContactsClient([graphContactSchema.parse(graphContact)], { delayMs: 1_000 })
      let settled = false
      const pending = client.getContact('AAMk-1').then((contact) => {
        settled = true
        return contact
      })
      await jest.advanceTimersByTimeAsync(999)
      expect(settled).toBe(false)
      await jest.advanceTimersByTimeAsync(1)
      expect((await pending)?.id).toBe('AAMk-1')
    } finally {
      jest.useRealTimers()
    }
  })

  it('builds the in-memory client from parsed contacts', async () => {
    const client = createInMemoryGraphContactsClient([graphContactSchema.parse(graphContact)])
    expect((await client.getContact('AAMk-1'))?.emailAddresses).toEqual([{ address: 'jan@acme.com', name: 'Jan' }])
  })
})
