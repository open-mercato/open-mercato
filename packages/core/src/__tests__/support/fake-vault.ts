import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export type FakeVaultMode = 'up' | 'hang'

export type FakeVault = {
  url: string
  token: string
  setMode(mode: FakeVaultMode): void
  requestCount(): number
  keyFor(tenantId: string): string | null
  close(): Promise<void>
}

const KEY_PATH_PREFIX = '/v1/secret/data/tenant_key_'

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
  let requests = 0

  const server = createServer(async (req, res) => {
    requests += 1
    if (mode === 'hang') return
    if (req.headers['x-vault-token'] !== token) return reply(res, 403, { errors: ['permission denied'] })
    const path = req.url ?? ''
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
    requestCount: () => requests,
    keyFor: (tenantId) => keys.get(tenantId) ?? null,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    }),
  }
}
