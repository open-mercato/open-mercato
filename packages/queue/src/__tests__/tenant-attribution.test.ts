import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  attachTenantMetadata,
  readJobTenant,
  runWithJobTenant,
} from '../attribution'
import { createLocalQueue } from '../strategies/local'
import { registerDatabaseRuntimeAdapter, type DatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { resolveDeclaredDatabaseJobContext } from '@open-mercato/shared/lib/db/declarations'

const tenantA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const tenantB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const runtimeKey = Symbol.for('@open-mercato/shared.databaseRuntime.v1')

function installRuntimeAdapter(context: DatabaseExecutionContext | undefined): void {
  registerDatabaseRuntimeAdapter({
    id: 'test-runtime',
    version: '1',
    configurationKey: 'test',
    configurePool: () => ({ dispose() {} }) as never,
    run: (_context, callback) => callback(),
    currentContext: () => context,
  })
}

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[runtimeKey]
})

function attributed(payload: unknown): unknown {
  return attachTenantMetadata(undefined, payload)?._tenant
}

function attributedInsideJob(payload: unknown): unknown {
  return runWithJobTenant({ _tenant: tenantB }, () => attributed(payload))
}

describe('payload tenant resolution', () => {
  it('reads the tenant from the top level, scope and options shapes', () => {
    expect(attributed({ tenantId: tenantA })).toBe(tenantA)
    expect(attributed({ scope: { tenantId: tenantA } })).toBe(tenantA)
    expect(attributed({ event: 'x.y.created', payload: {}, options: { tenantId: tenantA } })).toBe(tenantA)
  })

  it('reads the nested event payload tenant only from an event envelope', () => {
    expect(attributed({ event: 'customers.interaction.created', payload: { tenantId: tenantA }, options: { persistent: true } })).toBe(tenantA)
    expect(attributed({ event: 'x.y.created', payload: { tenantId: tenantA }, options: { tenantId: tenantA } })).toBe(tenantA)
    expect(attributed({ scope: { tenantId: tenantA }, payload: { tenantId: tenantB } })).toBe(tenantA)
  })

  it('normalizes the tenant to lowercase and accepts agreeing locations', () => {
    expect(attributed({ tenantId: tenantA.toUpperCase(), scope: { tenantId: tenantA } })).toBe(tenantA)
  })

  it('treats a payload that names no tenant as absent, so the ambient job tenant applies', () => {
    expect(attributedInsideJob(undefined)).toBe(tenantB)
    expect(attributedInsideJob('raw')).toBe(tenantB)
    expect(attributedInsideJob([{ tenantId: tenantA }])).toBe(tenantB)
    expect(attributedInsideJob({ runId: 'r-1', scope: 'global' })).toBe(tenantB)
  })

  it('refuses conflicting, explicitly global and malformed tenants without falling back', () => {
    expect(attributedInsideJob({ tenantId: tenantA, scope: { tenantId: tenantB } })).toBeUndefined()
    expect(attributedInsideJob({ tenantId: null })).toBeUndefined()
    expect(attributedInsideJob({ tenantId: tenantA, options: { tenantId: null } })).toBeUndefined()
    expect(attributedInsideJob({ event: 'x.y.created', payload: { tenantId: tenantA }, options: { tenantId: null } })).toBeUndefined()
    expect(attributedInsideJob({ tenantId: 'tenant-a' })).toBeUndefined()
  })
})

describe('attachTenantMetadata', () => {
  it('stores the payload tenant beside existing metadata', () => {
    expect(attachTenantMetadata({ jobType: 'sync' }, { tenantId: tenantA })).toEqual({ jobType: 'sync', _tenant: tenantA })
    expect(attachTenantMetadata(undefined, { scope: { tenantId: tenantA } })).toEqual({ _tenant: tenantA })
  })

  it('leaves metadata untouched when no tenant can be attributed', () => {
    const metadata = { jobType: 'sync' }
    expect(attachTenantMetadata(metadata, { runId: 'r-1' })).toBe(metadata)
    expect(attachTenantMetadata(undefined, { runId: 'r-1' })).toBeUndefined()
  })

  it('never writes the security-bearing metadata.tenantId key', () => {
    expect(attachTenantMetadata(undefined, { tenantId: tenantA })).not.toHaveProperty('tenantId')
  })

  it('inherits the tenant of the job being dispatched when the payload names none', () => {
    const metadata = runWithJobTenant({ _tenant: tenantA }, () => attachTenantMetadata(undefined, { runId: 'r-1' }))
    expect(metadata).toEqual({ _tenant: tenantA })
  })

  it('prefers the payload tenant over the ambient job tenant', () => {
    const metadata = runWithJobTenant({ _tenant: tenantA }, () => attachTenantMetadata(undefined, { tenantId: tenantB }))
    expect(metadata).toEqual({ _tenant: tenantB })
  })

  it('does not inherit into a job that declares itself global or ambiguous', () => {
    runWithJobTenant({ _tenant: tenantA }, () => {
      expect(attachTenantMetadata(undefined, { tenantId: null })).toBeUndefined()
      expect(attachTenantMetadata(undefined, { tenantId: tenantA, scope: { tenantId: tenantB } })).toBeUndefined()
    })
  })

  it('clears an outer job tenant while running an unattributed job', () => {
    const metadata = runWithJobTenant({ _tenant: tenantA }, () =>
      runWithJobTenant(undefined, () => attachTenantMetadata(undefined, { runId: 'r-1' })),
    )
    expect(metadata).toBeUndefined()
  })

  it('keeps the ambient job tenant across awaits', async () => {
    const metadata = await runWithJobTenant({ _tenant: tenantA }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1))
      return attachTenantMetadata(undefined, {})
    })
    expect(metadata).toEqual({ _tenant: tenantA })
  })

  it('uses a tenant database execution context before the ambient job tenant', () => {
    installRuntimeAdapter({ kind: 'tenant', tenantId: tenantB.toUpperCase(), source: 'api' })
    const metadata = runWithJobTenant({ _tenant: tenantA }, () => attachTenantMetadata(undefined, {}))
    expect(metadata).toEqual({ _tenant: tenantB })
  })

  it('ignores identity and maintenance database contexts', () => {
    installRuntimeAdapter({ kind: 'identity', tenantId: tenantB, source: 'identity' })
    expect(attachTenantMetadata(undefined, {})).toBeUndefined()
    delete (globalThis as Record<symbol, unknown>)[runtimeKey]
    installRuntimeAdapter({ kind: 'maintenance', tenantId: null, source: 'cli', operation: 'test' })
    expect(attachTenantMetadata(undefined, {})).toBeUndefined()
  })

  it('does not attribute work enqueued under a non-tenant database context inside a tenant job', () => {
    installRuntimeAdapter({ kind: 'maintenance', tenantId: null, source: 'maintenance', operation: 'test' })
    expect(runWithJobTenant({ _tenant: tenantA }, () => attachTenantMetadata(undefined, {}))).toBeUndefined()
  })

  it('never throws, even when the payload getter or ambient lookup fails', () => {
    const hostile = Object.defineProperty({}, 'tenantId', { enumerable: true, get() { throw new Error('boom') } })
    expect(attachTenantMetadata({ jobType: 'x' }, hostile)).toEqual({ jobType: 'x' })
    registerDatabaseRuntimeAdapter({
      id: 'failing-runtime',
      version: '1',
      configurationKey: 'test',
      configurePool: () => ({ dispose() {} }) as never,
      run: (_context, callback) => callback(),
      currentContext: () => { throw new Error('unavailable') },
    })
    expect(attachTenantMetadata(undefined, {})).toBeUndefined()
  })
})

describe('readJobTenant', () => {
  it('returns a normalized tenant and rejects malformed values', () => {
    expect(readJobTenant({ _tenant: tenantA.toUpperCase() })).toBe(tenantA)
    expect(readJobTenant({ _tenant: 'not-a-uuid' })).toBeUndefined()
    expect(readJobTenant({ _tenant: 42 })).toBeUndefined()
    expect(readJobTenant(undefined)).toBeUndefined()
  })
})

describe('attribution versus the worker database context', () => {
  it('does not influence or conflict with the tenant a worker job is bound to', async () => {
    const job = { queue: 'custom', workerIds: ['custom:work'], payload: { tenantId: tenantA }, metadata: { _tenant: tenantB } }
    await expect(resolveDeclaredDatabaseJobContext(job)).resolves.toMatchObject({ kind: 'tenant', tenantId: tenantA })
  })

  it('does not supply a tenant to a job whose payload has none', async () => {
    const job = { queue: 'custom', workerIds: ['custom:work'], payload: {}, metadata: { _tenant: tenantB } }
    await expect(resolveDeclaredDatabaseJobContext(job)).rejects.toThrow('verified tenant UUID')
  })
})

describe('tenant attribution through the local strategy', () => {
  let baseDir: string

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-queue-tenant-'))
  })

  afterEach(() => {
    fs.rmSync(baseDir, { recursive: true, force: true })
  })

  function readStored(queueName: string): Array<{ payload: unknown; metadata?: Record<string, unknown> }> {
    return JSON.parse(fs.readFileSync(path.join(baseDir, queueName, 'queue.json'), 'utf8'))
  }

  it('stores the payload tenant in metadata and propagates it to jobs the handler enqueues', async () => {
    const parents = createLocalQueue<{ tenantId: string }>('tenant-parents', { baseDir })
    const children = createLocalQueue<{ step: string }>('tenant-children', { baseDir })
    try {
      await parents.enqueue({ tenantId: tenantA })
      expect(readStored('tenant-parents')[0]).toMatchObject({ payload: { tenantId: tenantA }, metadata: { _tenant: tenantA } })

      await parents.process(async () => {
        await children.enqueue({ step: 'follow-up' })
      })

      expect(readStored('tenant-children')[0]).toMatchObject({ payload: { step: 'follow-up' }, metadata: { _tenant: tenantA } })
    } finally {
      await parents.close()
      await children.close()
    }
  })

  it('keeps the latest enqueuer attribution on a coalesced follow-up parked behind a running job', async () => {
    const queue = createLocalQueue<{ tenantId: string }>('tenant-coalesce', { baseDir, coalesceBy: () => 'totals:1' })
    let parked: Record<string, unknown> | undefined
    try {
      await queue.enqueue({ tenantId: tenantA })
      await queue.process(async () => {
        await queue.enqueue({ tenantId: tenantB })
        parked = (readStored('tenant-coalesce')[0] as { coalesceNext?: { metadata?: Record<string, unknown> } }).coalesceNext?.metadata
      }, { limit: 1 })
      expect(parked).toEqual({ _tenant: tenantB })
    } finally {
      await queue.close()
    }
  })

  it('attributes a sealed payload from its plaintext while keeping the payload content sealed', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      QUEUE_PAYLOAD_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
      QUEUE_PAYLOAD_ENCRYPTION_MODE: 'write',
    })
    const queue = createLocalQueue<{ scope: { tenantId: string }; detail: string }>('tenant-sealed', { baseDir })
    try {
      await queue.enqueue({ scope: { tenantId: tenantA }, detail: 'private detail' })
      const raw = fs.readFileSync(path.join(baseDir, 'tenant-sealed', 'queue.json'), 'utf8')
      expect(raw).not.toContain('private detail')
      expect(readStored('tenant-sealed')[0]).toMatchObject({ sealedPayload: expect.any(String), metadata: { _tenant: tenantA } })
    } finally {
      await queue.close()
      jest.restoreAllMocks()
    }
  })

  it('omits the key for a job with no attributable tenant', async () => {
    const queue = createLocalQueue<{ runId: string }>('tenant-none', { baseDir })
    try {
      await queue.enqueue({ runId: 'r-1' })
      expect(readStored('tenant-none')[0].metadata).toBeUndefined()
    } finally {
      await queue.close()
    }
  })
})
