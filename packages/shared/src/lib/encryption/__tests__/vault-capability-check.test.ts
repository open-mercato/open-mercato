import http from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  createKmsService,
  logVaultCapabilityCheckResult,
  resetVaultCapabilityCheckForTests,
  shouldRunVaultCapabilityCheck,
  startVaultCapabilityCheck,
} from '../kms'

jest.mock('../../logger', () => {
  const logger: Record<string, unknown> = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }
  logger.child = () => logger
  return { createLogger: () => logger }
})

type StubMode = 'healthy' | 'read-only' | 'forbidden' | 'server-error' | 'down'

type VaultStub = {
  url: string
  paths: string[]
  setMode(mode: StubMode): void
  close(): Promise<void>
}

const TOKEN = 'capability-check-token'
const TENANT = '22222222-2222-4222-8222-222222222222'
const TENANT_KEY = Buffer.alloc(32, 3).toString('base64')

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

async function startVaultStub(): Promise<VaultStub> {
  let mode: StubMode = 'healthy'
  const paths: string[] = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://vault.local')
      paths.push(url.pathname)
      if (mode === 'down') { res.destroy(); return }
      if (mode === 'server-error') return send(res, 500, { errors: ['internal error'] })
      if (url.pathname === '/v1/sys/health') return send(res, 200, { initialized: true, sealed: false })
      if (mode === 'forbidden' || req.headers['x-vault-token'] !== TOKEN) return send(res, 403, { errors: ['permission denied'] })
      if (url.pathname === '/v1/auth/token/lookup-self') return send(res, 200, { data: {} })
      if (url.pathname === '/v1/sys/capabilities-self') {
        const parsed = JSON.parse(body) as { paths: string[] }
        const capabilities = mode === 'read-only' ? ['read'] : ['create', 'read', 'update']
        return send(res, 200, Object.fromEntries(parsed.paths.map((path) => [path, capabilities])))
      }
      if (url.pathname === `/v1/secret/data/tenant_key_${TENANT}`) {
        return send(res, 200, { data: { data: { key: TENANT_KEY }, metadata: { version: 1 } } })
      }
      return send(res, 404, { errors: [] })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    paths,
    setMode(next) { mode = next },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
}

const ENV_KEYS = [
  'NODE_ENV',
  'TENANT_DATA_ENCRYPTION',
  'TENANT_DATA_ENCRYPTION_FALLBACK_KEY',
  'TENANT_DATA_ENCRYPTION_KEY',
  'ALLOW_DERIVED_KMS_FALLBACK',
  'VAULT_ADDR',
  'VAULT_TOKEN',
  'VAULT_REQUEST_TIMEOUT_MS',
  'VAULT_RECOVERY_COOLDOWN_MS',
  'OM_KMS_DRIVER',
  'OM_ENCRYPTION_UNAVAILABLE_POLICY',
] as const
const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))

function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    const value = saved[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

function recordingLogger() {
  return { info: jest.fn(), warn: jest.fn() }
}

describe('Vault capability check (D58, D68)', () => {
  let vault: VaultStub

  beforeAll(async () => { vault = await startVaultStub() })
  afterAll(async () => { await vault.close() })

  function configureVaultWithFallback(): void {
    for (const key of ENV_KEYS) delete process.env[key]
    process.env.NODE_ENV = 'production'
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'unit-test-fallback-key-0123456789abcdef'
    process.env.VAULT_ADDR = vault.url
    process.env.VAULT_TOKEN = TOKEN
    process.env.VAULT_REQUEST_TIMEOUT_MS = '500'
    process.env.VAULT_RECOVERY_COOLDOWN_MS = '60000'
  }

  beforeEach(() => {
    resetVaultCapabilityCheckForTests()
    configureVaultWithFallback()
    vault.setMode('healthy')
    vault.paths.length = 0
  })

  afterEach(() => {
    restoreEnv()
    resetVaultCapabilityCheckForTests()
  })

  it('logs a passed check as a boot-time snapshot after the three preflight requests', async () => {
    const log = recordingLogger()
    await startVaultCapabilityCheck({ logger: log })
    expect(vault.paths).toEqual(['/v1/sys/health', '/v1/auth/token/lookup-self', '/v1/sys/capabilities-self'])
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('Vault capability check passed'), expect.objectContaining({ snapshot: expect.stringMatching(/boot-time snapshot/) }))
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('names the missing capability and the policy when the token cannot create keys', async () => {
    vault.setMode('read-only')
    const log = recordingLogger()
    await startVaultCapabilityCheck({ logger: log })
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('OM_ENCRYPTION_UNAVAILABLE_POLICY'),
      expect.objectContaining({ check: 'capabilities', code: 'denied', missingCapabilities: ['create'] }),
    )
  })

  it('points an unreachable Vault to the manual check in UPGRADE_NOTES.md', async () => {
    vault.setMode('down')
    const log = recordingLogger()
    await startVaultCapabilityCheck({ logger: log })
    const [message, fields] = log.warn.mock.calls[0]
    expect(message).toContain('skipped: Vault unreachable')
    expect(message).toContain('UPGRADE_NOTES.md')
    expect(fields).toMatchObject({ check: 'health', code: 'unavailable', snapshot: expect.stringMatching(/boot-time snapshot/) })
  })

  it('reports a rejected token', async () => {
    process.env.VAULT_TOKEN = 'wrong-token'
    const log = recordingLogger()
    await startVaultCapabilityCheck({ logger: log })
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('rejected VAULT_TOKEN'), expect.objectContaining({ check: 'token', status: 403 }))
  })

  it('never logs the Vault address, the token or the key path', () => {
    const log = recordingLogger()
    const results = [
      { ok: true } as const,
      { ok: false, code: 'unavailable', check: 'health' } as const,
      { ok: false, code: 'denied', check: 'token', status: 403 } as const,
      { ok: false, code: 'denied', check: 'capabilities', status: 200, missingCapabilities: ['create'] } as const,
    ]
    for (const result of results) logVaultCapabilityCheckResult(result, log)
    const printed = JSON.stringify([log.info.mock.calls, log.warn.mock.calls])
    expect(printed).not.toContain(vault.url)
    expect(printed).not.toContain('127.0.0.1')
    expect(printed).not.toContain(TOKEN)
    expect(printed).not.toContain('tenant_key_')
  })

  it('T3: two concurrent starts send exactly three requests', async () => {
    const log = recordingLogger()
    const first = startVaultCapabilityCheck({ logger: log })
    const second = startVaultCapabilityCheck({ logger: log })
    expect(first).not.toBeNull()
    expect(second).toBeNull()
    await first
    expect(vault.paths).toHaveLength(3)
    expect(log.info).toHaveBeenCalledTimes(1)
  })

  it('T3: claims the once-per-process slot synchronously, before the first await', () => {
    const createClient = jest.fn(() => ({ preflight: () => new Promise<never>(() => undefined), close: jest.fn() }))
    const running = startVaultCapabilityCheck({ createClient, logger: recordingLogger() })
    expect(running).not.toBeNull()
    expect(startVaultCapabilityCheck({ createClient, logger: recordingLogger() })).toBeNull()
  })

  it('F2: waits startDelayMs before the first Vault request, so a blocked boot cannot time it out', async () => {
    jest.useFakeTimers()
    try {
      const close = jest.fn()
      const preflight = jest.fn(async () => ({ ok: true }) as const)
      const createClient = jest.fn(() => ({ preflight, close }))
      const running = startVaultCapabilityCheck({ createClient, logger: recordingLogger(), startDelayMs: 5_000 })
      expect(running).not.toBeNull()
      await jest.advanceTimersByTimeAsync(4_999)
      expect(createClient).not.toHaveBeenCalled()
      expect(preflight).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(1)
      await running
      expect(preflight).toHaveBeenCalledTimes(1)
      expect(close).toHaveBeenCalledTimes(1)
    } finally {
      jest.useRealTimers()
    }
  })

  it('R4: closes its own Vault client after the check', async () => {
    const close = jest.fn()
    const preflight = jest.fn(async () => ({ ok: true }) as const)
    await startVaultCapabilityCheck({ createClient: () => ({ preflight, close }), logger: recordingLogger() })
    expect(preflight).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['NODE_ENV=test', () => { process.env.NODE_ENV = 'test' }],
    ['a selected KMS driver', () => { process.env.OM_KMS_DRIVER = 'open-mercato/vault' }],
    ['encryption off', () => { process.env.TENANT_DATA_ENCRYPTION = 'no' }],
    ['Vault-only', () => { delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY }],
    ['env-key', () => { delete process.env.VAULT_ADDR; delete process.env.VAULT_TOKEN }],
    ['VAULT_ADDR without a token', () => { process.env.VAULT_TOKEN = '' }],
  ])('T4: sends no request under %s', async (_label, configure) => {
    configure()
    const createClient = jest.fn()
    expect(shouldRunVaultCapabilityCheck()).toBe(false)
    expect(startVaultCapabilityCheck({ createClient, logger: recordingLogger() })).toBeNull()
    expect(startVaultCapabilityCheck({ logger: recordingLogger() })).toBeNull()
    await new Promise((resolve) => setImmediate(resolve))
    expect(createClient).not.toHaveBeenCalled()
    expect(vault.paths).toEqual([])
  })

  it.each(['forbidden', 'server-error'] as const)('T5: a %s answer during the check leaves the process KMS health and cache unchanged', async (mode) => {
    const processKms = createKmsService()
    expect(processKms.describeMode?.()).toBe('vault+env-fallback')
    const warmed = await processKms.getTenantDek(TENANT)
    expect(warmed?.key).toBe(TENANT_KEY)
    vault.paths.length = 0
    vault.setMode(mode)
    await startVaultCapabilityCheck({ logger: recordingLogger() })
    expect(vault.paths.every((path) => !path.includes('tenant_key_'))).toBe(true)
    expect(processKms.isHealthy()).toBe(true)
    expect(processKms.getCachedTenantDek?.(TENANT)?.key).toBe(TENANT_KEY)
  })

  it('T6: a throwing logger causes no unhandled rejection', async () => {
    const unhandled = jest.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const throwing = {
        info: () => { throw new Error('logger down') },
        warn: () => { throw new Error('logger down') },
      }
      const running = startVaultCapabilityCheck({ logger: throwing })
      await expect(running).resolves.toBeUndefined()
      resetVaultCapabilityCheckForTests()
      await expect(startVaultCapabilityCheck({
        logger: throwing,
        createClient: () => ({ preflight: async () => { throw new Error('preflight blew up') }, close: () => { throw new Error('close blew up') } }),
      })).resolves.toBeUndefined()
      await new Promise((resolve) => setImmediate(resolve))
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })
})
