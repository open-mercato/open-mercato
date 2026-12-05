import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export type FakeVaultMode = 'up' | 'hang' | '5xx' | '403'

export type FakeVault = {
  url: string
  token: string
  setMode(mode: FakeVaultMode): void
  setSealed(sealed: boolean): void
  setCapabilities(capabilities: string[]): void
  requestCount(): number
  keyFor(tenantId: string): string | null
  keyIds(): string[]
  close(): Promise<void>
}

const KEY_PATH_PREFIX = '/v1/secret/data/tenant_key_'
const HEALTH_PATH = '/v1/sys/health'
const LOOKUP_SELF_PATH = '/v1/auth/token/lookup-self'
const CAPABILITIES_SELF_PATH = '/v1/sys/capabilities-self'

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

export async function startFakeVault(): Promise<FakeVault> {
  const token = 'fake-vault-token'
  const keys = new Map<string, string>()
  let mode: FakeVaultMode = 'up'
  let sealed = false
  let capabilities = ['create', 'read', 'update']
  let requests = 0

  const server = createServer(async (req, res) => {
    requests += 1
    if (mode === 'hang') return
    if (mode === '5xx') return reply(res, 500, { errors: ['internal error'] })
    const path = req.url ?? ''
    const route = path.split('?')[0]
    if (route === HEALTH_PATH) {
      const body = { initialized: true, sealed, standby: false }
      return reply(res, sealed ? 503 : 200, body)
    }
    if (mode === '403' || req.headers['x-vault-token'] !== token) return reply(res, 403, { errors: ['permission denied'] })
    if (route === LOOKUP_SELF_PATH) return reply(res, 200, { data: { policies: ['tenant-keys'], renewable: false } })
    if (route === CAPABILITIES_SELF_PATH && req.method === 'POST') {
      const body = JSON.parse(await readBody(req)) as { paths?: string[]; path?: string }
      const paths = body.paths ?? (body.path ? [body.path] : [])
      const result: Record<string, string[]> = { capabilities }
      for (const entry of paths) result[entry] = capabilities
      return reply(res, 200, { ...result, data: result })
    }
    if (!path.startsWith(KEY_PATH_PREFIX)) return reply(res, 404, { errors: [] })
    const tenantId = decodeURIComponent(path.slice(KEY_PATH_PREFIX.length))
    if (req.method === 'GET') {
      const key = keys.get(tenantId)
      return key ? reply(res, 200, { data: { data: { key } } }) : reply(res, 404, { errors: [] })
    }
    if (req.method === 'POST') {
      const body = JSON.parse(await readBody(req)) as { data?: { key?: string }; options?: { cas?: number } }
      if (body.options?.cas === 0 && keys.has(tenantId)) return reply(res, 400, { errors: ['check-and-set parameter did not match'] })
      if (!body.data?.key) return reply(res, 400, { errors: ['missing key'] })
      keys.set(tenantId, body.data.key)
      return reply(res, 200, { data: { version: 1 } })
    }
    return reply(res, 405, { errors: [] })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  return {
    url: `http://127.0.0.1:${port}`,
    token,
    setMode: (next) => { mode = next },
    setSealed: (next) => { sealed = next },
    setCapabilities: (next) => { capabilities = [...next] },
    requestCount: () => requests,
    keyFor: (tenantId) => keys.get(tenantId) ?? null,
    keyIds: () => [...keys.keys()],
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    }),
  }
}
