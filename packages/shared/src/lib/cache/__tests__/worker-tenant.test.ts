import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCacheService, getCurrentCacheTenant, runWithCacheTenant, type CacheSealingIssue } from '@open-mercato/cache'
import { generateDek } from '../../encryption/aes'
import { createTenantCacheRecordSealer } from '../tenant-record-sealer'
import {
  normalizeCacheTenantId,
  resolveWorkerCacheTenantId,
  runWithNormalizedCacheTenant,
  runWithWorkerCacheTenant,
} from '../worker-tenant'

const TENANT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TENANT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

describe('worker cache tenant helper', () => {
  describe('normalizeCacheTenantId', () => {
    it('normalizes trimmed uppercase UUIDs to lowercase', () => {
      expect(normalizeCacheTenantId(`  ${TENANT_A.toUpperCase()}  `)).toBe(TENANT_A)
    })

    it.each([null, undefined, '', '   ', 'tenant-1', 'not-a-uuid', 123, {}])(
      'returns null for non-UUID value %p',
      (value) => {
        expect(normalizeCacheTenantId(value)).toBeNull()
      },
    )
  })

  describe('resolveWorkerCacheTenantId', () => {
    it('trusts a validated DatabaseExecutionContext exclusively when supplied', () => {
      expect(
        resolveWorkerCacheTenantId({
          databaseContext: { kind: 'tenant', tenantId: TENANT_A.toUpperCase(), source: 'worker' },
          payload: { tenantId: TENANT_B },
        }),
      ).toBe(TENANT_A)

      expect(
        resolveWorkerCacheTenantId({
          databaseContext: { kind: 'maintenance', tenantId: null, source: 'maintenance', operation: 'cleanup' },
          payload: { tenantId: TENANT_A },
        }),
      ).toBeNull()

      expect(
        resolveWorkerCacheTenantId({
          databaseContext: { kind: 'identity', tenantId: TENANT_A, source: 'identity' },
          payload: { tenantId: TENANT_A },
        }),
      ).toBeNull()
    })

    it('resolves from trusted metadata.tenantId, payload.tenantId, payload.scope.tenantId, and event payload.options.tenantId', () => {
      expect(resolveWorkerCacheTenantId({ metadata: { tenantId: TENANT_A.toUpperCase() } })).toBe(TENANT_A)
      expect(resolveWorkerCacheTenantId({ payload: { tenantId: ` ${TENANT_A.toUpperCase()} ` } })).toBe(TENANT_A)
      expect(resolveWorkerCacheTenantId({ payload: { scope: { tenantId: TENANT_A } } })).toBe(TENANT_A)
      expect(
        resolveWorkerCacheTenantId({
          payload: {
            event: 'customers.person.updated',
            payload: { tenantId: TENANT_B },
            options: { tenantId: TENANT_A.toUpperCase() },
          },
        }),
      ).toBe(TENANT_A)
    })

    it('never reads metadata._tenant', () => {
      expect(resolveWorkerCacheTenantId({ metadata: { _tenant: TENANT_A }, payload: {} })).toBeNull()
      expect(
        resolveWorkerCacheTenantId({
          metadata: { _tenant: TENANT_B },
          payload: { tenantId: TENANT_A },
        }),
      ).toBe(TENANT_A)
    })

    it('ignores payload.options.tenantId when the payload is not an event envelope', () => {
      expect(resolveWorkerCacheTenantId({ payload: { options: { tenantId: TENANT_A } } })).toBeNull()
      expect(resolveWorkerCacheTenantId({ payload: { event: '   ', options: { tenantId: TENANT_A } } })).toBeNull()
    })

    it('fails closed to null when trusted fields disagree or include an invalid/null value', () => {
      expect(
        resolveWorkerCacheTenantId({
          metadata: { tenantId: TENANT_A },
          payload: { tenantId: TENANT_B },
        }),
      ).toBeNull()

      expect(
        resolveWorkerCacheTenantId({
          payload: { tenantId: TENANT_A, scope: { tenantId: TENANT_B } },
        }),
      ).toBeNull()

      expect(
        resolveWorkerCacheTenantId({
          metadata: { tenantId: TENANT_A },
          payload: { event: 'catalog.product.updated', payload: {}, options: { tenantId: TENANT_B } },
        }),
      ).toBeNull()

      expect(
        resolveWorkerCacheTenantId({
          metadata: { tenantId: null },
          payload: { tenantId: TENANT_A },
        }),
      ).toBeNull()

      expect(
        resolveWorkerCacheTenantId({
          metadata: { tenantId: 'not-a-uuid' },
          payload: { tenantId: TENANT_A },
        }),
      ).toBeNull()
    })

    it('treats explicit undefined fields as absent and ignores inherited prototype properties', () => {
      expect(
        resolveWorkerCacheTenantId({
          metadata: { tenantId: undefined },
          payload: { tenantId: TENANT_A },
        }),
      ).toBe(TENANT_A)

      const inherited = Object.create({ tenantId: TENANT_A }) as Record<string, unknown>
      expect(resolveWorkerCacheTenantId({ payload: inherited, metadata: inherited })).toBeNull()
    })
  })

  describe('runWithWorkerCacheTenant and runWithNormalizedCacheTenant', () => {
    it('clears an ambient outer tenant for global/system jobs and restores it afterward', async () => {
      const observed: Array<string | null> = []

      await runWithCacheTenant(TENANT_A, async () => {
        observed.push(getCurrentCacheTenant())
        await runWithWorkerCacheTenant({ payload: { kind: 'global-cleanup' } }, async () => {
          observed.push(getCurrentCacheTenant())
        })
        await runWithNormalizedCacheTenant(null, async () => {
          observed.push(getCurrentCacheTenant())
        })
        observed.push(getCurrentCacheTenant())
      })

      expect(observed).toEqual([TENANT_A, null, null, TENANT_A])
      expect(getCurrentCacheTenant()).toBeNull()
    })

    it('isolates concurrent worker executions across tenants', async () => {
      let releaseFirst: (() => void) | null = null
      const gate = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })

      const first = runWithWorkerCacheTenant({ payload: { tenantId: TENANT_A.toUpperCase() } }, async () => {
        const before = getCurrentCacheTenant()
        await gate
        return [before, getCurrentCacheTenant()]
      })

      const second = runWithWorkerCacheTenant({ payload: { tenantId: TENANT_B.toUpperCase() } }, async () => {
        await Promise.resolve()
        return getCurrentCacheTenant()
      })

      const secondTenant = await second
      releaseFirst?.()
      const firstTenants = await first

      expect(firstTenants).toEqual([TENANT_A, TENANT_A])
      expect(secondTenant).toBe(TENANT_B)
      expect(getCurrentCacheTenant()).toBeNull()
    })

    it('seals tenant worker cache writes without unscoped issues and invalidates HTTP tenant tags', async () => {
      const priorMode = process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE
      const directory = await mkdtemp(join(tmpdir(), 'om-worker-cache-tenant-'))
      try {
        process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = 'write'
        const dek = { tenantId: TENANT_A, key: generateDek(), fetchedAt: 0 }
        const sealer = createTenantCacheRecordSealer(async () => ({
          requireWriteDek: jest.fn(async () => dek),
          getCurrentReadDek: jest.fn(async () => dek),
          getReadDeks: jest.fn(async () => [dek]),
        }))
        const issues: CacheSealingIssue[] = []
        const jsonFilePath = join(directory, 'cache.json')
        const cache = createCacheService({
          strategy: 'jsonfile',
          jsonFilePath,
          recordSealer: sealer,
          onSealingIssue: (issue) => issues.push(issue),
        })

        // Simulate an HTTP API request caching a tenant entry.
        await runWithCacheTenant(TENANT_A, async () => {
          await cache.set('api:customers:list', { total: 1 }, { tags: ['customers'] })
        })

        // Simulate a background worker writing and invalidating within the same tenant.
        await runWithWorkerCacheTenant({ payload: { tenantId: TENANT_A.toUpperCase() } }, async () => {
          await cache.set('worker:summary', { ready: true }, { tags: ['worker-summary'] })
          const stored = await readFile(jsonFilePath, 'utf8')
          expect(stored).toContain(`tenant:${TENANT_A}:key:sealed:v1:`)
          await expect(cache.get('worker:summary')).resolves.toEqual({ ready: true })
          await expect(cache.deleteByTags(['customers'])).resolves.toBe(1)
        })

        // HTTP API cache entry is evicted by the worker invalidation.
        await runWithCacheTenant(TENANT_A, async () => {
          await expect(cache.get('api:customers:list')).resolves.toBeNull()
        })

        expect(issues).toEqual([])
        await cache.close?.()
      } finally {
        if (priorMode === undefined) delete process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE
        else process.env.CACHE_PERSISTENCE_ENCRYPTION_MODE = priorMode
        await rm(directory, { recursive: true, force: true })
      }
    })
  })
})
