import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { vault222Responses, type RecordedVaultResponse } from '../../../../kms-driver-vault/src/__tests__/fixtures/vault-2.2.2-responses'

export type FakeVaultMode = 'up' | 'hang' | '5xx' | '403' | '401' | '403-key-path' | '429' | 'bad_route'

export type FakeVault = {
  url: string
  token: string
  setMode(mode: FakeVaultMode): void
  setSealed(sealed: boolean): void
  setCapabilities(capabilities: string[]): void
  setAcceptedToken(token: string): void
  deleteKey(tenantId: string, opts?: { destroyed?: boolean }): void
  restoreKey(tenantId: string): void
  requestCount(): number
  keyRequestCount(): number
  keyWriteCount(): number
  keyFor(tenantId: string): string | null
  keyIds(): string[]
  close(): Promise<void>
}

const KEY_PATH_PREFIX = '/v1/secret/data/tenant_key_'
const HEALTH_PATH = '/v1/sys/health'
const LOOKUP_SELF_PATH = '/v1/auth/token/lookup-self'
const CAPABILITIES_SELF_PATH = '/v1/sys/capabilities-self'

type StoredKey = { key: string; deleted: null | { destroyed: boolean } }

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

function replyRecorded(res: ServerResponse, recorded: RecordedVaultResponse): void {
  reply(res, recorded.status, recorded.body)
}

export async function startFakeVault(): Promise<FakeVault> {
  const token = 'fake-vault-token'
  const keys = new Map<string, StoredKey>()
  let acceptedToken = token
  let mode: FakeVaultMode = 'up'
  let sealed = false
  let capabilities = ['create', 'read', 'update']
  let requests = 0
  let keyRequests = 0
  let keyWrites = 0

  const server = createServer(async (req, res) => {
    requests += 1
    const path = req.url ?? ''
    const route = path.split('?')[0]
    const isKeyPath = path.startsWith(KEY_PATH_PREFIX)
    if (isKeyPath) keyRequests += 1
    if (mode === 'hang') return
    if (mode === '5xx') return reply(res, 500, { errors: ['internal error'] })
    if (route === HEALTH_PATH) {
      const body = { initialized: true, sealed, standby: false }
      return reply(res, sealed ? 503 : 200, body)
    }
    if (mode === '401') return reply(res, 401, { errors: ['missing client token'] })
    if (mode === '403' || req.headers['x-vault-token'] !== acceptedToken) return replyRecorded(res, vault222Responses.invalidToken)
    if (route === LOOKUP_SELF_PATH) return reply(res, 200, { data: { policies: ['tenant-keys'], renewable: false } })
    if (route === CAPABILITIES_SELF_PATH && req.method === 'POST') {
      const body = JSON.parse(await readBody(req)) as { paths?: string[]; path?: string }
      const paths = body.paths ?? (body.path ? [body.path] : [])
      const result: Record<string, string[]> = { capabilities }
      for (const entry of paths) result[entry] = capabilities
      return reply(res, 200, { ...result, data: result })
    }
    if (!isKeyPath) return replyRecorded(res, vault222Responses.absent)
    if (mode === '403-key-path') return replyRecorded(res, vault222Responses.permissionDenied)
    if (mode === '429') return replyRecorded(res, vault222Responses.rateLimited)
    if (mode === 'bad_route') return replyRecorded(res, vault222Responses.noHandlerForRoute)
    const tenantId = decodeURIComponent(path.slice(KEY_PATH_PREFIX.length))
    const stored = keys.get(tenantId)
    if (req.method === 'GET') {
      if (!stored) return replyRecorded(res, vault222Responses.absent)
      if (stored.deleted) {
        return replyRecorded(res, stored.deleted.destroyed ? vault222Responses.destroyed : vault222Responses.softDeleted)
      }
      return reply(res, 200, { data: { data: { key: stored.key } } })
    }
    if (req.method === 'POST') {
      keyWrites += 1
      const body = JSON.parse(await readBody(req)) as { data?: { key?: string }; options?: { cas?: number } }
      if (body.options?.cas === 0 && stored) return replyRecorded(res, vault222Responses.casConflict)
      if (!body.data?.key) return reply(res, 400, { errors: ['missing key'] })
      keys.set(tenantId, { key: body.data.key, deleted: null })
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
    setAcceptedToken: (next) => { acceptedToken = next },
    deleteKey: (tenantId, opts) => {
      const stored = keys.get(tenantId)
      if (stored) stored.deleted = { destroyed: opts?.destroyed === true }
    },
    restoreKey: (tenantId) => {
      const stored = keys.get(tenantId)
      if (stored) stored.deleted = null
    },
    requestCount: () => requests,
    keyWriteCount: () => keyWrites,
    keyRequestCount: () => keyRequests,
    keyFor: (tenantId) => {
      const stored = keys.get(tenantId)
      return stored && !stored.deleted ? stored.key : null
    },
    keyIds: () => [...keys.keys()],
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    }),
  }
}
