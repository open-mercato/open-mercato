import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { VaultKmsClient } from '../client'

type VaultStubMode = 'healthy' | 'sealed' | 'standby' | 'bad-token' | 'no-capabilities' | 'read-only' | 'root' | 'down' | 'server-error'

type VaultStub = {
  url: string
  requests: Array<{ method: string; path: string; body: string }>
  setMode(mode: VaultStubMode): void
  close(): Promise<void>
}

const TOKEN = 'preflight-token'
const KEY_PATH = 'secret/data/tenant_key_00000000-0000-0000-0000-000000000000'
const KEY_PATH_PREFIX = 'secret/data/tenant_key_'
const CACHED_TENANT = '11111111-1111-4111-8111-111111111111'
const CACHED_KEY = Buffer.alloc(32, 7).toString('base64')

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

async function startVaultStub(): Promise<VaultStub> {
  let mode: VaultStubMode = 'healthy'
  const requests: VaultStub['requests'] = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://vault.local')
      requests.push({ method: req.method ?? 'GET', path: `${url.pathname}${url.search}`, body })
      if (mode === 'down') { res.destroy(); return }
      if (mode === 'server-error') return send(res, 500, { errors: ['internal error'] })
      if (url.pathname === '/v1/sys/health') {
        if (mode === 'sealed') return send(res, 503, { initialized: true, sealed: true })
        if (mode === 'standby') {
          const standbyOk = url.searchParams.get('standbyok') === 'true'
          return send(res, standbyOk ? 200 : 429, { initialized: true, sealed: false, standby: true })
        }
        return send(res, 200, { initialized: true, sealed: false })
      }
      if (req.headers['x-vault-token'] !== TOKEN || mode === 'bad-token') return send(res, 403, { errors: ['permission denied'] })
      if (url.pathname === '/v1/auth/token/lookup-self') return send(res, 200, { data: { id: 'token-accessor' } })
      if (url.pathname === '/v1/sys/capabilities-self' && req.method === 'POST') {
        const parsed = JSON.parse(body) as { paths: string[] }
        const capabilities = mode === 'no-capabilities' ? ['deny'] : mode === 'read-only' ? ['read'] : mode === 'root' ? ['root'] : ['create', 'read', 'update']
        const perPath = Object.fromEntries(parsed.paths.map((path) => [path, capabilities]))
        return send(res, 200, { ...perPath, capabilities, data: perPath })
      }
      if (url.pathname === `/v1/${KEY_PATH_PREFIX}${CACHED_TENANT}`) {
        return send(res, 200, { data: { data: { key: CACHED_KEY }, metadata: { version: 1 } } })
      }
      return send(res, 404, { errors: [] })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    setMode(next) { mode = next },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
}

describe('VaultKmsClient.preflight', () => {
  let vault: VaultStub

  beforeAll(async () => { vault = await startVaultStub() })
  afterAll(async () => { await vault.close() })
  beforeEach(() => {
    vault.setMode('healthy')
    vault.requests.length = 0
  })

  function client(token = TOKEN, vaultAddr = vault.url): VaultKmsClient {
    return new VaultKmsClient({ vaultAddr, vaultToken: token, requestTimeoutMs: 500 })
  }

  it('passes on a healthy Vault and checks the concrete tenant-key path', async () => {
    await expect(client().preflight()).resolves.toEqual({ ok: true })
    expect(vault.requests.map((request) => request.path)).toEqual([
      '/v1/sys/health?standbyok=true&perfstandbyok=true',
      '/v1/auth/token/lookup-self',
      '/v1/sys/capabilities-self',
    ])
    expect(JSON.parse(vault.requests[2].body)).toEqual({ paths: [KEY_PATH] })
  })

  it('treats a standby node as up', async () => {
    vault.setMode('standby')
    await expect(client().preflight()).resolves.toEqual({ ok: true })
  })

  it('reports an unreachable Vault as the health check', async () => {
    await expect(client(TOKEN, 'http://127.0.0.1:1').preflight()).resolves.toMatchObject({ ok: false, code: 'unavailable', check: 'health' })
  })

  it('reports a Vault that drops the connection as the health check', async () => {
    vault.setMode('down')
    await expect(client().preflight()).resolves.toMatchObject({ ok: false, code: 'unavailable', check: 'health' })
  })

  it('reports a sealed Vault', async () => {
    vault.setMode('sealed')
    await expect(client().preflight()).resolves.toMatchObject({ ok: false, code: 'unavailable', check: 'sealed', status: 503 })
  })

  it('reports a rejected token', async () => {
    await expect(client('wrong-token').preflight()).resolves.toMatchObject({ ok: false, code: 'denied', check: 'token', status: 403 })
  })

  it('reports missing read and create capabilities', async () => {
    vault.setMode('no-capabilities')
    await expect(client().preflight()).resolves.toMatchObject({
      ok: false,
      code: 'denied',
      check: 'capabilities',
      missingCapabilities: ['read', 'create'],
    })
  })

  it('reports a token that can read but not create', async () => {
    vault.setMode('read-only')
    await expect(client().preflight()).resolves.toMatchObject({ ok: false, check: 'capabilities', missingCapabilities: ['create'] })
  })

  it('accepts a root token', async () => {
    vault.setMode('root')
    await expect(client().preflight()).resolves.toEqual({ ok: true })
  })

  it('leaves the circuit breaker untouched', async () => {
    vault.setMode('sealed')
    const subject = client()
    await subject.preflight()
    expect(subject.isHealthy()).toBe(true)
  })
})

describe('VaultKmsClient.preflight state neutrality', () => {
  let vault: VaultStub

  beforeAll(async () => { vault = await startVaultStub() })
  afterAll(async () => { await vault.close() })
  beforeEach(() => {
    vault.setMode('healthy')
    vault.requests.length = 0
  })

  const modes: VaultStubMode[] = ['healthy', 'sealed', 'standby', 'bad-token', 'no-capabilities', 'read-only', 'root', 'down', 'server-error']

  it.each(modes)('keeps a healthy client healthy with its cache when Vault answers %s', async (mode) => {
    const subject = new VaultKmsClient({ vaultAddr: vault.url, vaultToken: TOKEN, requestTimeoutMs: 500, recoveryCooldownMs: 60_000 })
    await expect(subject.getTenantDek(CACHED_TENANT)).resolves.toMatchObject({ key: CACHED_KEY })
    vault.setMode(mode)
    await subject.preflight()
    expect(subject.isHealthy()).toBe(true)
    expect(subject.getCachedTenantDek(CACHED_TENANT)).toMatchObject({ key: CACHED_KEY })
  })

  it.each(modes)('keeps an open circuit breaker open when Vault answers %s', async (mode) => {
    const subject = new VaultKmsClient({ vaultAddr: vault.url, vaultToken: TOKEN, requestTimeoutMs: 500, recoveryCooldownMs: 60_000 })
    vault.setMode('server-error')
    await subject.getTenantDek(CACHED_TENANT)
    expect(subject.isHealthy()).toBe(false)
    vault.setMode(mode)
    await subject.preflight()
    expect(subject.isHealthy()).toBe(false)
    expect(subject.getCachedTenantDek(CACHED_TENANT)).toBeNull()
  })
})

describe('VaultKmsClient.preflight deadlines', () => {
  const realFetch = global.fetch

  afterEach(() => {
    global.fetch = realFetch
    jest.useRealTimers()
  })

  function stalledBodyResponse(): Response {
    return new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200, headers: { 'content-type': 'application/json' } })
  }

  function client(): VaultKmsClient {
    return new VaultKmsClient({ vaultAddr: 'http://vault.test', vaultToken: TOKEN, requestTimeoutMs: 1_000 })
  }

  async function settle<T>(promise: Promise<T>, advanceMs: number): Promise<{ settled: boolean; value?: T }> {
    let outcome: { settled: boolean; value?: T } = { settled: false }
    void promise.then((value) => { outcome = { settled: true, value } })
    await jest.advanceTimersByTimeAsync(advanceMs)
    return outcome
  }

  it('resolves ok: false when Vault sends headers and then stalls the health body', async () => {
    jest.useFakeTimers()
    global.fetch = jest.fn(async () => stalledBodyResponse()) as typeof fetch
    const outcome = await settle(client().preflight(), 1_001)
    expect(outcome).toEqual({ settled: true, value: { ok: false, code: 'unavailable', check: 'health' } })
  })

  it('resolves ok: false when the capabilities body stalls after two good answers', async () => {
    jest.useFakeTimers()
    let call = 0
    global.fetch = jest.fn(async () => {
      call += 1
      if (call === 1) return new Response(JSON.stringify({ initialized: true, sealed: false }), { status: 200 })
      if (call === 2) return new Response(JSON.stringify({ data: {} }), { status: 200 })
      return stalledBodyResponse()
    }) as typeof fetch
    const outcome = await settle(client().preflight(), 1_001)
    expect(outcome).toEqual({ settled: true, value: { ok: false, code: 'unavailable', check: 'capabilities' } })
    expect(global.fetch).toHaveBeenCalledTimes(3)
  })

  it('resolves ok: false even when the transport ignores the abort signal', async () => {
    jest.useFakeTimers()
    global.fetch = jest.fn(() => new Promise<Response>(() => undefined)) as typeof fetch
    const outcome = await settle(client().preflight(), 1_001)
    expect(outcome).toEqual({ settled: true, value: { ok: false, code: 'unavailable', check: 'health' } })
  })

  it('runs the whole check under one deadline of three request timeouts', async () => {
    jest.useFakeTimers()
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout')
    global.fetch = jest.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((resolve) => {
      const timer = setTimeout(() => resolve(new Response(JSON.stringify({ initialized: true, sealed: false, data: {} }), { status: 200 })), 999)
      init?.signal?.addEventListener('abort', () => clearTimeout(timer))
    })) as typeof fetch
    const outcome = await settle(client().preflight(), 3_000)
    expect(outcome.settled).toBe(true)
    expect(setTimeoutSpy.mock.calls.filter(([, delay]) => delay === 3_000)).toHaveLength(1)
    expect(setTimeoutSpy.mock.calls.filter(([, delay]) => delay === 1_000)).toHaveLength(3)
    setTimeoutSpy.mockRestore()
  })

  it('stops as soon as the caller signal aborts mid-check', async () => {
    jest.useFakeTimers()
    global.fetch = jest.fn(() => new Promise<Response>(() => undefined)) as typeof fetch
    const controller = new AbortController()
    const pending = client().preflight(controller.signal)
    controller.abort(new Error('caller gave up'))
    const outcome = await settle(pending, 0)
    expect(outcome).toEqual({ settled: true, value: { ok: false, code: 'unavailable', check: 'health' } })
  })
})

describe('VaultKmsClient.isConfigured', () => {
  it('needs an address and a token and an open client', () => {
    expect(new VaultKmsClient({ vaultAddr: 'http://vault.test', vaultToken: 't' }).isConfigured()).toBe(true)
    expect(new VaultKmsClient({ vaultAddr: 'http://vault.test' }).isConfigured()).toBe(false)
    expect(new VaultKmsClient({ vaultToken: 't' }).isConfigured()).toBe(false)
    const closed = new VaultKmsClient({ vaultAddr: 'http://vault.test', vaultToken: 't' })
    closed.close()
    expect(closed.isConfigured()).toBe(false)
  })
})
