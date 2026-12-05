import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { VaultKmsClient } from '../client'

type VaultStubMode = 'healthy' | 'sealed' | 'standby' | 'bad-token' | 'no-capabilities' | 'read-only' | 'root' | 'down'

type VaultStub = {
  url: string
  requests: Array<{ method: string; path: string; body: string }>
  setMode(mode: VaultStubMode): void
  close(): Promise<void>
}

const TOKEN = 'preflight-token'
const KEY_PATH = 'secret/data/tenant_key_00000000-0000-0000-0000-000000000000'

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
