/** @jest-environment node */
const loggerStub = {
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  child: () => loggerStub,
}
jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => loggerStub,
  registerLoggerExtension: () => () => {},
}))
jest.mock('@open-mercato/shared/lib/db/mikro', () => ({ getOrm: jest.fn(async () => ({ em: {} })) }))
jest.mock('@open-mercato/shared/lib/encryption/kms', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/encryption/kms')
  return { ...actual, createKmsService: jest.fn(() => actual.createKmsService()) }
})
jest.mock('@open-mercato/events/index', () => ({ createEventBus: jest.fn() }), { virtual: true })
jest.mock('@open-mercato/search', () => ({
  registerSearchModule: jest.fn(),
  searchDeleteMetadata: { event: 'search.delete_record', persistent: false },
  createSearchDeleteSubscriber: jest.fn(),
}), { virtual: true })

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runWithCacheTenant } from '@open-mercato/cache'
import { getOrm } from '@open-mercato/shared/lib/db/mikro'
import { createKmsService } from '@open-mercato/shared/lib/encryption/kms'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryRuntime,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { bootstrap, getCachedCacheService } from '../bootstrap'
import { createContainer } from 'awilix'

const CACHE_GLOBAL_KEY = '__openMercatoCacheService__'
const tenantId = '0f6b3c9e-6d1f-4a8e-9b21-3c7a5d2e8f40'
const response = { items: [{ email: 'sealed-person@example.invalid' }] }

function installTelemetry() {
  const reportError = jest.fn()
  const runtime: TelemetryRuntime = {
    canUseGlobalTracePropagation: () => false,
    captureTraceContext: () => ({}),
    continueTrace: (_carrier, _name, fn) => fn(),
    withSpan: (_name, fn) => fn({ setAttributes() {} }),
    recordHttpDuration: () => {},
    reportError,
    shutdown: async () => {},
  }
  registerTelemetryRuntime(runtime)
  return { reportError }
}

describe('core bootstrap persistent cache sealing', () => {
  const originalEnv = { ...process.env }
  let directory: string

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'om-core-cache-sealing-'))
    delete (globalThis as Record<string, unknown>)[CACHE_GLOBAL_KEY]
    process.env.CACHE_STRATEGY = 'jsonfile'
    process.env.CACHE_JSON_FILE_PATH = join(directory, 'cache.json')
    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'write'
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'core-cache-sealing-test-secret'
    delete process.env.VAULT_ADDR
    delete process.env.VAULT_TOKEN
    delete process.env.OM_CACHE_SINGLETON
    resetTelemetryRuntime()
    jest.clearAllMocks()
  })

  afterEach(async () => {
    const cache = (globalThis as Record<string, unknown>)[CACHE_GLOBAL_KEY] as { close?: () => Promise<void> } | undefined
    await cache?.close?.()
    delete (globalThis as Record<string, unknown>)[CACHE_GLOBAL_KEY]
    process.env = { ...originalEnv }
    resetTelemetryRuntime()
    await rm(directory, { recursive: true, force: true })
  })

  it('builds the tenant sealer from the env-derived key without a database', async () => {
    const cache = getCachedCacheService()!
    await runWithCacheTenant(tenantId, async () => {
      await cache.set('nav:sealed', response)
      await expect(cache.get('nav:sealed')).resolves.toEqual(response)
    })
    const stored = await readFile(process.env.CACHE_JSON_FILE_PATH!, 'utf8')
    expect(stored).toContain('sealed:v1:')
    expect(stored).not.toContain('nav:sealed')
    expect(stored).not.toContain(response.items[0].email)
    expect(getOrm).not.toHaveBeenCalled()
  })

  it('throws loudly on an invalid CACHE_PERSISTENCE_ENCRYPTION_MODE', () => {
    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'invalid'
    expect(() => getCachedCacheService()).toThrow('Invalid CACHE_PERSISTENCE_ENCRYPTION_MODE')
  })

  it('warns once when write mode runs without tenant data encryption and skips tenant fills', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    const cache = getCachedCacheService()!
    await runWithCacheTenant(tenantId, async () => {
      await cache.set('nav:skipped', response)
      await cache.set('nav:skipped-again', response)
      await expect(cache.get('nav:skipped')).resolves.toBeNull()
    })
    expect(loggerStub.warn).toHaveBeenCalledWith(expect.stringContaining('needs TENANT_DATA_ENCRYPTION'))
    const sealingWarnings = loggerStub.warn.mock.calls.filter(([message]) => String(message).includes('could not be sealed'))
    expect(sealingWarnings).toHaveLength(1)
    expect(JSON.stringify(loggerStub.warn.mock.calls)).not.toContain(tenantId)
  })

  it('keeps allowlisted global callers readable but never lets a user-controlled global key match the allowlist', async () => {
    const cache = getCachedCacheService()!
    const crudListKey = (search: string) => `crud|catalog.products|global|/api/catalog/products|${JSON.stringify({ search })}`
    const crafted = [
      crudListKey('x:rbac:anything:y'),
      crudListKey('rbac:anything'),
      crudListKey('nav:sidebar:main'),
    ]
    await cache.set('rbac:global-acl', { features: ['*'] })
    for (const key of crafted) await cache.set(key, response)

    await expect(cache.get('rbac:global-acl')).resolves.toEqual({ features: ['*'] })
    for (const key of crafted) await expect(cache.get(key)).resolves.toBeNull()
    const stored = await readFile(process.env.CACHE_JSON_FILE_PATH!, 'utf8')
    expect(stored).not.toContain(response.items[0].email)
  })

  it('does not warn about missing TENANT_DATA_ENCRYPTION when CACHE_STRATEGY=memory', () => {
    process.env.CACHE_STRATEGY = 'memory'
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    getCachedCacheService()
    const warnings = loggerStub.warn.mock.calls.filter(([message]) => String(message).includes('needs TENANT_DATA_ENCRYPTION'))
    expect(warnings).toHaveLength(0)
  })

  it('reports a sealer failure to the telemetry runtime with a stable code, throttles repeats, and leaks no tenant id', async () => {
    const actualKms = jest.requireActual('@open-mercato/shared/lib/encryption/kms')
    jest.mocked(createKmsService).mockImplementation(() => {
      throw new Error('kms unavailable')
    })
    const { reportError } = installTelemetry()
    const cache = getCachedCacheService()!
    await runWithCacheTenant(tenantId, async () => {
      await cache.set('nav:failed-1', response)
      await cache.set('nav:failed-2', response)
    })
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      module: 'cache',
      code: 'cache.seal_failed',
      attributes: { operation: 'seal', reason: 'error', strategy: 'jsonfile' },
    }))
    expect(JSON.stringify(reportError.mock.calls)).not.toContain(tenantId)
    jest.mocked(createKmsService).mockImplementation(() => actualKms.createKmsService())
  })

  it('validates sealing mode during bootstrap() even when OM_CACHE_SINGLETON=off', async () => {
    process.env.OM_CACHE_SINGLETON = 'off'
    process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'invalid'
    await expect(bootstrap(createContainer())).rejects.toThrow('Invalid CACHE_PERSISTENCE_ENCRYPTION_MODE')
  })
})
